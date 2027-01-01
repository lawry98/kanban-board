import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('@/app/actions/task-actions', () => ({ updateTask: vi.fn(), deleteTask: vi.fn() }));
vi.mock('@/contexts/board-context', () => ({ useBoardContext: vi.fn() }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { toast } from 'sonner';

import { TaskDetailDialog } from '@/components/board/task-detail-dialog';
import { updateTask } from '@/app/actions/task-actions';
import { useBoardContext } from '@/contexts/board-context';
import type { TaskWithAssignee } from '@/types';

import { TIME_ZONES, pinTimeZone } from './time-zone';

const TASK_ID = '11111111-1111-4111-8111-111111111111';
const COLUMN_ID = '22222222-2222-4222-8222-222222222222';
const BOARD_ID = '33333333-3333-4333-8333-333333333333';
const USER_ID = '44444444-4444-4444-8444-444444444444';

/** As Prisma returns it: the due date is UTC midnight of the picked day. */
const TASK: TaskWithAssignee = {
  id: TASK_ID,
  columnId: COLUMN_ID,
  boardId: BOARD_ID,
  title: 'Write launch post',
  description: 'Draft copy',
  position: 1000,
  priority: 'NONE',
  labels: ['launch'],
  dueDate: new Date('2026-10-02T00:00:00.000Z'),
  assigneeId: null,
  createdBy: USER_ID,
  createdAt: new Date('2026-09-01T15:00:00.000Z'),
  updatedAt: new Date('2026-09-01T15:00:00.000Z'),
  assignee: null,
  creator: { id: USER_ID, fullName: 'Ada Lovelace', avatarUrl: null },
};

function renderDialog(task: TaskWithAssignee = TASK) {
  const onClose = vi.fn();
  render(<TaskDetailDialog task={task} onClose={onClose} />);
  return { onClose };
}

describe.each(TIME_ZONES)('TaskDetailDialog due date in %s', (timeZone) => {
  pinTimeZone(timeZone);

  beforeEach(() => {
    vi.mocked(updateTask).mockReset().mockResolvedValue({ data: TASK });
    vi.mocked(useBoardContext).mockReturnValue({
      state: { columns: [{ id: COLUMN_ID, title: 'To do' }], members: [] },
      dispatch: vi.fn(),
      canEdit: true,
    } as unknown as ReturnType<typeof useBoardContext>);
  });

  it('shows the day that was picked', () => {
    renderDialog();
    expect(screen.getByDisplayValue('2026-10-02')).toBeInTheDocument();
  });

  it('a description-only save sends only the description', async () => {
    const user = userEvent.setup();
    const { onClose } = renderDialog();

    await user.clear(screen.getByDisplayValue('Draft copy'));
    await user.type(screen.getByPlaceholderText('Add a description…'), 'Final copy');
    await user.click(screen.getByRole('button', { name: 'Save changes' }));

    expect(updateTask).toHaveBeenCalledOnce();
    expect(updateTask).toHaveBeenCalledWith(TASK_ID, { description: 'Final copy' });
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });

  it('sends the newly picked day when the due date changes', async () => {
    const user = userEvent.setup();
    renderDialog();

    fireEvent.change(screen.getByDisplayValue('2026-10-02'), { target: { value: '2026-10-15' } });
    await user.click(screen.getByRole('button', { name: 'Save changes' }));

    expect(updateTask).toHaveBeenCalledWith(TASK_ID, { dueDate: '2026-10-15' });
  });

  it('sends null when the due date is cleared', async () => {
    const user = userEvent.setup();
    renderDialog();

    fireEvent.change(screen.getByDisplayValue('2026-10-02'), { target: { value: '' } });
    await user.click(screen.getByRole('button', { name: 'Save changes' }));

    expect(updateTask).toHaveBeenCalledWith(TASK_ID, { dueDate: null });
  });

  it('closes without a request when nothing changed', async () => {
    const user = userEvent.setup();
    const { onClose } = renderDialog();

    await user.click(screen.getByRole('button', { name: 'Save changes' }));

    expect(updateTask).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalled();
  });

  it('treats an absent description and due date as unchanged', async () => {
    const user = userEvent.setup();
    const { onClose } = renderDialog({ ...TASK, description: null, dueDate: null });

    await user.click(screen.getByRole('button', { name: 'Save changes' }));

    expect(updateTask).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalled();
  });
});

describe('TaskDetailDialog label text not yet added', () => {
  beforeEach(() => {
    vi.mocked(toast.error).mockReset();
    vi.mocked(updateTask).mockReset().mockResolvedValue({ data: TASK });
    vi.mocked(useBoardContext).mockReturnValue({
      state: { columns: [{ id: COLUMN_ID, title: 'To do' }], members: [] },
      dispatch: vi.fn(),
      canEdit: true,
    } as unknown as ReturnType<typeof useBoardContext>);
  });

  const labelBox = () => screen.getByRole('textbox', { name: 'Labels' });
  const save = () => screen.getByRole('button', { name: 'Save changes' });

  it('is saved, trimmed, after the existing labels', async () => {
    const user = userEvent.setup();
    const { onClose } = renderDialog();

    await user.type(labelBox(), '  blog ');
    await user.click(save());

    expect(updateTask).toHaveBeenCalledExactlyOnceWith(TASK_ID, { labels: ['launch', 'blog'] });
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });

  it('is saved along with labels that were added', async () => {
    const user = userEvent.setup();
    renderDialog();

    await user.type(labelBox(), 'copy{Enter}');
    await user.type(labelBox(), 'blog');
    await user.click(save());

    expect(updateTask).toHaveBeenCalledExactlyOnceWith(TASK_ID, {
      labels: ['launch', 'copy', 'blog'],
    });
  });

  it.each(['launch', ' launch ', '   '])('adds nothing when it is %j', async (text) => {
    const user = userEvent.setup();
    const { onClose } = renderDialog();

    await user.type(labelBox(), text);
    await user.click(save());

    expect(updateTask).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalled();
  });

  it('stays in the box after a failed save, and a retry sends it once', async () => {
    const user = userEvent.setup();
    const { onClose } = renderDialog();
    vi.mocked(updateTask).mockResolvedValueOnce({ error: 'A task can have at most 20 labels' });

    await user.type(labelBox(), 'blog');
    await user.click(save());

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('A task can have at most 20 labels'),
    );
    expect(onClose).not.toHaveBeenCalled();
    expect(labelBox()).toHaveValue('blog');
    expect(screen.queryByRole('button', { name: 'Remove label blog' })).not.toBeInTheDocument();

    await user.click(save());

    expect(updateTask).toHaveBeenLastCalledWith(TASK_ID, { labels: ['launch', 'blog'] });
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
  });

  it('is a label, and the box is empty, when the saved task is reopened', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    const { rerender } = render(<TaskDetailDialog task={TASK} onClose={onClose} />);

    await user.type(labelBox(), 'blog');
    await user.click(save());
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    const { labels } = vi.mocked(updateTask).mock.calls[0][1] as { labels: string[] };
    rerender(<TaskDetailDialog task={null} onClose={onClose} />);
    rerender(<TaskDetailDialog task={{ ...TASK, labels }} onClose={onClose} />);

    expect(screen.getByRole('button', { name: 'Remove label blog' })).toBeInTheDocument();
    expect(labelBox()).toHaveValue('');
  });
});

describe('TaskDetailDialog assignee who left the board', () => {
  const GRACE = { id: '55555555-5555-4555-8555-555555555555', fullName: 'Grace Hopper' };
  const FORMER = 'Grace Hopper (no longer a member)';
  const ASSIGNED: TaskWithAssignee = {
    ...TASK,
    assigneeId: GRACE.id,
    assignee: { ...GRACE, avatarUrl: null },
  };
  const member = (id: string, fullName: string) => ({
    userId: id,
    profile: { fullName, email: `${id}@example.com`, avatarUrl: null },
  });
  const ADA = member(USER_ID, 'Ada Lovelace');

  function mockBoard({ members = [ADA], canEdit = true } = {}) {
    vi.mocked(useBoardContext).mockReturnValue({
      state: {
        columns: [
          { id: COLUMN_ID, title: 'To do' },
          { id: 'column-2', title: 'Done' },
        ],
        members,
      },
      dispatch: vi.fn(),
      canEdit,
    } as unknown as ReturnType<typeof useBoardContext>);
  }

  beforeAll(() => {
    // Radix Select calls these; jsdom implements none of them.
    globalThis.ResizeObserver ??= class {
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
    Element.prototype.hasPointerCapture ??= () => false;
    Element.prototype.scrollIntoView ??= () => {};
  });

  beforeEach(() => {
    vi.mocked(updateTask).mockReset().mockResolvedValue({ data: TASK });
    mockBoard();
  });

  const field = () => screen.getByRole('combobox', { name: 'Assignee' });
  const save = () => screen.getByRole('button', { name: 'Save changes' });

  async function pick(user: ReturnType<typeof userEvent.setup>, name: string) {
    await user.click(field());
    await user.click(await screen.findByRole('option', { name }));
  }

  it.each([
    ['editors', true],
    ['viewers', false],
  ])('is named and marked for %s', (_role, canEdit) => {
    mockBoard({ canEdit });
    renderDialog(ASSIGNED);

    expect(field()).toHaveTextContent(FORMER);
  });

  it.each([
    ['a profile without a name', { ...GRACE, fullName: null, avatarUrl: null }],
    ['a blank name', { ...GRACE, fullName: ' ', avatarUrl: null }],
    ['no profile', null],
  ])('is still marked with %s', (_case, assignee) => {
    renderDialog({ ...ASSIGNED, assignee });

    expect(field()).toHaveTextContent('Unknown user (no longer a member)');
  });

  it('does not mark an assignee who is a member', async () => {
    mockBoard({ members: [ADA, member(GRACE.id, GRACE.fullName)] });
    const user = userEvent.setup();
    renderDialog(ASSIGNED);

    expect(field()).toHaveTextContent('Grace Hopper');
    expect(field()).not.toHaveTextContent('no longer a member');
    await user.click(field());
    expect(await screen.findAllByRole('option', { name: /Grace Hopper/ })).toHaveLength(1);
  });

  it('is left alone when another field is saved', async () => {
    const user = userEvent.setup();
    renderDialog(ASSIGNED);

    await user.type(screen.getByRole('textbox', { name: 'Title' }), '!');
    await user.click(save());

    // updateTask rejects a non-member's id, so sending it would fail the whole save.
    expect(updateTask).toHaveBeenCalledExactlyOnceWith(TASK_ID, { title: 'Write launch post!' });
  });

  it('can be reassigned to a member', async () => {
    const user = userEvent.setup();
    renderDialog(ASSIGNED);

    await pick(user, 'Ada Lovelace');
    expect(field()).toHaveTextContent('Ada Lovelace');
    await user.click(save());

    expect(updateTask).toHaveBeenCalledExactlyOnceWith(TASK_ID, { assigneeId: USER_ID });
  });

  it('can be cleared', async () => {
    const user = userEvent.setup();
    renderDialog(ASSIGNED);

    await pick(user, 'Unassigned');
    expect(field()).toHaveTextContent('Unassigned');
    await user.click(save());

    expect(updateTask).toHaveBeenCalledExactlyOnceWith(TASK_ID, { assigneeId: null });
  });

  it('can be put back before saving', async () => {
    const user = userEvent.setup();
    const { onClose } = renderDialog(ASSIGNED);

    await pick(user, 'Ada Lovelace');
    await pick(user, FORMER);
    expect(field()).toHaveTextContent(FORMER);
    await user.click(save());

    expect(updateTask).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalled();
  });

  it('is named when they leave after being picked but before Save', async () => {
    const grace = member(GRACE.id, GRACE.fullName);
    mockBoard({ members: [ADA, grace] });
    const user = userEvent.setup();
    const { rerender } = render(<TaskDetailDialog task={TASK} onClose={vi.fn()} />);

    await pick(user, 'Grace Hopper');
    mockBoard({ members: [ADA] });
    rerender(<TaskDetailDialog task={TASK} onClose={vi.fn()} />);

    expect(field()).toHaveTextContent(FORMER);
  });

  it.each([
    ['cleared', { assigneeId: null, assignee: null }],
    ['reassigned', { assigneeId: USER_ID, assignee: TASK.creator }],
  ])('is not written back when the task is %s while the dialog is open', async (_case, change) => {
    const user = userEvent.setup();
    const { rerender } = render(<TaskDetailDialog task={ASSIGNED} onClose={vi.fn()} />);

    rerender(<TaskDetailDialog task={{ ...ASSIGNED, ...change }} onClose={vi.fn()} />);
    await user.type(screen.getByRole('textbox', { name: 'Title' }), '!');
    await user.click(save());

    expect(updateTask).toHaveBeenCalledExactlyOnceWith(TASK_ID, { title: 'Write launch post!' });
  });
});

describe('TaskDetailDialog when the task changes while it is open', () => {
  it('saves only what the user edited, not its older copy of the other fields', async () => {
    vi.mocked(updateTask).mockReset().mockResolvedValue({ data: TASK });
    vi.mocked(useBoardContext).mockReturnValue({
      state: { columns: [{ id: COLUMN_ID, title: 'To do' }], members: [] },
      dispatch: vi.fn(),
      canEdit: true,
    } as unknown as ReturnType<typeof useBoardContext>);
    const user = userEvent.setup();
    const { rerender } = render(<TaskDetailDialog task={TASK} onClose={vi.fn()} />);

    const remote: TaskWithAssignee = {
      ...TASK,
      description: 'Their copy',
      priority: 'HIGH',
      labels: ['launch', 'theirs'],
      dueDate: new Date('2026-11-05T00:00:00.000Z'),
      columnId: 'column-2',
    };
    rerender(<TaskDetailDialog task={remote} onClose={vi.fn()} />);
    await user.type(screen.getByRole('textbox', { name: 'Title' }), '!');
    await user.click(screen.getByRole('button', { name: 'Save changes' }));

    expect(updateTask).toHaveBeenCalledExactlyOnceWith(TASK_ID, { title: 'Write launch post!' });
  });
});
