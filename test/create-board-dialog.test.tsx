import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';

import { OFFLINE_ERROR } from './server-action-rejection';

const { createBoard, push, toastError, toastSuccess } = vi.hoisted(() => ({
  createBoard: vi.fn(),
  push: vi.fn(),
  toastError: vi.fn(),
  toastSuccess: vi.fn(),
}));

vi.mock('sonner', () => ({ toast: { error: toastError, success: toastSuccess } }));
// Required, not optional: without this the test imports the real `'use server'`
// module and, through it, the real Prisma client.
vi.mock('@/app/actions/board-actions', () => ({ createBoard }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push }) }));
vi.mock('@/components/ui/blur-fade', () => ({
  BlurFade: ({ children }: { children: ReactNode }) => <>{children}</>,
}));
// NumberTicker animates from 0 via motion + IntersectionObserver (absent in jsdom).
vi.mock('@/components/ui/number-ticker', () => ({
  NumberTicker: ({ value }: { value: number }) => <span>{value}</span>,
}));

import { BoardsClient } from '@/app/(dashboard)/boards/boards-client';
import { CreateBoardDialog } from '@/components/board/create-board-dialog';
import { MAX_BOARD_DESCRIPTION_LENGTH, MAX_BOARD_TITLE_LENGTH } from '@/lib/constants';

const EPOCH = new Date('2026-01-01T00:00:00.000Z');

// Only the fields BoardsClient reads; the rest is cast.
const BOARD = {
  id: 'board-1',
  title: 'Launch plan',
  description: null,
  role: 'OWNER',
  updatedAtRelative: '2 days ago',
  createdAt: EPOCH,
  updatedAt: EPOCH,
  members: [],
  _count: { columns: 3, tasks: 12 },
} as unknown as Parameters<typeof BoardsClient>[0]['boards'][number];

/** Opens the dialog the way a keyboard user does: focus the button, press Enter. */
async function openFrom(user: ReturnType<typeof userEvent.setup>, opener: HTMLElement) {
  opener.focus();
  await user.keyboard('{Enter}');
  return screen.findByRole('dialog', { name: 'Create board' });
}

beforeEach(() => {
  vi.clearAllMocks();
});

// Radix hands focus back on a `setTimeout(0)` after the dialog unmounts, hence `waitFor`.
describe('CreateBoardDialog returns focus', () => {
  it('to the header New board button on Escape', async () => {
    const user = userEvent.setup();
    render(<BoardsClient boards={[BOARD]} />);
    const [headerButton] = screen.getAllByRole('button', { name: 'New board' });

    await openFrom(user, headerButton);
    await user.keyboard('{Escape}');

    await waitFor(() => expect(headerButton).toHaveFocus());
  });

  it('to the New board card on Cancel', async () => {
    const user = userEvent.setup();
    render(<BoardsClient boards={[BOARD]} />);
    const [, card] = screen.getAllByRole('button', { name: 'New board' });

    await openFrom(user, card);
    await user.click(screen.getByRole('button', { name: 'Cancel' }));

    await waitFor(() => expect(card).toHaveFocus());
  });

  it('to Create your first board on Escape', async () => {
    const user = userEvent.setup();
    render(<BoardsClient boards={[]} />);
    const opener = screen.getByRole('button', { name: 'Create your first board' });

    await openFrom(user, opener);
    await user.keyboard('{Escape}');

    await waitFor(() => expect(opener).toHaveFocus());
  });
});

describe('CreateBoardDialog fields', () => {
  it('caps each text field at its schema limit', () => {
    render(<CreateBoardDialog open onOpenChange={vi.fn()} returnFocusId="new-board" />);

    expect(screen.getByRole('textbox', { name: /^Title/ })).toHaveAttribute(
      'maxlength',
      String(MAX_BOARD_TITLE_LENGTH),
    );
    expect(screen.getByRole('textbox', { name: 'Description' })).toHaveAttribute(
      'maxlength',
      String(MAX_BOARD_DESCRIPTION_LENGTH),
    );
  });
});

describe('CreateBoardDialog submit', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function submit(title: string) {
    const onOpenChange = vi.fn();
    const user = userEvent.setup();
    render(<CreateBoardDialog open onOpenChange={onOpenChange} returnFocusId="new-board" />);
    await user.type(screen.getByRole('textbox', { name: /^Title/ }), title);
    await user.click(screen.getByRole('button', { name: 'Create board' }));
    return { onOpenChange, user };
  }

  it('closes and opens the new board', async () => {
    createBoard.mockResolvedValue({ data: { id: 'board-9' } });

    const { onOpenChange } = await submit('Roadmap');

    await waitFor(() => expect(push).toHaveBeenCalledWith('/board/board-9'));
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(toastSuccess).toHaveBeenCalledWith('Board created!');
    expect(toastError).not.toHaveBeenCalled();
  });

  it('shows the error and keeps the form when the create is refused', async () => {
    createBoard.mockResolvedValue({ error: 'Failed to create board' });

    const { onOpenChange } = await submit('Roadmap');

    await waitFor(() => expect(toastError).toHaveBeenCalledWith('Failed to create board'));
    expect(screen.getByRole('button', { name: 'Create board' })).toBeEnabled();
    expect(onOpenChange).not.toHaveBeenCalled();
  });

  it('toasts, keeps the form and can retry when the request rejects', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    createBoard.mockRejectedValueOnce(OFFLINE_ERROR);

    const { onOpenChange, user } = await submit('Roadmap');

    await waitFor(() => expect(toastError).toHaveBeenCalledWith('Failed to create board'));
    expect(toastError).toHaveBeenCalledTimes(1);
    expect(consoleError).toHaveBeenCalled();
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(push).not.toHaveBeenCalled();
    expect(screen.getByRole('textbox', { name: /^Title/ })).toHaveValue('Roadmap');

    createBoard.mockResolvedValue({ data: { id: 'board-9' } });
    await user.click(screen.getByRole('button', { name: 'Create board' }));
    await waitFor(() => expect(push).toHaveBeenCalledWith('/board/board-9'));
  });
});
