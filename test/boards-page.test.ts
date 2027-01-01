import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ComponentProps, ReactElement } from 'react';
import type { Mock } from 'vitest';

vi.mock('@/lib/prisma', () => ({
  prisma: { boardMember: { findMany: vi.fn() }, activityLog: { groupBy: vi.fn() } },
}));
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn() }));
vi.mock('next/navigation', () => ({
  redirect: vi.fn((to: string) => {
    throw new Error(`NEXT_REDIRECT:${to}`);
  }),
}));
// Only the props the page computes matter here; boards-client.test.tsx renders the real one.
vi.mock('@/app/(dashboard)/boards/boards-client', () => ({ BoardsClient: () => null }));

import { prisma } from '@/lib/prisma';
import { createClient } from '@/lib/supabase/server';
import BoardsPage from '@/app/(dashboard)/boards/page';
import type { BoardsClient } from '@/app/(dashboard)/boards/boards-client';

const NOW = new Date('2026-03-10T12:00:00.000Z');
const USER_ID = '33333333-3333-4333-8333-333333333333';

const db = prisma as unknown as {
  boardMember: { findMany: Mock };
  activityLog: { groupBy: Mock };
};

function signInAs(user: { id: string } | null): void {
  (createClient as unknown as Mock).mockResolvedValue({
    auth: { getUser: vi.fn().mockResolvedValue({ data: { user }, error: null }) },
  });
}

function daysAgo(days: number): Date {
  return new Date(NOW.getTime() - days * 24 * 60 * 60 * 1000);
}

/** The user's memberships, as `[board id, board.updatedAt]`. */
function givenBoards(...boards: [id: string, updatedAt: Date][]): void {
  db.boardMember.findMany.mockResolvedValue(
    boards.map(([id, updatedAt]) => ({
      id: `member-${id}`,
      role: 'EDITOR',
      board: { id, title: id, updatedAt, members: [], _count: { columns: 0, tasks: 0 } },
    })),
  );
}

/** The newest log per board, as `[board id, createdAt]`; boards without logs get no group. */
function givenNewestActivity(...groups: [boardId: string, createdAt: Date][]): void {
  db.activityLog.groupBy.mockResolvedValue(
    groups.map(([boardId, createdAt]) => ({ boardId, _max: { createdAt } })),
  );
}

/** What the page lists, in order: `[board id, "Updated …" text]`. */
async function listedBoards(): Promise<[string, string][]> {
  const page = (await BoardsPage()) as ReactElement<ComponentProps<typeof BoardsClient>>;
  return page.props.boards.map((board) => [board.id, board.updatedAtRelative]);
}

beforeEach(() => {
  vi.resetAllMocks();
  // Only the clock: faking timers too would stall the awaits.
  vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
  signInAs({ id: USER_ID });
  givenNewestActivity();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('boards page recency', () => {
  it('dates a board by its newest activity when that is later than updatedAt', async () => {
    givenBoards(['a', daysAgo(30)]);
    givenNewestActivity(['a', daysAgo(2)]);

    expect(await listedBoards()).toEqual([['a', '2 days ago']]);
  });

  it('keeps updatedAt when it is later than the newest activity', async () => {
    givenBoards(['a', daysAgo(3)]);
    givenNewestActivity(['a', daysAgo(10)]);

    expect(await listedBoards()).toEqual([['a', '3 days ago']]);
  });

  it('sorts newest first on that date, falling back to updatedAt without activity', async () => {
    givenBoards(['edited', daysAgo(4)], ['quiet', daysAgo(6)], ['busy', daysAgo(20)]);
    givenNewestActivity(['edited', daysAgo(5)], ['busy', daysAgo(1)]);

    expect(await listedBoards()).toEqual([
      ['busy', '1 day ago'],
      ['edited', '4 days ago'],
      ['quiet', '6 days ago'],
    ]);
  });

  it('orders ties the same way whatever order the rows come back in', async () => {
    const ids = ['a', 'b', 'c'];
    givenBoards(['b', daysAgo(1)], ['c', daysAgo(1)], ['a', daysAgo(1)]);
    expect((await listedBoards()).map(([id]) => id)).toEqual(ids);

    givenBoards(['c', daysAgo(1)], ['a', daysAgo(1)], ['b', daysAgo(1)]);
    expect((await listedBoards()).map(([id]) => id)).toEqual(ids);
  });

  it('reads the activity of every listed board in one grouped query', async () => {
    givenBoards(['a', daysAgo(1)], ['b', daysAgo(2)], ['c', daysAgo(3)]);

    await listedBoards();

    expect(db.activityLog.groupBy.mock.calls).toEqual([
      [
        {
          by: ['boardId'],
          where: { boardId: { in: ['a', 'b', 'c'] } },
          _max: { createdAt: true },
        },
      ],
    ]);
  });

  it('lists nothing for a user with no boards', async () => {
    givenBoards();

    expect(await listedBoards()).toEqual([]);
  });

  it("lists only the signed-in user's memberships", async () => {
    givenBoards();

    await listedBoards();

    expect(db.boardMember.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { userId: USER_ID } }),
    );
  });

  it('sends a signed-out visitor to /login before querying', async () => {
    signInAs(null);

    await expect(BoardsPage()).rejects.toThrow('NEXT_REDIRECT:/login');
    expect(db.boardMember.findMany).not.toHaveBeenCalled();
  });
});
