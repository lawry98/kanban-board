import type { ComponentProps } from 'react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type * as Dnd from '@hello-pangea/dnd';
import { toast } from 'sonner';

type DndProps = ComponentProps<typeof Dnd.DragDropContext>;

// Real dnd throughout; this wrapper only records the props BoardView hands the context,
// because jsdom can't run a drag to fire the responders.
const dnd = vi.hoisted(() => ({ props: null as DndProps | null }));
vi.mock('@hello-pangea/dnd', async (importOriginal) => {
  const actual = await importOriginal<typeof Dnd>();
  return {
    ...actual,
    DragDropContext: (props: DndProps) => {
      dnd.props = props;
      return <actual.DragDropContext {...props} />;
    },
  };
});

// BoardView pulls in the realtime hook (Supabase), the header (another session's
// component, which reaches server actions) and the server actions themselves.
vi.mock('@/hooks/use-realtime', () => ({ useRealtime: vi.fn() }));
vi.mock('@/components/board/board-header', () => ({ BoardHeader: () => null }));
vi.mock('@/components/board/activity-feed', () => ({ ActivityFeed: () => null }));
vi.mock('@/app/actions/task-actions', () => ({
  moveTask: vi.fn(),
  createTask: vi.fn(),
  updateTask: vi.fn(),
  deleteTask: vi.fn(),
}));
vi.mock('@/app/actions/column-actions', () => ({
  createColumn: vi.fn(),
  updateColumn: vi.fn(),
  deleteColumn: vi.fn(),
}));
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

import { BoardView } from '@/app/(dashboard)/board/[boardId]/board-view';
import { moveTask, updateTask } from '@/app/actions/task-actions';
import { useRealtime } from '@/hooks/use-realtime';
import { taskCardId } from '@/lib/dom-ids';
import { DRAG_HANDLE_INSTRUCTIONS } from '@/lib/drag-announcements';
import type { BoardAction, BoardWithDetails, ColumnWithTasks, TaskWithAssignee } from '@/types';

const EPOCH = new Date('2026-01-01T00:00:00.000Z');
const USER_ID = '44444444-4444-4444-8444-444444444444';

function makeTask(id: string, columnId: string, title: string, position = 1000): TaskWithAssignee {
  return {
    id,
    columnId,
    boardId: 'board-1',
    title,
    description: null,
    position,
    priority: 'NONE',
    labels: [],
    dueDate: null,
    assigneeId: null,
    createdBy: USER_ID,
    createdAt: EPOCH,
    updatedAt: EPOCH,
    assignee: null,
    creator: null,
  };
}

function makeColumn(id: string, title: string, tasks: TaskWithAssignee[] = []): ColumnWithTasks {
  return {
    id,
    boardId: 'board-1',
    title,
    color: null,
    position: 1000,
    createdAt: EPOCH,
    updatedAt: EPOCH,
    tasks,
  };
}

const COLUMNS = [
  makeColumn('todo', 'To do', [makeTask('t1', 'todo', 'Write launch post')]),
  makeColumn('doing', 'Doing'),
];

function renderBoard(
  columns: ColumnWithTasks[] = COLUMNS,
  userRole: 'OWNER' | 'EDITOR' | 'VIEWER' = 'OWNER',
) {
  // Only the fields BoardProvider/BoardContent read; the rest is cast.
  const board = {
    id: 'board-1',
    title: 'QA board',
    columns,
    members: [],
  } as unknown as BoardWithDetails;
  return render(<BoardView board={board} currentUserId={USER_ID} userRole={userRole} />);
}

// What dnd treats as a scroll parent. `overflow-hidden` is deliberately absent: dnd ignores it.
const SCROLLS = /\boverflow-(auto|scroll|x-auto|y-auto|x-scroll|y-scroll)\b/;

// Radix ScrollArea sets overflow inline rather than by class, so check both.
function scrolls(el: HTMLElement): boolean {
  return SCROLLS.test(el.className) || /auto|scroll/.test(el.style.overflowX + el.style.overflowY);
}

beforeAll(() => {
  // Radix (dialog, select) calls these; jsdom implements none of them.
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
  Element.prototype.hasPointerCapture ??= () => false;
  Element.prototype.scrollIntoView ??= () => {};
});

beforeEach(() => {
  vi.clearAllMocks();
  dnd.props = null;
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('BoardView scroll structure', () => {
  it('gives every column list exactly one scroll parent: the board', () => {
    const { container } = renderBoard();
    const lists = container.querySelectorAll('[data-rfd-droppable-id]');
    expect(lists).toHaveLength(2);
    for (const list of lists) {
      const scrollers: HTMLElement[] = [];
      for (let el: HTMLElement | null = list as HTMLElement; el; el = el.parentElement) {
        if (scrolls(el)) scrollers.push(el);
      }
      expect(scrollers).toHaveLength(1);
      expect(scrollers[0]).toHaveAttribute('data-board-scroll-container');
    }
  });
});

describe('BoardView layout containment', () => {
  // A task with every piece of sr-only card text: hidden labels, a due date, an assignee.
  const DETAILED: TaskWithAssignee = {
    ...makeTask('t1', 'todo', 'Write launch post'),
    labels: ['launch', 'copy', 'blog', 'seo'],
    dueDate: new Date('2026-10-02T00:00:00.000Z'),
    assigneeId: USER_ID,
    assignee: { id: USER_ID, fullName: 'Ada Lovelace', avatarUrl: null },
  };

  /** The nearest ancestor that is a containing block for `position: absolute`. */
  function positionedAncestor(el: HTMLElement): HTMLElement | null {
    for (let a = el.parentElement; a; a = a.parentElement) {
      if (/\b(relative|absolute|fixed|sticky)\b/.test(a.className)) return a;
      if (a.style.position && a.style.position !== 'static') return a;
    }
    return null;
  }

  // jsdom has no layout, so pin the cause instead: `sr-only` is `position: absolute`, and
  // with no positioned ancestor it escapes the board's overflow and stretches the page.
  it('keeps every sr-only element inside a positioned ancestor within the board', () => {
    const { container } = renderBoard([makeColumn('todo', 'To do', [DETAILED])]);
    const board = container.querySelector<HTMLElement>('[data-board-scroll-container]')!;
    const hidden = board.querySelectorAll<HTMLElement>('.sr-only');
    expect(hidden.length).toBeGreaterThanOrEqual(3);

    const card = screen.getByRole('button', { name: 'Write launch post' });
    for (const el of hidden) {
      const anchor = positionedAncestor(el);
      expect(board).toContainElement(anchor);
      // Inside a card, the card itself is the anchor.
      if (card.contains(el)) expect(card).toContainElement(anchor);
    }
  });
});

describe('BoardView drag instructions', () => {
  it('tells an editor on a card that Enter opens it', () => {
    renderBoard();
    expect(screen.getByRole('button', { name: 'Write launch post' })).toHaveAccessibleDescription(
      /Press Enter to open the task/,
    );
  });
});

describe('BoardView drag announcements', () => {
  // UUID-shaped ids, as in the real app: a leak of any of them is unmistakable.
  const TODO = '11111111-1111-4111-8111-111111111111';
  const DOING = '22222222-2222-4222-8222-222222222222';
  const TASK = '33333333-3333-4333-8333-333333333333';
  const IDS = [TODO, DOING, TASK];

  const columns = [
    makeColumn(TODO, 'To do', [makeTask(TASK, TODO, 'Write launch post')]),
    makeColumn(DOING, 'Doing'),
  ];
  const source = { droppableId: TODO, index: 0 };

  function props(): DndProps {
    if (!dnd.props) throw new Error('DragDropContext did not render');
    return dnd.props;
  }

  // The context's responders receive dnd's `provided`; this stands in for it.
  function announcer() {
    return { announce: vi.fn() };
  }

  function drop(overrides: Partial<Dnd.DropResult>): Dnd.DropResult {
    return {
      draggableId: TASK,
      type: 'DEFAULT',
      mode: 'SNAP',
      source,
      destination: null,
      combine: null,
      reason: 'DROP',
      ...overrides,
    };
  }

  function said(provided: ReturnType<typeof announcer>): string {
    expect(provided.announce).toHaveBeenCalledTimes(1);
    const [message] = provided.announce.mock.calls[0] as [string];
    for (const id of IDS) expect(message).not.toContain(id);
    return message;
  }

  it('hands dnd the keyboard usage instructions', () => {
    renderBoard(columns);
    expect(props().dragHandleUsageInstructions).toBe(DRAG_HANDLE_INSTRUCTIONS);
  });

  it('announces the pick-up with names', () => {
    renderBoard(columns);
    const provided = announcer();
    props().onDragStart?.({ draggableId: TASK, type: 'DEFAULT', mode: 'SNAP', source }, provided);
    expect(said(provided)).toBe(
      'Picked up Write launch post. It is at position 1 of 1 in the To do column.',
    );
  });

  it('announces each move with names', () => {
    renderBoard(columns);
    const provided = announcer();
    props().onDragUpdate?.(
      {
        draggableId: TASK,
        type: 'DEFAULT',
        mode: 'SNAP',
        source,
        destination: { droppableId: DOING, index: 0 },
        combine: null,
      },
      provided,
    );
    expect(said(provided)).toBe('Moved to position 1 of 1 in the Doing column.');
  });

  it('announces a completed drop, then syncs it', async () => {
    vi.mocked(moveTask).mockResolvedValue({ data: true });
    renderBoard(columns);
    const provided = announcer();
    await act(() =>
      props().onDragEnd(drop({ destination: { droppableId: DOING, index: 0 } }), provided),
    );
    expect(said(provided)).toBe(
      'Dropped Write launch post at position 1 of 1 in the Doing column.',
    );
    expect(moveTask).toHaveBeenCalledTimes(1);
  });

  it('still announces a drop back into the same slot', async () => {
    renderBoard(columns);
    const provided = announcer();
    await act(() => props().onDragEnd(drop({ destination: source }), provided));
    expect(said(provided)).toBe(
      'Dropped Write launch post at position 1 of 1 in the To do column.',
    );
    expect(moveTask).not.toHaveBeenCalled();
  });

  it('still announces a cancelled drag and a drop outside every column', async () => {
    renderBoard(columns);
    const cancelled = announcer();
    await act(() => props().onDragEnd(drop({ reason: 'CANCEL' }), cancelled));
    expect(said(cancelled)).toBe(
      'Movement cancelled. Write launch post is back at position 1 of 1 in the To do column.',
    );

    const outside = announcer();
    await act(() => props().onDragEnd(drop({}), outside));
    expect(said(outside)).toMatch(/was dropped outside a column/);
    expect(moveTask).not.toHaveBeenCalled();
  });

  describe('when the server rejects the move', () => {
    beforeEach(() => {
      vi.mocked(moveTask).mockResolvedValue({ error: 'Failed to move task' });
    });

    it('returns focus to the card if the revert left it on <body>', async () => {
      renderBoard(columns);
      expect(document.activeElement).toBe(document.body);

      await act(() =>
        props().onDragEnd(drop({ destination: { droppableId: DOING, index: 0 } }), announcer()),
      );

      // The card moved back into its old list: a fresh element under the same id.
      await waitFor(() => expect(document.getElementById(taskCardId(TASK))).toHaveFocus());
    });

    it('handles a rejected request like an error result: toast, revert, refocus', async () => {
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
      vi.mocked(moveTask).mockRejectedValue(new Error('offline'));
      const { container } = renderBoard(columns);

      await act(() =>
        props().onDragEnd(drop({ destination: { droppableId: DOING, index: 0 } }), announcer()),
      );

      expect(consoleError).toHaveBeenCalled();
      expect(toast.error).toHaveBeenCalledWith('Failed to move task');
      const card = document.getElementById(taskCardId(TASK));
      expect(container.querySelector(`[data-rfd-droppable-id="${TODO}"]`)).toContainElement(card);
      await waitFor(() => expect(document.getElementById(taskCardId(TASK))).toHaveFocus());
    });

    it('leaves focus alone when the user has moved on', async () => {
      renderBoard(columns);
      const addColumn = screen.getByRole('button', { name: 'Add column' });
      addColumn.focus();

      await act(() =>
        props().onDragEnd(drop({ destination: { droppableId: DOING, index: 0 } }), announcer()),
      );
      await act(() => new Promise(requestAnimationFrame));

      expect(addColumn).toHaveFocus();
    });
  });

  it('announces even where the viewer guard stops the move', async () => {
    renderBoard(columns, 'VIEWER');
    const provided = announcer();
    await act(() =>
      props().onDragEnd(drop({ destination: { droppableId: DOING, index: 0 } }), provided),
    );
    expect(said(provided)).toMatch(/^Dropped Write launch post/);
    expect(moveTask).not.toHaveBeenCalled();
  });
});

describe('BoardView failed move', () => {
  type MoveResult = Awaited<ReturnType<typeof moveTask>>;

  const LATER = new Date('2026-01-02T00:00:00.000Z');

  /** Cards 1, 2, 3 in To do and card 4 in Doing, as the server stores them. */
  function serverColumns(): ColumnWithTasks[] {
    return [
      makeColumn('todo', 'To do', [
        makeTask('1', 'todo', 'One', 1000),
        makeTask('2', 'todo', 'Two', 2000),
        makeTask('3', 'todo', 'Three', 3000),
      ]),
      makeColumn('doing', 'Doing', [makeTask('4', 'doing', 'Four', 1000)]),
    ];
  }

  /** Card ids per column, in the order they are on screen. */
  function layout(): Record<string, string[]> {
    return Object.fromEntries(
      [...document.querySelectorAll('[data-rfd-droppable-id]')].map((list) => [
        list.getAttribute('data-rfd-droppable-id'),
        [...list.querySelectorAll('[data-rfd-draggable-id]')].map((card) =>
          card.getAttribute('data-rfd-draggable-id'),
        ),
      ]),
    );
  }

  /** Dispatches as useRealtime does: through the `dispatch` BoardView handed it. */
  function dispatch(action: BoardAction) {
    const call = vi.mocked(useRealtime).mock.lastCall;
    if (!call) throw new Error('useRealtime was not called');
    act(() => call[1](action));
  }

  function sync(columns: ColumnWithTasks[]) {
    dispatch({
      type: 'SYNC_STATE',
      payload: { meta: { title: 'QA board', description: null }, columns, members: [] },
    });
  }

  /** Drops a card and leaves its save pending; the returned functions settle it. */
  function drag(taskId: string, from: [string, number], to: [string, number]) {
    let resolve!: (result: MoveResult) => void;
    let reject!: (reason: Error) => void;
    vi.mocked(moveTask).mockReturnValueOnce(
      new Promise<MoveResult>((res, rej) => {
        resolve = res;
        reject = rej;
      }),
    );
    act(() => {
      dnd.props?.onDragEnd(
        {
          draggableId: taskId,
          type: 'DEFAULT',
          mode: 'SNAP',
          source: { droppableId: from[0], index: from[1] },
          destination: { droppableId: to[0], index: to[1] },
          combine: null,
          reason: 'DROP',
        },
        { announce: vi.fn() },
      );
    });
    return {
      succeed: () => act(async () => resolve({ data: true })),
      returnError: (error = 'Failed to move task') => act(async () => resolve({ error })),
      reject: () => act(async () => reject(new Error('offline'))),
    };
  }

  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  // A failed move refocuses its card on the next frame. Let that frame pass, or it can
  // fire inside the next test, whose cards have the same ids, and take the focus there.
  afterEach(() => act(() => new Promise<void>((done) => requestAnimationFrame(() => done()))));

  describe.each(['returnError', 'reject'] as const)('when the save fails (%s)', (fail) => {
    const START = { todo: ['1', '2', '3'], doing: ['4'] };
    const moves = [
      {
        name: 'same-column',
        to: ['todo', 2] as [string, number],
        moved: { todo: ['2', '3', '1'], doing: ['4'] },
      },
      {
        name: 'cross-column',
        to: ['doing', 1] as [string, number],
        moved: { todo: ['2', '3'], doing: ['4', '1'] },
      },
    ];

    describe.each(moves)('$name', ({ to, moved }) => {
      it('puts the card back where it was', async () => {
        renderBoard(serverColumns());
        const save = drag('1', ['todo', 0], to);
        expect(layout()).toEqual(moved);

        await save[fail]();

        expect(layout()).toEqual(START);
        expect(toast.error).toHaveBeenCalledExactlyOnceWith('Failed to move task');
      });

      it('moves nothing when a sync already put the card back', async () => {
        renderBoard(serverColumns());
        const save = drag('1', ['todo', 0], to);
        sync(serverColumns());
        expect(layout()).toEqual(START);

        await save[fail]();

        expect(layout()).toEqual(START);
        expect(toast.error).toHaveBeenCalledExactlyOnceWith('Failed to move task');
      });

      it('leaves the card where a collaborator has since moved it', async () => {
        renderBoard(serverColumns());
        const save = drag('1', ['todo', 0], to);
        const [todo, doing] = serverColumns();
        const elsewhere = { ...makeTask('1', 'doing', 'One', 0), updatedAt: LATER };
        sync([
          { ...todo, tasks: todo.tasks.slice(1) },
          { ...doing, tasks: [elsewhere, ...doing.tasks] },
        ]);

        await save[fail]();

        expect(layout()).toEqual({ todo: ['2', '3'], doing: ['1', '4'] });
      });

      it('moves nothing when the card was deleted meanwhile', async () => {
        renderBoard(serverColumns());
        const save = drag('1', ['todo', 0], to);
        const [todo, doing] = serverColumns();
        sync([{ ...todo, tasks: todo.tasks.slice(1) }, doing]);

        await save[fail]();

        expect(layout()).toEqual({ todo: ['2', '3'], doing: ['4'] });
        expect(toast.error).toHaveBeenCalledExactlyOnceWith('Failed to move task');
      });
    });

    it('keeps a move the server did store before the response failed', async () => {
      // Between 2 and 3 the client and the server compute the same midpoint, so only the
      // synced row's `updatedAt` tells a stored move from an optimistic one.
      renderBoard(serverColumns());
      const save = drag('1', ['todo', 0], ['todo', 1]);
      const [todo, doing] = serverColumns();
      const [, two, three] = todo.tasks;
      const stored = { ...makeTask('1', 'todo', 'One', 2500), updatedAt: LATER };
      sync([{ ...todo, tasks: [two, stored, three] }, doing]);

      await save[fail]();

      expect(layout()).toEqual({ todo: ['2', '1', '3'], doing: ['4'] });
    });

    it('finds the original slot again after other cards were moved', async () => {
      renderBoard(serverColumns());
      const first = drag('2', ['todo', 1], ['doing', 0]);
      // 1 leaves and 3 stays, so 2 belongs before 3 now: index 0, not its old index 1.
      const second = drag('1', ['todo', 0], ['doing', 2]);
      expect(layout()).toEqual({ todo: ['3'], doing: ['2', '4', '1'] });

      await first[fail]();
      await second.succeed();

      expect(layout()).toEqual({ todo: ['2', '3'], doing: ['4', '1'] });
    });

    it('returns focus to a card that a sync moved back before the save failed', async () => {
      renderBoard(serverColumns());
      const save = drag('1', ['todo', 0], ['doing', 1]);
      sync(serverColumns());
      expect(document.activeElement).toBe(document.body);

      await save[fail]();

      await waitFor(() => expect(document.getElementById(taskCardId('1'))).toHaveFocus());
    });
  });

  describe('when the same card is dragged again before the first save settles', () => {
    it('leaves the card at its second drop when only the first save fails', async () => {
      renderBoard(serverColumns());
      const first = drag('1', ['todo', 0], ['doing', 1]);
      const second = drag('1', ['doing', 1], ['doing', 0]);

      await first.returnError();
      expect(layout()).toEqual({ todo: ['2', '3'], doing: ['1', '4'] });

      await second.succeed();
      expect(layout()).toEqual({ todo: ['2', '3'], doing: ['1', '4'] });
    });

    it('goes back to the first drop when only the second save fails', async () => {
      renderBoard(serverColumns());
      const first = drag('1', ['todo', 0], ['doing', 1]);
      const second = drag('1', ['doing', 1], ['doing', 0]);

      await first.succeed();
      await second.returnError();

      expect(layout()).toEqual({ todo: ['2', '3'], doing: ['4', '1'] });
    });

    it('goes back to the original slot, not the unsaved first drop, when both fail', async () => {
      renderBoard(serverColumns());
      const first = drag('1', ['todo', 0], ['doing', 1]);
      const second = drag('1', ['doing', 1], ['doing', 0]);

      await first.returnError();
      await second.returnError();

      expect(layout()).toEqual({ todo: ['1', '2', '3'], doing: ['4'] });
      expect(toast.error).toHaveBeenCalledTimes(2);
    });

    it('goes back to the original slot when both fail, last save first', async () => {
      renderBoard(serverColumns());
      const first = drag('1', ['todo', 0], ['doing', 1]);
      const second = drag('1', ['doing', 1], ['doing', 0]);

      await second.returnError();
      expect(layout()).toEqual({ todo: ['2', '3'], doing: ['4', '1'] });

      await first.returnError();
      expect(layout()).toEqual({ todo: ['1', '2', '3'], doing: ['4'] });
    });

    it('does not undo a later drag back into the slot whose first save failed', async () => {
      // The first and third drops get the same column and position, so the card looks
      // like it is still where the failed first drop left it.
      renderBoard(serverColumns());
      const first = drag('1', ['todo', 0], ['todo', 2]);
      const second = drag('1', ['todo', 2], ['todo', 0]);
      const third = drag('1', ['todo', 0], ['todo', 2]);

      await first.returnError();
      expect(layout()).toEqual({ todo: ['2', '3', '1'], doing: ['4'] });

      await second.returnError();
      await third.returnError();
      expect(layout()).toEqual({ todo: ['1', '2', '3'], doing: ['4'] });
    });
  });

  describe('when an edit of the card answers while its move is saving', () => {
    const moves = [
      {
        name: 'same-column',
        to: ['todo', 2] as [string, number],
        moved: { todo: ['2', '3', '1'], doing: ['4'] },
      },
      {
        name: 'cross-column',
        to: ['doing', 1] as [string, number],
        moved: { todo: ['2', '3'], doing: ['4', '1'] },
      },
    ];

    /** What updateTask returns: the whole stored row, so by default where it was before the drag. */
    function editedRow(stored: Partial<TaskWithAssignee> = {}): TaskWithAssignee {
      return { ...makeTask('1', 'todo', 'Renamed', 1000), updatedAt: LATER, ...stored };
    }

    function answerEdit(stored?: Partial<TaskWithAssignee>) {
      dispatch({ type: 'UPDATE_TASK', payload: editedRow(stored) });
    }

    /**
     * Adding a card re-sorts its column by position, so this exposes a card that is in the
     * right slot with a `position` that says otherwise.
     */
    function addLastCard(columnId: string) {
      dispatch({ type: 'ADD_TASK', payload: makeTask('5', columnId, 'Five', 9000) });
    }

    function expectRenamed() {
      expect(screen.getByRole('button', { name: 'Renamed' })).toHaveAttribute(
        'id',
        taskCardId('1'),
      );
    }

    describe.each(moves)('$name', ({ to, moved }) => {
      it.each(['returnError', 'reject'] as const)(
        'puts the card back, edit included, when the move fails (%s)',
        async (fail) => {
          renderBoard(serverColumns());
          const save = drag('1', ['todo', 0], to);
          answerEdit();
          expect(layout()).toEqual(moved);

          await save[fail]();

          expect(layout()).toEqual({ todo: ['1', '2', '3'], doing: ['4'] });
          expectRenamed();
          addLastCard('todo');
          expect(layout()).toEqual({ todo: ['1', '2', '3', '5'], doing: ['4'] });
        },
      );

      it('keeps the card where it was dropped when the move succeeds', async () => {
        renderBoard(serverColumns());
        const save = drag('1', ['todo', 0], to);
        answerEdit();
        await save.succeed();

        expect(layout()).toEqual(moved);
        expectRenamed();
        addLastCard(to[0]);
        expect(layout()).toEqual({ ...moved, [to[0]]: [...moved[to[0] as 'todo'], '5'] });
      });
    });

    it('covers the real path: save in the dialog, close it, then drag', async () => {
      const user = userEvent.setup();
      let answer!: (result: Awaited<ReturnType<typeof updateTask>>) => void;
      vi.mocked(updateTask).mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
      renderBoard(serverColumns());
      await user.click(screen.getByRole('button', { name: 'One' }));
      const title = screen.getByDisplayValue('One');
      await user.clear(title);
      await user.type(title, 'Renamed');
      await user.click(screen.getByRole('button', { name: 'Save changes' }));
      await user.keyboard('{Escape}');
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

      const save = drag('1', ['todo', 0], ['todo', 2]);
      await act(async () => answer({ data: editedRow() }));
      expect(layout()).toEqual({ todo: ['2', '3', '1'], doing: ['4'] });
      await save.returnError();

      expect(layout()).toEqual({ todo: ['1', '2', '3'], doing: ['4'] });
      expectRenamed();
    });

    describe('and the stored row had changed place too', () => {
      it.each([
        {
          name: 'the edit itself changed the column',
          stored: { columnId: 'doing', position: 2000 },
          back: { todo: ['2', '3'], doing: ['4', '1'] },
        },
        {
          name: 'a collaborator had reordered the column',
          stored: { position: 2500 },
          back: { todo: ['2', '1', '3'], doing: ['4'] },
        },
      ])('goes to the stored slot only if the move fails: $name', async ({ stored, back }) => {
        const { unmount } = renderBoard(serverColumns());
        const succeeding = drag('1', ['todo', 0], ['todo', 2]);
        answerEdit(stored);
        await succeeding.succeed();
        expect(layout()).toEqual({ todo: ['2', '3', '1'], doing: ['4'] });
        unmount();

        renderBoard(serverColumns());
        const failing = drag('1', ['todo', 0], ['todo', 2]);
        answerEdit(stored);
        await failing.returnError();
        expect(layout()).toEqual(back);
      });
    });

    it('goes back to the original slot when the card was dragged twice and both saves fail', async () => {
      renderBoard(serverColumns());
      const first = drag('1', ['todo', 0], ['doing', 1]);
      const second = drag('1', ['doing', 1], ['doing', 0]);
      answerEdit();
      expect(layout()).toEqual({ todo: ['2', '3'], doing: ['1', '4'] });

      await first.returnError();
      await second.returnError();

      expect(layout()).toEqual({ todo: ['1', '2', '3'], doing: ['4'] });
      expectRenamed();
    });

    it('goes back to the first drop when the edit was saved between two drags', async () => {
      // The server steps by 1000 at the end of a column and the client by 1, so the stored
      // position of the first drop is not the one the client gave it.
      renderBoard(serverColumns());
      const first = drag('1', ['todo', 0], ['todo', 2]);
      const second = drag('1', ['todo', 2], ['doing', 0]);
      await first.succeed();
      answerEdit({ position: 4000 });
      expect(layout()).toEqual({ todo: ['2', '3'], doing: ['1', '4'] });

      await second.returnError();

      expect(layout()).toEqual({ todo: ['2', '3', '1'], doing: ['4'] });
    });

    it('still relocates a card whose own moves have all settled', async () => {
      renderBoard(serverColumns());
      const settled = drag('1', ['todo', 0], ['todo', 2]);
      await settled.succeed();
      const other = drag('2', ['todo', 0], ['todo', 1]);

      answerEdit({ columnId: 'doing', position: 2000 });

      expect(layout()).toEqual({ todo: ['3', '2'], doing: ['4', '1'] });
      await other.succeed();
    });
  });

  it('still tells a demoted viewer why the card went back', async () => {
    renderBoard(serverColumns());
    const save = drag('1', ['todo', 0], ['todo', 2]);

    await save.returnError('Forbidden');

    expect(toast.error).toHaveBeenCalledExactlyOnceWith(
      "You're a viewer — you can't move tasks on this board",
    );
    expect(layout()).toEqual({ todo: ['1', '2', '3'], doing: ['4'] });
  });
});
