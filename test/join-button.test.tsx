import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { OFFLINE_ERROR } from './server-action-rejection';

const { acceptInvitation, push, refresh, toastError } = vi.hoisted(() => ({
  acceptInvitation: vi.fn(),
  push: vi.fn(),
  refresh: vi.fn(),
  toastError: vi.fn(),
}));

vi.mock('sonner', () => ({ toast: { error: toastError } }));
// Required, not optional: without this the test imports the real `'use server'`
// module and, through it, the real Prisma client.
vi.mock('@/app/actions/invitation-actions', () => ({ acceptInvitation }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push, refresh }) }));

import { JoinButton } from '@/app/join/[token]/join-button';

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('JoinButton', () => {
  it('opens the board and stays disabled once the invite is accepted', async () => {
    acceptInvitation.mockResolvedValue({ data: { boardId: 'board-1' } });
    const user = userEvent.setup();
    render(<JoinButton token="tok_abc" />);

    await user.click(screen.getByRole('button', { name: 'Join board' }));

    await waitFor(() => expect(push).toHaveBeenCalledWith('/board/board-1'));
    expect(acceptInvitation).toHaveBeenCalledWith('tok_abc');
    expect(screen.getByRole('button', { name: 'Joining…' })).toBeDisabled();
    expect(toastError).not.toHaveBeenCalled();
  });

  it('shows the error and can retry when the invite is refused', async () => {
    acceptInvitation.mockResolvedValue({ error: 'This invite link is no longer valid' });
    const user = userEvent.setup();
    render(<JoinButton token="tok_abc" />);

    await user.click(screen.getByRole('button', { name: 'Join board' }));

    await waitFor(() =>
      expect(toastError).toHaveBeenCalledWith('This invite link is no longer valid'),
    );
    expect(screen.getByRole('button', { name: 'Join board' })).toBeEnabled();
    expect(push).not.toHaveBeenCalled();
  });

  it('toasts and can retry when the request rejects', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    acceptInvitation.mockRejectedValueOnce(OFFLINE_ERROR);
    const user = userEvent.setup();
    render(<JoinButton token="tok_abc" />);

    await user.click(screen.getByRole('button', { name: 'Join board' }));

    await waitFor(() => expect(toastError).toHaveBeenCalledWith('Failed to join board'));
    expect(toastError).toHaveBeenCalledTimes(1);
    expect(consoleError).toHaveBeenCalled();
    expect(push).not.toHaveBeenCalled();

    acceptInvitation.mockResolvedValue({ data: { boardId: 'board-1' } });
    await user.click(screen.getByRole('button', { name: 'Join board' }));
    await waitFor(() => expect(push).toHaveBeenCalledWith('/board/board-1'));
  });
});
