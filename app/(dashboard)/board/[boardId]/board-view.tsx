'use client';

import { useRef, useState } from 'react';
import { DragDropContext, type DropResult, type ResponderProvided } from '@hello-pangea/dnd';
import { Sparkles } from 'lucide-react';
import { toast } from 'sonner';

import { AddColumnButton } from '@/components/board/add-column-button';
import { ActivityFeed } from '@/components/board/activity-feed';
import { BoardHeader } from '@/components/board/board-header';
import { Column } from '@/components/board/column';
import { TaskDetailDialog } from '@/components/board/task-detail-dialog';
import {
  BoardProvider,
  boardReducer,
  findTaskPlacement,
  isSamePlacement,
  useBoardContext,
} from '@/contexts/board-context';
import { useRealtime } from '@/hooks/use-realtime';
import { focusById, taskCardId } from '@/lib/dom-ids';
import {
  DRAG_HANDLE_INSTRUCTIONS,
  announceDragEnd,
  announceDragStart,
  announceDragUpdate,
} from '@/lib/drag-announcements';
import { moveTask } from '@/app/actions/task-actions';
import type { BoardAction, BoardWithDetails, TaskPlacement, TaskWithAssignee } from '@/types';

interface BoardViewProps {
  board: BoardWithDetails;
  currentUserId: string;
  userRole: 'OWNER' | 'EDITOR' | 'VIEWER';
}

/** A drop whose save has not settled: where it took the card from, and where it put it. */
interface PendingMove {
  taskId: string;
  from: TaskPlacement;
  to: TaskPlacement;
}

/** Takes a settled drop off the list; returns the same card's next unsettled one, if any. */
function settleMove(pendingMoves: PendingMove[], settled: PendingMove): PendingMove | undefined {
  const index = pendingMoves.indexOf(settled);
  pendingMoves.splice(index, 1);
  return pendingMoves.slice(index).find((move) => move.taskId === settled.taskId);
}

function BoardContent() {
  const { state, dispatch, board, canEdit, isOwner } = useBoardContext();
  const [selectedTask, setSelectedTask] = useState<TaskWithAssignee | null>(null);
  const [activityOpen, setActivityOpen] = useState(false);
  // Unsettled drops, oldest first. Only event handlers read it, so it needs no re-render.
  const pendingMovesRef = useRef<PendingMove[]>([]);

  // Drives the first-run coaching hint: a board with columns but no tasks yet.
  const taskCount = state.columns.reduce((sum, col) => sum + col.tasks.length, 0);

  const realtimeStatus = useRealtime(board.id, dispatch);

  async function handleDragEnd(result: DropResult, provided: ResponderProvided) {
    // dnd only takes an announcement synchronously, so say it before any return or await.
    provided.announce(announceDragEnd(result, state.columns));

    // Cards are isDragDisabled for viewers, so this shouldn't fire for them —
    // but guard anyway: a role change mid-drag must never optimistically move a
    // card only for the server to reject it.
    if (!canEdit) return;

    const { source, destination, draggableId } = result;
    if (!destination) return;
    if (source.droppableId === destination.droppableId && source.index === destination.index)
      return;

    // Optimistic update
    const move: BoardAction = {
      type: 'MOVE_TASK',
      payload: {
        taskId: draggableId,
        fromColumnId: source.droppableId,
        toColumnId: destination.droppableId,
        toIndex: destination.index,
      },
    };
    // A revert must know exactly where the move puts the card. The reducer is pure, so
    // running it here gives the placement the dispatch below will.
    const from = findTaskPlacement(state, draggableId);
    const to = findTaskPlacement(boardReducer(state, move), draggableId);
    const pending: PendingMove | null = from && to ? { taskId: draggableId, from, to } : null;
    if (pending) pendingMovesRef.current.push(pending);
    dispatch(move);

    // Server sync
    let error: string | undefined;
    try {
      const moved = await moveTask({
        taskId: draggableId,
        targetColumnId: destination.droppableId,
        targetIndex: destination.index,
      });
      error = moved.error;
    } catch (err) {
      // The action itself rejected (offline, aborted fetch): revert exactly as for an { error }.
      console.error('moveTask failed:', err);
      error = 'Failed to move task';
    }
    const laterMove = pending && settleMove(pendingMovesRef.current, pending);
    if (error) {
      // 'Forbidden' means the caller lost edit rights (e.g. demoted to viewer
      // between render and drop) — say so rather than a generic failure.
      toast.error(
        error === 'Forbidden'
          ? "You're a viewer — you can't move tasks on this board"
          : 'Failed to move task',
      );
      if (pending && laterMove) {
        // Dragged again before this save failed: that drop now decides where the card is.
        // Should it fail too, the card belongs where this one started, because the server
        // never stored the stop in between.
        if (isSamePlacement(laterMove.from, pending.to)) laterMove.from = pending.from;
      } else if (pending) {
        // The reducer decides against its current state, which a sync may have replaced
        // since the drop, and leaves the card alone if it is no longer where we put it.
        dispatch({ type: 'REVERT_MOVE', payload: pending });
      }
      // Moving back remounts the card in its old list, which drops a keyboard user's focus
      // to <body>. Only then: never take focus from wherever the user has since moved it.
      requestAnimationFrame(() => {
        if (document.activeElement === document.body) focusById(taskCardId(draggableId));
      });
    }
  }

  return (
    <div className="flex h-[calc(100dvh-56px)] flex-col overflow-hidden">
      <BoardHeader realtimeStatus={realtimeStatus} onOpenActivity={() => setActivityOpen(true)} />

      {/* First-run coaching: only while the board has columns but no tasks, and only
          for members who can act on it (viewers cannot add tasks). Stateless — it
          disappears as soon as the first task exists. */}
      {canEdit && state.columns.length > 0 && taskCount === 0 && (
        <div className="bg-muted/40 border-b px-4 py-2.5 sm:px-6">
          <p className="text-muted-foreground flex items-center gap-2 text-sm">
            <Sparkles className="h-4 w-4 shrink-0" aria-hidden="true" />
            <span>
              Your board is ready — add your first task with{' '}
              <span className="text-foreground font-medium">Add task</span> in any column
              {isOwner && (
                <>
                  , or <span className="text-foreground font-medium">Share</span> it to collaborate
                  in real time
                </>
              )}
              .
            </span>
          </p>
        </div>
      )}

      {/* The only scroll container for every column list, on both axes. @hello-pangea/dnd
          supports one scroll parent per Droppable; a column that also scrolled would be
          nested (dev warning, and auto-scroll + keyboard moves stop tracking the board).
          `relative` makes it the containing block for absolutely positioned descendants
          (`sr-only` text), which would otherwise escape it and stretch the page.
          `data-board-scroll-container` is also a test hook. */}
      <div className="relative flex-1 overflow-auto" data-board-scroll-container>
        <DragDropContext
          dragHandleUsageInstructions={DRAG_HANDLE_INSTRUCTIONS}
          onDragStart={(start, provided) =>
            provided.announce(announceDragStart(start, state.columns))
          }
          onDragUpdate={(update, provided) =>
            provided.announce(announceDragUpdate(update, state.columns))
          }
          onDragEnd={handleDragEnd}
        >
          {/* min-h-full + items-stretch: every list spans the board's full height, so
              wherever the board is scrolled, each column still shows a drop area (dnd
              clips a list to its scroll parent's viewport). w-max keeps the end padding. */}
          <div className="flex min-h-full w-max items-stretch gap-4 p-4 sm:p-6">
            {state.columns.map((column) => (
              <Column key={column.id} column={column} onTaskClick={setSelectedTask} />
            ))}
            {canEdit && (
              <div className="self-start">
                <AddColumnButton />
              </div>
            )}
          </div>
        </DragDropContext>
      </div>

      <TaskDetailDialog task={selectedTask} onClose={() => setSelectedTask(null)} />
      <ActivityFeed boardId={board.id} open={activityOpen} onOpenChange={setActivityOpen} />
    </div>
  );
}

export function BoardView({ board, currentUserId, userRole }: BoardViewProps) {
  return (
    <BoardProvider board={board} currentUserId={currentUserId} userRole={userRole}>
      <BoardContent />
    </BoardProvider>
  );
}
