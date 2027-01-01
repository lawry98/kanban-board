import { redirect } from 'next/navigation';
import { formatDistanceToNow } from 'date-fns';
import type { Metadata } from 'next';

import { createClient } from '@/lib/supabase/server';
import { prisma } from '@/lib/prisma';
import { BoardsClient } from './boards-client';

export const metadata: Metadata = { title: 'Boards' };

export default async function BoardsPage() {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) redirect('/login');

  const memberships = await prisma.boardMember.findMany({
    where: { userId: user.id },
    include: {
      board: {
        include: {
          members: { include: { profile: true } },
          _count: { select: { columns: true, tasks: true } },
        },
      },
    },
  });

  // Task and column changes never touch the board row, so `updatedAt` alone would call a busy
  // board stale. The activity log records them; one grouped query covers every board.
  const newestLogs = await prisma.activityLog.groupBy({
    by: ['boardId'],
    where: { boardId: { in: memberships.map((m) => m.board.id) } },
    _max: { createdAt: true },
  });
  const newestLogAt = new Map(newestLogs.map((log) => [log.boardId, log._max.createdAt]));

  const boards = memberships
    .map(({ board, role }) => {
      const loggedAt = newestLogAt.get(board.id);
      const lastActiveAt = loggedAt && loggedAt > board.updatedAt ? loggedAt : board.updatedAt;
      return { board, role, lastActiveAt };
    })
    // Newest first; ties go by id so the order doesn't change between requests.
    .sort(
      (a, b) =>
        b.lastActiveAt.getTime() - a.lastActiveAt.getTime() || a.board.id.localeCompare(b.board.id),
    )
    .map(({ board, role, lastActiveAt }) => ({
      ...board,
      role,
      updatedAtRelative: formatDistanceToNow(lastActiveAt, { addSuffix: true }),
    }));

  return <BoardsClient boards={boards} />;
}
