import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { OFFLINE_ERROR } from './server-action-rejection';

import type { BoardMemberWithProfile, BoardWithDetails } from '@/types';
import type { Invitation, Role } from '@prisma/client';

// Hoisted so the vi.mock factories (themselves hoisted to the top of the file) can
// close over these spies without a "used before initialization" error.
const {
  addBoardMember,
  createInvitation,
  getInvitations,
  revokeInvitation,
  toastError,
  toastSuccess,
} = vi.hoisted(() => ({
  addBoardMember: vi.fn(),
  createInvitation: vi.fn(),
  getInvitations: vi.fn(),
  revokeInvitation: vi.fn(),
  toastError: vi.fn(),
  toastSuccess: vi.fn(),
}));

vi.mock('sonner', () => ({ toast: { error: toastError, success: toastSuccess } }));
// Required, not optional: without these the test imports the real `'use server'`
// modules and, through them, the real Prisma client.
vi.mock('@/app/actions/board-actions', () => ({ addBoardMember }));
vi.mock('@/app/actions/invitation-actions', () => ({
  getInvitations,
  createInvitation,
  revokeInvitation,
}));

import { ShareBoardDialog } from '@/components/board/share-board-dialog';
import { BoardProvider, useBoardContext } from '@/contexts/board-context';

const EPOCH = new Date('2026-01-01T00:00:00.000Z');

function makeMember(id: string, userId: string, fullName: string, role: Role) {
  return {
    id,
    boardId: 'board-1',
    userId,
    role,
    joinedAt: EPOCH,
    profile: {
      id: userId,
      email: `${userId}@example.com`,
      fullName,
      avatarUrl: null,
      createdAt: EPOCH,
      updatedAt: EPOCH,
    },
  } satisfies BoardMemberWithProfile;
}

/** Only the fields `BoardProvider` and `ShareBoardDialog` read; the rest is cast. */
const board = {
  id: 'board-1',
  title: 'QA board',
  columns: [],
  members: [makeMember('member-1', 'user-1', 'Olive Owner', 'OWNER')],
} as unknown as BoardWithDetails;

/** Renders member names from board state — what `MembersDialog` maps over. */
function MemberNames() {
  const { state } = useBoardContext();
  return (
    <ul aria-label="Members">
      {state.members.map((member) => (
        <li key={member.id}>{member.profile.fullName}</li>
      ))}
    </ul>
  );
}

async function addByEmail(email: string): Promise<void> {
  const user = userEvent.setup();
  render(
    <BoardProvider board={board} currentUserId="user-1" userRole="OWNER">
      <MemberNames />
      <ShareBoardDialog boardId="board-1" open onOpenChange={vi.fn()} />
    </BoardProvider>,
  );

  await user.click(screen.getByRole('tab', { name: 'Add by email' }));
  await user.type(screen.getByLabelText('Email'), email);
  await user.click(screen.getByRole('button', { name: 'Add member' }));
}

function memberNames(): string[] {
  // `hidden: true` because the open modal dialog marks its siblings — this probe
  // included — `aria-hidden`.
  return within(screen.getByRole('list', { name: 'Members', hidden: true }))
    .queryAllByRole('listitem', { hidden: true })
    .map((item) => item.textContent ?? '');
}

describe('ShareBoardDialog — add by email', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getInvitations.mockResolvedValue({ data: [] });
  });

  it('shows the added member without waiting for a realtime resync', async () => {
    addBoardMember.mockResolvedValue({
      data: makeMember('member-2', 'user-2', 'Ada Lovelace', 'EDITOR'),
    });

    await addByEmail('ada@example.com');

    await waitFor(() => expect(memberNames()).toEqual(['Olive Owner', 'Ada Lovelace']));
    expect(addBoardMember).toHaveBeenCalledWith('board-1', {
      email: 'ada@example.com',
      role: 'EDITOR',
    });
    expect(toastSuccess).toHaveBeenCalledWith('ada@example.com added to the board');
    expect(screen.getByLabelText('Email')).toHaveValue('');
  });

  it('adds nothing and keeps the email when the add fails', async () => {
    addBoardMember.mockResolvedValue({ error: 'No account found for that email address' });

    await addByEmail('nobody@example.com');

    await waitFor(() =>
      expect(toastError).toHaveBeenCalledWith('No account found for that email address'),
    );
    expect(memberNames()).toEqual(['Olive Owner']);
    expect(screen.getByLabelText('Email')).toHaveValue('nobody@example.com');
  });
});

describe('ShareBoardDialog — invite link expiry', () => {
  const NOW = new Date('2026-10-06T12:00:00.000Z');

  beforeEach(() => {
    vi.clearAllMocks();
    // Only Date is faked: timers and promises keep running, so waitFor still works.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('states the link lifetime and shows when each link expires', async () => {
    getInvitations.mockResolvedValue({
      data: [
        {
          id: 'inv-1',
          boardId: 'board-1',
          role: 'EDITOR',
          token: 'tok_abc',
          email: null,
          invitedBy: 'user-1',
          expiresAt: new Date(NOW.getTime() + 7 * 24 * 60 * 60 * 1000),
          revokedAt: null,
          createdAt: NOW,
        },
      ],
    });

    render(
      <BoardProvider board={board} currentUserId="user-1" userRole="OWNER">
        <ShareBoardDialog boardId="board-1" open onOpenChange={vi.fn()} />
      </BoardProvider>,
    );

    expect(await screen.findByText('Expires in 7 days')).toBeInTheDocument();
    expect(screen.getByText('Links expire after 7 days.')).toBeInTheDocument();
  });
});

describe('ShareBoardDialog when the request rejects', () => {
  const INVITATION: Invitation = {
    id: 'inv-1',
    boardId: 'board-1',
    role: 'EDITOR',
    token: 'tok_abc',
    email: null,
    invitedBy: 'user-1',
    expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
    revokedAt: null,
    createdAt: EPOCH,
  };
  const LOAD_FAILED = /couldn.t load invite links/i;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    getInvitations.mockResolvedValue({ data: [INVITATION] });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function dialog(open: boolean) {
    return (
      <BoardProvider board={board} currentUserId="user-1" userRole="OWNER">
        <MemberNames />
        <ShareBoardDialog boardId="board-1" open={open} onOpenChange={vi.fn()} />
      </BoardProvider>
    );
  }

  it.each([
    ['rejects', () => Promise.reject(OFFLINE_ERROR)],
    ['returns an error', () => Promise.resolve({ error: 'Failed to load invite links' })],
  ])('toasts and does not claim there are no links when the load %s', async (_, respond) => {
    getInvitations.mockImplementation(respond);
    render(dialog(true));

    await waitFor(() => expect(toastError.mock.calls).toEqual([['Failed to load invite links']]));
    expect(await screen.findByText(LOAD_FAILED)).toBeInTheDocument();
    expect(screen.queryByText('Loading…')).not.toBeInTheDocument();
    expect(screen.queryByText('No active invite links.')).not.toBeInTheDocument();
  });

  it('does not repeat an earlier "no links" answer when the reload fails', async () => {
    getInvitations.mockResolvedValueOnce({ data: [] }).mockRejectedValueOnce(OFFLINE_ERROR);
    const { rerender } = render(dialog(true));
    await screen.findByText('No active invite links.');

    rerender(dialog(false));
    rerender(dialog(true));

    expect(await screen.findByText(LOAD_FAILED)).toBeInTheDocument();
    expect(screen.queryByText('No active invite links.')).not.toBeInTheDocument();
  });

  it('loads again on reopen after a failed load', async () => {
    getInvitations.mockRejectedValueOnce(OFFLINE_ERROR);
    const { rerender } = render(dialog(true));
    await screen.findByText(LOAD_FAILED);

    rerender(dialog(false));
    rerender(dialog(true));

    expect(await screen.findByDisplayValue(/tok_abc$/)).toBeInTheDocument();
    expect(screen.queryByText(LOAD_FAILED)).not.toBeInTheDocument();
  });

  it('ignores a load that fails after a newer one succeeded', async () => {
    let rejectStale!: (reason: unknown) => void;
    getInvitations.mockReturnValueOnce(
      new Promise((_, reject) => {
        rejectStale = reject;
      }),
    );
    const { rerender } = render(dialog(true));
    rerender(dialog(false));
    rerender(dialog(true));
    await screen.findByDisplayValue(/tok_abc$/);

    await act(async () => rejectStale(OFFLINE_ERROR));

    expect(screen.getByDisplayValue(/tok_abc$/)).toBeInTheDocument();
    expect(toastError).not.toHaveBeenCalled();
  });

  it('toasts and re-enables Create link when the create rejects', async () => {
    createInvitation.mockRejectedValue(OFFLINE_ERROR);
    const user = userEvent.setup();
    render(dialog(true));
    await screen.findByDisplayValue(/tok_abc$/);

    await user.click(screen.getByRole('button', { name: 'Create link' }));

    await waitFor(() => expect(toastError.mock.calls).toEqual([['Failed to create invite link']]));
    expect(screen.getByRole('button', { name: 'Create link' })).toBeEnabled();
    expect(screen.getAllByRole('button', { name: 'Revoke invite link' })).toHaveLength(1);
    expect(console.error).toHaveBeenCalled();
  });

  it('toasts, keeps the link and re-enables Revoke when the revoke rejects', async () => {
    revokeInvitation.mockRejectedValue(OFFLINE_ERROR);
    const user = userEvent.setup();
    render(dialog(true));

    await user.click(await screen.findByRole('button', { name: 'Revoke invite link' }));

    await waitFor(() => expect(toastError.mock.calls).toEqual([['Failed to revoke invite link']]));
    expect(screen.getByDisplayValue(/tok_abc$/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Revoke invite link' })).toBeEnabled();
    expect(console.error).toHaveBeenCalled();
  });

  it('toasts, keeps the email and re-enables Add member when the add rejects', async () => {
    addBoardMember.mockRejectedValue(OFFLINE_ERROR);

    await addByEmail('ada@example.com');

    await waitFor(() => expect(toastError.mock.calls).toEqual([['Failed to add member']]));
    expect(screen.getByRole('button', { name: 'Add member' })).toBeEnabled();
    expect(screen.getByLabelText('Email')).toHaveValue('ada@example.com');
    expect(memberNames()).toEqual(['Olive Owner']);
    expect(console.error).toHaveBeenCalled();
  });
});
