'use client';

import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useReducer,
  useRef,
  type Dispatch,
  type RefObject,
} from 'react';

import type {
  BoardState,
  BoardAction,
  BoardMeta,
  BoardWithDetails,
  BoardMemberWithProfile,
  ColumnWithTasks,
  TaskPlacement,
  TaskWithAssignee,
} from '@/types';

/** A drop whose save has not settled: where it took the card from, and where it put it. */
export interface PendingMove {
  taskId: string;
  from: TaskPlacement;
  to: TaskPlacement;
}

interface BoardContextValue {
  state: BoardState;
  dispatch: Dispatch<BoardAction>;
  /** Unsettled drops, oldest first. Never read during render, so it is not state. */
  pendingMovesRef: RefObject<PendingMove[]>;
  /**
   * The server snapshot the reducer was seeded from. Realtime does not keep it
   * current (a `revalidatePath` may refresh it, but the reducer is never
   * re-seeded), so use it only for `id`; read the live title and description
   * from `state.meta`.
   */
  board: BoardWithDetails;
  currentUserId: string;
  canEdit: boolean;
  isOwner: boolean;
}

const BoardContext = createContext<BoardContextValue | null>(null);

/**
 * Positions are fractional (`Float`): a move is a midpoint between its new
 * neighbours, so only the moved row changes. Renumbering the whole list would
 * clone every task object and defeat `React.memo` on the cards.
 */
function positionBetween(prev?: { position: number }, next?: { position: number }): number {
  if (prev && next) return (prev.position + next.position) / 2;
  if (prev) return prev.position + 1;
  if (next) return next.position - 1;
  return 0;
}

function positionAfterLast(tasks: readonly { position: number }[]): number {
  return tasks.length === 0 ? 0 : tasks[tasks.length - 1].position + 1;
}

function byPosition(a: { position: number }, b: { position: number }): number {
  return a.position - b.position;
}

function timestamp(value: Date | string): number {
  return value instanceof Date ? value.getTime() : new Date(value).getTime();
}

/** Where a card currently sits, or null if it is not on the board. */
export function findTaskPlacement(state: BoardState, taskId: string): TaskPlacement | null {
  for (const col of state.columns) {
    const index = col.tasks.findIndex((task) => task.id === taskId);
    if (index === -1) continue;
    const { position, updatedAt } = col.tasks[index];
    return { columnId: col.id, index, position, updatedAt };
  }
  return null;
}

/**
 * Whether both describe the same spot for the same stored row. `index` is left out because
 * other cards coming and going shift it. `updatedAt` is in because the server can compute
 * the very position an optimistic move did: a newer row there means the move was stored.
 */
export function isSamePlacement(a: TaskPlacement, b: TaskPlacement): boolean {
  return (
    a.columnId === b.columnId &&
    a.position === b.position &&
    timestamp(a.updatedAt) === timestamp(b.updatedAt)
  );
}

/**
 * An edit answers with the whole stored row. Server Actions run one at a time, so if it does
 * while a drop of that card is still saving, the row's placement is from before the drop.
 * Applying it would take the card out of its dropped slot, or leave it there with the old
 * `position`, and a move that then succeeds would not correct either. So the card keeps its
 * placement, and the stored one becomes where the oldest unsettled drop goes back to if it
 * fails. `updatedAt` is held back with it: a newer one at the dropped slot would tell
 * `REVERT_MOVE` that the move was stored.
 */
function holdPlacement(action: BoardAction, pendingMoves: readonly PendingMove[]): BoardAction {
  if (action.type !== 'UPDATE_TASK') return action;
  const move = pendingMoves.find(({ taskId }) => taskId === action.payload.id);
  if (!move) return action;
  const { from } = move;
  const {
    columnId = from.columnId,
    position = from.position,
    updatedAt = from.updatedAt,
    ...edit
  } = action.payload;
  move.from = { columnId, index: from.index, position, updatedAt };
  return { type: 'UPDATE_TASK', payload: edit };
}

/**
 * The index at which a card returning to `placement` keeps `tasks` in position order.
 * Positions can tie (two tasks created at once); the old index then picks the slot.
 */
function returnIndex(tasks: readonly { position: number }[], placement: TaskPlacement): number {
  const first = tasks.findIndex((task) => task.position >= placement.position);
  if (first === -1) return tasks.length;
  const next = tasks.findIndex((task) => task.position > placement.position);
  const last = next === -1 ? tasks.length : next;
  return Math.min(Math.max(placement.index, first), last);
}

/** Clears `userId` off every task assigned to them; anything unchanged keeps its reference. */
function unassignUser(columns: ColumnWithTasks[], userId: string): ColumnWithTasks[] {
  const isAssigned = (task: TaskWithAssignee) => task.assigneeId === userId;
  if (!columns.some((col) => col.tasks.some(isAssigned))) return columns;
  return columns.map((col) =>
    col.tasks.some(isAssigned)
      ? {
          ...col,
          tasks: col.tasks.map((task) =>
            isAssigned(task) ? { ...task, assigneeId: null, assignee: null } : task,
          ),
        }
      : col,
  );
}

/**
 * Identity reconciliation for `SYNC_STATE`. A realtime refetch deserializes a
 * brand-new object tree, so a naive replace would break every memoized card.
 * We keep the previous object reference whenever the row is materially
 * unchanged, which lets `React.memo` bail out of the vast majority of cards.
 */
function isSameTask(prev: TaskWithAssignee, next: TaskWithAssignee): boolean {
  return (
    prev.id === next.id &&
    prev.columnId === next.columnId &&
    prev.position === next.position &&
    timestamp(prev.updatedAt) === timestamp(next.updatedAt) &&
    // `updatedAt` alone is not enough: an optimistic edit mutates fields without
    // bumping it, and a rollback `SYNC_STATE` must not preserve that object.
    prev.title === next.title &&
    prev.description === next.description &&
    prev.priority === next.priority &&
    prev.assigneeId === next.assigneeId &&
    prev.assignee?.id === next.assignee?.id &&
    (prev.dueDate === next.dueDate ||
      (prev.dueDate != null &&
        next.dueDate != null &&
        timestamp(prev.dueDate) === timestamp(next.dueDate))) &&
    prev.labels.length === next.labels.length &&
    prev.labels.every((label, i) => label === next.labels[i])
  );
}

function isSameColumnMeta(prev: ColumnWithTasks, next: ColumnWithTasks): boolean {
  return (
    prev.id === next.id &&
    prev.title === next.title &&
    prev.color === next.color &&
    prev.position === next.position &&
    timestamp(prev.updatedAt) === timestamp(next.updatedAt)
  );
}

function isSameMember(prev: BoardMemberWithProfile, next: BoardMemberWithProfile): boolean {
  return (
    prev.id === next.id &&
    prev.role === next.role &&
    prev.userId === next.userId &&
    timestamp(prev.profile.updatedAt) === timestamp(next.profile.updatedAt)
  );
}

function reconcileColumns(
  prevColumns: ColumnWithTasks[],
  nextColumns: ColumnWithTasks[],
): ColumnWithTasks[] {
  const prevByColumnId = new Map(prevColumns.map((col) => [col.id, col]));
  const prevTasksById = new Map<string, TaskWithAssignee>();
  for (const col of prevColumns) {
    for (const task of col.tasks) prevTasksById.set(task.id, task);
  }

  let columnsChanged = prevColumns.length !== nextColumns.length;

  const columns = nextColumns.map((nextCol, columnIndex) => {
    const prevCol = prevByColumnId.get(nextCol.id);

    let tasksChanged = prevCol === undefined || prevCol.tasks.length !== nextCol.tasks.length;
    const tasks = nextCol.tasks.map((nextTask, taskIndex) => {
      const prevTask = prevTasksById.get(nextTask.id);
      if (prevTask && isSameTask(prevTask, nextTask)) {
        // Same row, but it may have shifted index or column.
        if (!prevCol || prevCol.tasks[taskIndex] !== prevTask) tasksChanged = true;
        return prevTask;
      }
      tasksChanged = true;
      return nextTask;
    });

    if (prevCol && !tasksChanged && isSameColumnMeta(prevCol, nextCol)) {
      if (prevColumns[columnIndex] !== prevCol) columnsChanged = true;
      return prevCol;
    }

    columnsChanged = true;
    return { ...nextCol, tasks };
  });

  return columnsChanged ? columns : prevColumns;
}

function reconcileMembers(
  prevMembers: BoardMemberWithProfile[],
  nextMembers: BoardMemberWithProfile[],
): BoardMemberWithProfile[] {
  if (prevMembers.length !== nextMembers.length) return nextMembers;
  const prevById = new Map(prevMembers.map((member) => [member.id, member]));
  let changed = false;
  const members = nextMembers.map((nextMember, index) => {
    const prevMember = prevById.get(nextMember.id);
    if (prevMember && isSameMember(prevMember, nextMember)) {
      if (prevMembers[index] !== prevMember) changed = true;
      return prevMember;
    }
    changed = true;
    return nextMember;
  });
  return changed ? members : prevMembers;
}

function isSameMeta(prev: BoardMeta, next: BoardMeta): boolean {
  return prev.title === next.title && prev.description === next.description;
}

function reconcileState(prev: BoardState, next: BoardState): BoardState {
  const meta = isSameMeta(prev.meta, next.meta) ? prev.meta : next.meta;
  const columns = reconcileColumns(prev.columns, next.columns);
  const members = reconcileMembers(prev.members, next.members);
  if (meta === prev.meta && columns === prev.columns && members === prev.members) return prev;
  return { meta, columns, members };
}

export function boardReducer(state: BoardState, action: BoardAction): BoardState {
  switch (action.type) {
    case 'SYNC_STATE':
      return reconcileState(state, action.payload);

    case 'ADD_TASK': {
      const task = action.payload;
      // Idempotent by id, in any column (a collaborator may have moved it): a
      // resync may already hold this task, and its copy is at least as fresh.
      if (state.columns.some((col) => col.tasks.some((t) => t.id === task.id))) return state;
      return {
        ...state,
        columns: state.columns.map((col) =>
          col.id === task.columnId ? { ...col, tasks: [...col.tasks, task].sort(byPosition) } : col,
        ),
      };
    }

    case 'UPDATE_TASK': {
      const updated = action.payload;
      const sourceColumn = state.columns.find((col) =>
        col.tasks.some((task) => task.id === updated.id),
      );
      if (!sourceColumn) return state;

      const existing = sourceColumn.tasks.find((task) => task.id === updated.id);
      if (!existing) return state;

      const merged: TaskWithAssignee = { ...existing, ...updated };
      const targetColumnId = updated.columnId ?? sourceColumn.id;

      // In-place edit: only the task object changes identity.
      if (targetColumnId === sourceColumn.id) {
        return {
          ...state,
          columns: state.columns.map((col) =>
            col.id !== sourceColumn.id
              ? col
              : {
                  ...col,
                  tasks: col.tasks.map((task) => (task.id === updated.id ? merged : task)),
                },
          ),
        };
      }

      const targetColumn = state.columns.find((col) => col.id === targetColumnId);
      // Unknown target column (e.g. not yet synced): leave the card where it is
      // rather than dropping it out of the board entirely.
      if (!targetColumn) return state;

      // A column change must physically relocate the card, otherwise its
      // `columnId` contradicts the container it renders in.
      const relocated: TaskWithAssignee =
        updated.position === undefined
          ? { ...merged, position: positionAfterLast(targetColumn.tasks) }
          : merged;

      return {
        ...state,
        columns: state.columns.map((col) => {
          if (col.id === sourceColumn.id) {
            return { ...col, tasks: col.tasks.filter((task) => task.id !== updated.id) };
          }
          if (col.id === targetColumn.id) {
            return { ...col, tasks: [...col.tasks, relocated].sort(byPosition) };
          }
          return col;
        }),
      };
    }

    case 'DELETE_TASK': {
      const { taskId, columnId } = action.payload;
      return {
        ...state,
        columns: state.columns.map((col) =>
          col.id === columnId ? { ...col, tasks: col.tasks.filter((t) => t.id !== taskId) } : col,
        ),
      };
    }

    case 'MOVE_TASK': {
      const { taskId, fromColumnId, toColumnId, toIndex } = action.payload;

      // By id, never by the drag's source index: a sync that landed mid-drag may have
      // shifted the list, and the index would then pick up a different card.
      const taskToMove = state.columns
        .find((c) => c.id === fromColumnId)
        ?.tasks.find((t) => t.id === taskId);

      // The target column may be gone too: leave the card where it is rather than
      // dropping it out of the board entirely.
      if (!taskToMove || !state.columns.some((c) => c.id === toColumnId)) return state;

      if (fromColumnId === toColumnId) {
        // Same-column reorder: take the task out, then give it a position between its
        // new neighbours. Every other task keeps its identity.
        return {
          ...state,
          columns: state.columns.map((col) => {
            if (col.id !== fromColumnId) return col;
            const tasks = col.tasks.filter((t) => t.id !== taskId);
            const position = positionBetween(tasks[toIndex - 1], tasks[toIndex]);
            tasks.splice(
              toIndex,
              0,
              taskToMove.position === position ? taskToMove : { ...taskToMove, position },
            );
            return { ...col, tasks };
          }),
        };
      }

      return {
        ...state,
        columns: state.columns.map((col) => {
          if (col.id === fromColumnId) {
            return { ...col, tasks: col.tasks.filter((t) => t.id !== taskId) };
          }
          if (col.id === toColumnId) {
            const tasks = [...col.tasks];
            tasks.splice(toIndex, 0, {
              ...taskToMove,
              columnId: toColumnId,
              position: positionBetween(tasks[toIndex - 1], tasks[toIndex]),
            });
            return { ...col, tasks };
          }
          return col;
        }),
      };
    }

    case 'REVERT_MOVE': {
      const { taskId, from, to } = action.payload;
      const current = findTaskPlacement(state, taskId);
      const task = state.columns
        .find((col) => col.id === to.columnId)
        ?.tasks.find((t) => t.id === taskId);
      // Anything that took the card off `to` (a sync, a collaborator, a delete) is newer
      // than the failed move, so there is nothing left to undo.
      if (!current || !task || !isSamePlacement(current, to)) return state;
      // The source column is gone: leave the card rather than dropping it off the board.
      if (!state.columns.some((col) => col.id === from.columnId)) return state;

      return {
        ...state,
        columns: state.columns.map((col) => {
          if (col.id !== from.columnId && col.id !== to.columnId) return col;
          const tasks = col.tasks.filter((t) => t.id !== taskId);
          if (col.id === from.columnId) {
            // Only the placement goes back; an edit made to the card meanwhile stays.
            const { columnId, position } = from;
            tasks.splice(returnIndex(tasks, from), 0, { ...task, columnId, position });
          }
          return { ...col, tasks };
        }),
      };
    }

    case 'ADD_COLUMN': {
      // Idempotent by id: a resync may already hold this column, and its copy is
      // at least as fresh.
      if (state.columns.some((col) => col.id === action.payload.id)) return state;
      return { ...state, columns: [...state.columns, action.payload] };
    }

    case 'UPDATE_COLUMN': {
      const updated = action.payload;
      return {
        ...state,
        columns: state.columns.map((col) => (col.id === updated.id ? { ...col, ...updated } : col)),
      };
    }

    case 'DELETE_COLUMN': {
      return {
        ...state,
        columns: state.columns.filter((col) => col.id !== action.payload.columnId),
      };
    }

    case 'REORDER_COLUMN': {
      const { fromIndex, toIndex } = action.payload;
      const columns = [...state.columns];
      const [moved] = columns.splice(fromIndex, 1);
      if (!moved) return state;
      const position = positionBetween(columns[toIndex - 1], columns[toIndex]);
      columns.splice(toIndex, 0, moved.position === position ? moved : { ...moved, position });
      return { ...state, columns };
    }

    case 'ADD_MEMBER': {
      // Idempotent by id: a resync may already hold this member, and its copy is
      // at least as fresh.
      if (state.members.some((member) => member.id === action.payload.id)) return state;
      return { ...state, members: [...state.members, action.payload] };
    }

    case 'UPDATE_MEMBER': {
      const updated = action.payload;
      const existing = state.members.find((member) => member.id === updated.id);
      // Absent: a resync already removed them, so don't bring them back. Same row:
      // the echo beat this response, so keep the reference and skip the re-render.
      if (!existing || isSameMember(existing, updated)) return state;
      return {
        ...state,
        members: state.members.map((member) => (member.id === updated.id ? updated : member)),
      };
    }

    case 'REMOVE_MEMBER': {
      // `memberId` is the membership row; tasks point at the user behind it.
      const removed = state.members.find((member) => member.id === action.payload.memberId);
      if (!removed) return state;
      return {
        ...state,
        // The server unassigns them in the same transaction as the removal.
        columns: unassignUser(state.columns, removed.userId),
        members: state.members.filter((member) => member.id !== removed.id),
      };
    }

    case 'UPDATE_BOARD': {
      const meta = { ...state.meta, ...action.payload };
      return isSameMeta(state.meta, meta) ? state : { ...state, meta };
    }

    default:
      return state;
  }
}

interface BoardProviderProps {
  children: React.ReactNode;
  board: BoardWithDetails;
  currentUserId: string;
  userRole: 'OWNER' | 'EDITOR' | 'VIEWER';
}

export function BoardProvider({ children, board, currentUserId, userRole }: BoardProviderProps) {
  const [state, dispatchToReducer] = useReducer(boardReducer, {
    meta: { title: board.title, description: board.description },
    columns: board.columns,
    members: board.members,
  });
  const pendingMovesRef = useRef<PendingMove[]>([]);
  const dispatch = useCallback((action: BoardAction) => {
    dispatchToReducer(holdPlacement(action, pendingMovesRef.current));
  }, []);

  // Derive the current user's role from live membership so a role change pushed
  // over realtime takes effect without a reload — e.g. a demotion to VIEWER
  // disables dragging/editing immediately. Falls back to the server-provided
  // `userRole` if the member row hasn't synced yet. (A removed member is
  // redirected away by useRealtime, so absence-after-sync isn't handled here.)
  const currentRole = state.members.find((m) => m.userId === currentUserId)?.role ?? userRole;
  const canEdit = currentRole === 'OWNER' || currentRole === 'EDITOR';
  const isOwner = currentRole === 'OWNER';

  // An inline object literal here would be a new value on every render, so
  // every column and every card would re-render on every dispatch regardless
  // of `React.memo`.
  const value = useMemo<BoardContextValue>(
    () => ({ state, dispatch, pendingMovesRef, board, currentUserId, canEdit, isOwner }),
    [state, dispatch, board, currentUserId, canEdit, isOwner],
  );

  return <BoardContext.Provider value={value}>{children}</BoardContext.Provider>;
}

export function useBoardContext(): BoardContextValue {
  const context = useContext(BoardContext);
  if (!context) throw new Error('useBoardContext must be used within a BoardProvider');
  return context;
}
