import { useEffect, type Dispatch } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import {
  OFFLINE_ERROR,
  collectUnhandledRejections,
  redirectErrorTo,
} from './server-action-rejection';

import type { RealtimeStatus } from '@/hooks/use-realtime';
import type { BoardAction, BoardMemberWithProfile, BoardWithDetails } from '@/types';
import type { Role } from '@prisma/client';

// Hoisted so the vi.mock factories (themselves hoisted to the top of the file) can
// close over these spies without a "used before initialization" error.
const { updateBoard, deleteBoard, toastError, toastSuccess } = vi.hoisted(() => ({
  updateBoard: vi.fn(),
  deleteBoard: vi.fn(),
  toastError: vi.fn(),
  toastSuccess: vi.fn(),
}));

vi.mock('sonner', () => ({ toast: { error: toastError, success: toastSuccess } }));
// Required, not optional: without this the test imports the real `'use server'`
// module and, through it, the real Prisma client.
vi.mock('@/app/actions/board-actions', () => ({ updateBoard, deleteBoard }));
// The dialogs have their own tests and pull in more server actions.
vi.mock('@/components/board/members-dialog', () => ({ MembersDialog: () => null }));
vi.mock('@/components/board/share-board-dialog', () => ({ ShareBoardDialog: () => null }));

import { BoardHeader } from '@/components/board/board-header';
import { BoardProvider, useBoardContext } from '@/contexts/board-context';

const EPOCH = new Date('2026-01-01T00:00:00.000Z');

function makeMember(role: Role): BoardMemberWithProfile {
  return {
    id: 'member-1',
    boardId: 'board-1',
    userId: 'user-1',
    role,
    joinedAt: EPOCH,
    profile: {
      id: 'user-1',
      email: 'user-1@example.com',
      fullName: 'Olive Owner',
      avatarUrl: null,
      createdAt: EPOCH,
      updatedAt: EPOCH,
    },
  };
}

function makeBoard(role: Role, title: string): BoardWithDetails {
  /** Only the fields `BoardProvider` and `BoardHeader` read; the rest is cast. */
  return {
    id: 'board-1',
    title,
    description: null,
    columns: [],
    members: [makeMember(role)],
  } as unknown as BoardWithDetails;
}

/** Hands the provider's dispatch to the test, standing in for `useRealtime`. */
function CaptureDispatch({
  onDispatch,
}: {
  onDispatch: (dispatch: Dispatch<BoardAction>) => void;
}) {
  const { dispatch } = useBoardContext();
  useEffect(() => onDispatch(dispatch), [dispatch, onDispatch]);
  return null;
}

function renderHeader(
  role: Role = 'OWNER',
  title = 'QA board',
  realtimeStatus: RealtimeStatus = 'live',
) {
  const board = makeBoard(role, title);
  const captured: { dispatch?: Dispatch<BoardAction> } = {};
  const user = userEvent.setup();
  render(
    <BoardProvider board={board} currentUserId="user-1" userRole={role}>
      <CaptureDispatch
        onDispatch={(dispatch) => {
          captured.dispatch = dispatch;
        }}
      />
      <BoardHeader realtimeStatus={realtimeStatus} onOpenActivity={vi.fn()} />
    </BoardProvider>,
  );
  return { board, captured, user };
}

function heading(): HTMLElement {
  return screen.getByRole('heading', { level: 1 });
}

/** A promise the test settles by hand, to observe state while a request is in flight. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function rename(
  user: ReturnType<typeof userEvent.setup>,
  title: string,
  from = 'QA board',
): Promise<void> {
  await user.click(screen.getByRole('button', { name: from }));
  const input = screen.getByRole('textbox');
  await user.clear(input);
  await user.type(input, `${title}{Enter}`);
}

describe('BoardHeader', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('renders the title from board state and follows a realtime SYNC_STATE rename', () => {
    const { board, captured } = renderHeader();
    expect(heading()).toHaveTextContent('QA board');

    act(() =>
      captured.dispatch?.({
        type: 'SYNC_STATE',
        payload: {
          meta: { title: 'Renamed elsewhere', description: null },
          columns: [],
          members: board.members,
        },
      }),
    );

    expect(heading()).toHaveTextContent('Renamed elsewhere');
  });

  it('renames optimistically and keeps the title the server returns', async () => {
    const request = deferred<{ data: BoardWithDetails }>();
    updateBoard.mockReturnValue(request.promise);
    const { board, user } = renderHeader();

    await rename(user, 'Roadmap');

    // The request has not resolved yet, but the header already shows the new title.
    expect(heading()).toHaveTextContent('Roadmap');
    expect(updateBoard).toHaveBeenCalledTimes(1);
    expect(updateBoard).toHaveBeenCalledWith('board-1', { title: 'Roadmap' });

    await act(async () => request.resolve({ data: { ...board, title: 'Roadmap' } }));

    expect(heading()).toHaveTextContent('Roadmap');
    expect(toastSuccess).toHaveBeenCalledWith('Board updated');
    expect(toastError).not.toHaveBeenCalled();
  });

  it('reverts the title and toasts when the rename fails', async () => {
    const request = deferred<{ error: string }>();
    updateBoard.mockReturnValue(request.promise);
    const { user } = renderHeader();

    await rename(user, 'Roadmap');
    expect(heading()).toHaveTextContent('Roadmap');

    await act(async () => request.resolve({ error: 'Failed to update board' }));

    await waitFor(() => expect(heading()).toHaveTextContent('QA board'));
    expect(toastError).toHaveBeenCalledWith('Failed to update board');
    expect(toastSuccess).not.toHaveBeenCalled();
  });

  it('cancels with Escape without saving', async () => {
    const { user } = renderHeader();

    await user.click(screen.getByRole('button', { name: 'QA board' }));
    await user.type(screen.getByRole('textbox'), ' draft{Escape}');

    expect(updateBoard).not.toHaveBeenCalled();
    expect(heading()).toHaveTextContent('QA board');
  });

  it('ignores the Enter that confirms an IME composition', async () => {
    const { user } = renderHeader();

    await user.click(screen.getByRole('button', { name: 'QA board' }));
    const input = screen.getByRole('textbox');
    await user.clear(input);
    await user.type(input, 'Roadmap');
    // A real keydown whose `isComposing` is true: the Enter that picks an IME candidate.
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true });

    // The editor stays open and nothing is saved; the composition owns that keystroke.
    expect(screen.getByRole('textbox')).toBe(input);
    expect(input).toHaveFocus();
    expect(updateBoard).not.toHaveBeenCalled();

    // The Enter after the composition ends still commits.
    await user.keyboard('{Enter}');
    expect(updateBoard).toHaveBeenCalledWith('board-1', { title: 'Roadmap' });
  });

  it("does not overwrite a collaborator's rename when the editor is blurred untouched", async () => {
    const { board, captured, user } = renderHeader();

    await user.click(screen.getByRole('button', { name: 'QA board' }));
    // A collaborator renames the board while the editor is open, seeded with the old title.
    act(() =>
      captured.dispatch?.({
        type: 'SYNC_STATE',
        payload: {
          meta: { title: 'Renamed elsewhere', description: null },
          columns: [],
          members: board.members,
        },
      }),
    );
    await user.tab();

    expect(updateBoard).not.toHaveBeenCalled();
    expect(heading()).toHaveTextContent('Renamed elsewhere');
  });

  it('shows a viewer the title as plain text, not a rename button', () => {
    renderHeader('VIEWER');

    expect(heading()).toHaveTextContent('QA board');
    expect(screen.queryByRole('button', { name: 'QA board' })).not.toBeInTheDocument();
  });

  it('shows the connection status beside the board stats', () => {
    renderHeader('OWNER', 'QA board', 'reconnecting');

    const status = screen.getByRole('status');
    expect(status).toHaveTextContent('Reconnecting…');
    // It sits in the stats line, so a long title cannot be squeezed by it.
    expect(status.parentElement).toHaveTextContent('0 columns · 0 tasks');
    expect(heading()).not.toContainElement(status);
  });
});

describe('BoardHeader failed renames', () => {
  let consoleError: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** What `useRealtime` dispatches after a refetch that found `title` on the board. */
  function syncTitle({ board, captured }: ReturnType<typeof renderHeader>, title: string): void {
    act(() =>
      captured.dispatch?.({
        type: 'SYNC_STATE',
        payload: { meta: { title, description: null }, columns: [], members: board.members },
      }),
    );
  }

  it('reverts the title and toasts when the request rejects', async () => {
    const request = deferred<never>();
    updateBoard.mockReturnValue(request.promise);
    const { user } = renderHeader();

    await rename(user, 'Roadmap');
    expect(heading()).toHaveTextContent('Roadmap');
    await act(async () => request.reject(OFFLINE_ERROR));

    expect(heading()).toHaveTextContent('QA board');
    expect(toastError.mock.calls).toEqual([['Failed to update board']]);
    expect(toastSuccess).not.toHaveBeenCalled();
    expect(consoleError).toHaveBeenCalled();
  });

  it.each([
    ['rejects', (request: ReturnType<typeof deferred>) => request.reject(OFFLINE_ERROR)],
    [
      'returns an error',
      (request: ReturnType<typeof deferred>) =>
        request.resolve({ error: 'Failed to update board' }),
    ],
  ])("keeps a collaborator's newer title when the rename %s", async (_, settle) => {
    const request = deferred<unknown>();
    updateBoard.mockReturnValue(request.promise);
    const view = renderHeader();

    await rename(view.user, 'Roadmap');
    syncTitle(view, 'Renamed elsewhere');
    await act(async () => settle(request));

    expect(heading()).toHaveTextContent('Renamed elsewhere');
    expect(toastError.mock.calls).toEqual([['Failed to update board']]);
  });

  it('reverts to the saved title, not to an earlier rename that also failed', async () => {
    const first = deferred<never>();
    const second = deferred<never>();
    updateBoard.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const { user } = renderHeader();

    await rename(user, 'Roadmap');
    await rename(user, 'Launch plan', 'Roadmap');

    // The first failure must not pull the title out from under the second rename.
    await act(async () => first.reject(OFFLINE_ERROR));
    expect(heading()).toHaveTextContent('Launch plan');

    await act(async () => second.reject(OFFLINE_ERROR));
    expect(heading()).toHaveTextContent('QA board');
    expect(toastError).toHaveBeenCalledTimes(2);
  });

  it('reverts to an earlier rename that was saved', async () => {
    const { board, user } = renderHeader();
    updateBoard.mockResolvedValueOnce({ data: { ...board, title: 'Roadmap' } });
    await rename(user, 'Roadmap');
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith('Board updated'));

    updateBoard.mockRejectedValueOnce(OFFLINE_ERROR);
    await rename(user, 'Launch plan', 'Roadmap');

    await waitFor(() => expect(toastError).toHaveBeenCalledWith('Failed to update board'));
    expect(heading()).toHaveTextContent('Roadmap');
  });
});

describe('BoardHeader delete board', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function confirmDelete(user: ReturnType<typeof userEvent.setup>): Promise<void> {
    await user.click(screen.getByRole('button', { name: 'Board actions' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Delete board' }));
    await user.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Delete board' }),
    );
  }

  it('toasts and closes the dialog when the delete returns an error', async () => {
    deleteBoard.mockResolvedValue({ error: 'Forbidden' });
    const { user } = renderHeader();

    await confirmDelete(user);

    await waitFor(() => expect(toastError).toHaveBeenCalledWith('Forbidden'));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
  });

  it('toasts, closes the dialog and can retry when the request rejects', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    deleteBoard.mockRejectedValue(OFFLINE_ERROR);
    const { user } = renderHeader();

    await confirmDelete(user);

    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    expect(toastError.mock.calls).toEqual([['Failed to delete board']]);
    expect(consoleError).toHaveBeenCalled();

    await confirmDelete(user);
    await waitFor(() => expect(deleteBoard).toHaveBeenCalledTimes(2));
  });

  it('passes the redirect of a successful delete on to the router, with no error toast', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const unhandled = collectUnhandledRejections();
    const redirectError = redirectErrorTo('/boards');
    deleteBoard.mockRejectedValue(redirectError);
    const { user } = renderHeader();

    await confirmDelete(user);

    await waitFor(() => expect(unhandled).toEqual([redirectError]));
    expect(toastError).not.toHaveBeenCalled();
    expect(consoleError).not.toHaveBeenCalled();
  });
});

describe('BoardHeader keyboard focus', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns focus to the title button after Enter saves a rename', async () => {
    updateBoard.mockResolvedValue({ data: { ...makeBoard('OWNER', 'Roadmap'), title: 'Roadmap' } });
    const { user } = renderHeader();

    await rename(user, 'Roadmap');

    await waitFor(() => expect(updateBoard).toHaveBeenCalledTimes(1));
    // The Enter that committed must not also click the refocused button and reopen the editor.
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Roadmap' })).toHaveFocus();
  });

  it('returns focus to the title button after Escape cancels', async () => {
    const { user } = renderHeader();

    await user.click(screen.getByRole('button', { name: 'QA board' }));
    await user.type(screen.getByRole('textbox'), ' draft{Escape}');

    expect(updateBoard).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'QA board' })).toHaveFocus();
  });

  it('leaves focus on the clicked element when the editor is blurred by a click-away', async () => {
    const { user } = renderHeader();

    await user.click(screen.getByRole('button', { name: 'QA board' }));
    await user.click(screen.getByRole('button', { name: 'View members' }));

    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'View members' })).toHaveFocus();
  });
});

describe('BoardHeader at narrow widths', () => {
  const LONG_TITLE = 'A very long board title that would wrap one word per line'.slice(0, 50);

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('stacks the title above the actions below sm', () => {
    renderHeader();

    expect(screen.getByRole('banner')).toHaveClass('flex-col', 'sm:flex-row');
  });

  it('truncates a long title instead of wrapping', () => {
    renderHeader('OWNER', LONG_TITLE);

    const button = screen.getByRole('button', { name: LONG_TITLE });
    expect(LONG_TITLE).toHaveLength(50);
    expect(button).toHaveClass('truncate');
    expect(button).toHaveAttribute('title', LONG_TITLE);
    expect(heading()).toHaveClass('min-w-0');
  });

  it('truncates a long title for a viewer too', () => {
    renderHeader('VIEWER', LONG_TITLE);

    const text = screen.getByText(LONG_TITLE);
    expect(text).toHaveClass('truncate');
    expect(text).toHaveAttribute('title', LONG_TITLE);
    expect(heading()).toHaveClass('min-w-0');
  });

  it('lets the title editor fill the width below sm', async () => {
    const { user } = renderHeader();

    await user.click(screen.getByRole('button', { name: 'QA board' }));

    expect(screen.getByRole('textbox', { name: 'Board title' })).toHaveClass('w-full', 'sm:w-64');
  });

  it('uses icon-only Share and Activity buttons with aria-labels below sm', () => {
    renderHeader();

    for (const [name, label] of [
      ['Share board', 'Share'],
      ['Activity', 'Activity'],
    ] as const) {
      const button = screen.getByRole('button', { name });
      const visibleLabel = within(button).getByText(label);
      expect(visibleLabel).toHaveClass('hidden', 'sm:inline');
    }
    expect(screen.getByRole('button', { name: 'Board actions' })).toBeInTheDocument();
  });

  it('gives a viewer no Share or Board actions buttons', () => {
    renderHeader('VIEWER');

    expect(screen.queryByRole('button', { name: 'Share board' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Board actions' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Activity' })).toBeInTheDocument();
  });
});
