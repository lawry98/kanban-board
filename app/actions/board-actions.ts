'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';

import { prisma } from '@/lib/prisma';
import {
  EDITOR_ROLES,
  OWNER_ROLES,
  PublicError,
  logActivity,
  requireAuth,
  requireBoardAccess,
  requireBoardMember,
  toActionError,
} from '@/lib/auth/require-access';
import { enforceRateLimit } from '@/lib/rate-limit';
import { DEFAULT_COLUMNS } from '@/lib/constants';
import {
  addBoardMemberSchema,
  changeMemberRoleSchema,
  createBoardSchema,
  updateBoardSchema,
  uuidSchema,
} from '@/lib/validations/board';
import { MEMBER_PROFILE_INCLUDE, PUBLIC_PROFILE_SELECT } from '@/types/board';
import type { ActionResult } from '@/lib/auth/require-access';
import type { BoardMemberWithProfile, BoardWithDetails } from '@/types';
import type { Board, BoardMember, Prisma } from '@prisma/client';

/** Gap between adjacent positions; see the fractional-ordering note in task-actions.ts. */
const POSITION_STEP = 1000;

export async function createBoard(input: unknown): Promise<ActionResult<Board>> {
  try {
    const user = await requireAuth();
    await enforceRateLimit(user.id, 'mutation');
    const data = createBoardSchema.parse(input);

    const board = await prisma.board.create({
      data: {
        title: data.title,
        description: data.description,
        createdBy: user.id,
        members: { create: { userId: user.id, role: 'OWNER' } },
        columns: {
          create: DEFAULT_COLUMNS.map((col, index) => ({
            title: col.title,
            color: col.color,
            position: (index + 1) * POSITION_STEP,
          })),
        },
      },
    });

    await logActivity({
      boardId: board.id,
      userId: user.id,
      action: 'BOARD_CREATED',
      entityType: 'board',
      entityId: board.id,
      metadata: { title: board.title },
    });

    revalidatePath('/boards');
    return { data: board };
  } catch (error) {
    return toActionError('createBoard', error, 'Failed to create board');
  }
}

export async function updateBoard(boardId: string, input: unknown): Promise<ActionResult<Board>> {
  try {
    const id = uuidSchema.parse(boardId);
    const { user } = await requireBoardAccess(id, EDITOR_ROLES);
    await enforceRateLimit(user.id, 'mutation');
    const data = updateBoardSchema.parse(input);

    const board = await prisma.board.update({
      where: { id },
      data: {
        ...(data.title !== undefined && { title: data.title }),
        ...(data.description !== undefined && { description: data.description }),
      },
    });

    await logActivity({
      boardId: id,
      userId: user.id,
      action: 'BOARD_UPDATED',
      entityType: 'board',
      entityId: id,
      metadata: { fields: Object.keys(data), title: board.title },
    });

    revalidatePath(`/board/${id}`);
    revalidatePath('/boards');
    return { data: board };
  } catch (error) {
    return toActionError('updateBoard', error, 'Failed to update board');
  }
}

export async function deleteBoard(boardId: string): Promise<ActionResult<{ id: string }>> {
  let deleted: string;

  try {
    const id = uuidSchema.parse(boardId);
    const { user } = await requireBoardAccess(id, OWNER_ROLES);
    await enforceRateLimit(user.id, 'mutation');

    // Logged before the delete: `activity_logs.board_id` cascades, so the row itself goes
    // away with the board — the write exists so realtime/replication consumers observe it.
    await logActivity({
      boardId: id,
      userId: user.id,
      action: 'BOARD_DELETED',
      entityType: 'board',
      entityId: id,
      metadata: {},
    });

    await prisma.board.delete({ where: { id } });
    deleted = id;
  } catch (error) {
    return toActionError('deleteBoard', error, 'Failed to delete board');
  }

  // Outside the try: `redirect()` signals by throwing, and swallowing that in the catch
  // is what made this action return `{ error }` on failure but `undefined` on success.
  revalidatePath('/boards');
  redirect('/boards');

  return { data: { id: deleted } };
}

export async function addBoardMember(
  boardId: string,
  input: unknown,
): Promise<ActionResult<BoardMemberWithProfile>> {
  try {
    const id = uuidSchema.parse(boardId);
    const { user } = await requireBoardAccess(id, OWNER_ROLES);
    await enforceRateLimit(user.id, 'memberAdd');
    const { email, role } = addBoardMemberSchema.parse(input);

    const targetProfile = await prisma.profile.findUnique({
      where: { email },
      select: { id: true },
    });
    if (!targetProfile) throw new PublicError('No account found for that email address');

    const existing = await prisma.boardMember.findFirst({
      where: { boardId: id, userId: targetProfile.id },
      select: { id: true },
    });
    if (existing) throw new PublicError('User is already a member');

    const member = await prisma.boardMember.create({
      data: { boardId: id, userId: targetProfile.id, role },
      include: MEMBER_PROFILE_INCLUDE,
    });

    await logActivity({
      boardId: id,
      userId: user.id,
      action: 'MEMBER_ADDED',
      entityType: 'member',
      entityId: member.id,
      metadata: { email, role },
    });

    revalidatePath(`/board/${id}`);
    return { data: member };
  } catch (error) {
    return toActionError('addBoardMember', error, 'Failed to add member');
  }
}

/**
 * Deletes a membership and unassigns that user's tasks on that board only. Takes the
 * caller's transaction client so both writes commit or roll back together.
 */
async function endMembership(
  tx: Prisma.TransactionClient,
  { id, boardId, userId }: Pick<BoardMember, 'id' | 'boardId' | 'userId'>,
): Promise<void> {
  await tx.boardMember.delete({ where: { id } });
  await tx.task.updateMany({ where: { boardId, assigneeId: userId }, data: { assigneeId: null } });
}

export async function removeBoardMember(
  boardId: string,
  userId: string,
): Promise<ActionResult<{ id: string }>> {
  try {
    const id = uuidSchema.parse(boardId);
    const targetUserId = uuidSchema.parse(userId);
    const { user } = await requireBoardAccess(id, OWNER_ROLES);
    await enforceRateLimit(user.id, 'mutation');

    // Read-then-delete in one transaction: removing the last OWNER would orphan the board
    // with no in-app way to recover it.
    const removedId = await prisma.$transaction(async (tx) => {
      const target = await tx.boardMember.findFirst({
        where: { boardId: id, userId: targetUserId },
      });
      if (!target) throw new PublicError('User is not a member of this board');

      if (target.role === 'OWNER') {
        const ownerCount = await tx.boardMember.count({ where: { boardId: id, role: 'OWNER' } });
        if (ownerCount <= 1) {
          throw new PublicError('Cannot remove the last owner — promote another owner first');
        }
      }

      await endMembership(tx, { id: target.id, boardId: id, userId: targetUserId });
      return target.id;
    });

    await logActivity({
      boardId: id,
      userId: user.id,
      action: 'MEMBER_REMOVED',
      entityType: 'member',
      entityId: targetUserId,
      metadata: { removedUserId: targetUserId },
    });

    revalidatePath(`/board/${id}`);
    return { data: { id: removedId } };
  } catch (error) {
    return toActionError('removeBoardMember', error, 'Failed to remove member');
  }
}

export async function changeMemberRole(
  boardId: string,
  userId: string,
  input: unknown,
): Promise<ActionResult<BoardMemberWithProfile>> {
  try {
    const id = uuidSchema.parse(boardId);
    const targetUserId = uuidSchema.parse(userId);
    const { user } = await requireBoardAccess(id, OWNER_ROLES);
    await enforceRateLimit(user.id, 'mutation');
    const { role } = changeMemberRoleSchema.parse(input);

    // Read-then-update in one transaction so the OWNER-target check cannot race a
    // concurrent role change. An OWNER's role is untouchable here — the schema
    // already forbids assigning OWNER; this also forbids demoting one.
    const member = await prisma.$transaction(async (tx) => {
      const target = await tx.boardMember.findFirst({
        where: { boardId: id, userId: targetUserId },
      });
      if (!target) throw new PublicError('User is not a member of this board');
      if (target.role === 'OWNER') {
        throw new PublicError("Owners' roles can't be changed here");
      }

      return tx.boardMember.update({
        where: { id: target.id },
        data: { role },
        include: MEMBER_PROFILE_INCLUDE,
      });
    });

    await logActivity({
      boardId: id,
      userId: user.id,
      action: 'MEMBER_ROLE_CHANGED',
      entityType: 'member',
      entityId: member.id,
      metadata: { email: member.profile.email, role },
    });

    revalidatePath(`/board/${id}`);
    return { data: member };
  } catch (error) {
    return toActionError('changeMemberRole', error, 'Failed to change member role');
  }
}

export async function leaveBoard(boardId: string): Promise<ActionResult<{ id: string }>> {
  let leftBoard: string;

  try {
    const id = uuidSchema.parse(boardId);
    const user = await requireAuth();
    const membership = await requireBoardMember(id, user.id);
    await enforceRateLimit(user.id, 'mutation');

    // Same last-owner guard as removeBoardMember: leaving as the sole owner would
    // orphan the board with no in-app way to recover it.
    await prisma.$transaction(async (tx) => {
      if (membership.role === 'OWNER') {
        const ownerCount = await tx.boardMember.count({ where: { boardId: id, role: 'OWNER' } });
        if (ownerCount <= 1) {
          throw new PublicError('Cannot leave as the last owner — promote another owner first');
        }
      }
      await endMembership(tx, { id: membership.id, boardId: id, userId: user.id });
    });

    await logActivity({
      boardId: id,
      userId: user.id,
      action: 'MEMBER_REMOVED',
      entityType: 'member',
      entityId: user.id,
      metadata: { removedUserId: user.id },
    });

    leftBoard = id;
  } catch (error) {
    return toActionError('leaveBoard', error, 'Failed to leave board');
  }

  // Outside the try: `redirect()` signals by throwing, and swallowing that throw
  // in the catch is what would turn a success into `{ error }` — see deleteBoard.
  revalidatePath('/boards');
  redirect('/boards');

  return { data: { id: leftBoard } };
}

export async function getBoardData(boardId: string): Promise<ActionResult<BoardWithDetails>> {
  try {
    const id = uuidSchema.parse(boardId);
    await requireBoardAccess(id);

    const board = await prisma.board.findUnique({
      where: { id },
      include: {
        columns: {
          orderBy: { position: 'asc' },
          include: {
            tasks: {
              orderBy: { position: 'asc' },
              include: {
                assignee: { select: PUBLIC_PROFILE_SELECT },
                creator: { select: PUBLIC_PROFILE_SELECT },
              },
            },
          },
        },
        members: { include: MEMBER_PROFILE_INCLUDE },
        creator: { select: PUBLIC_PROFILE_SELECT },
      },
    });
    if (!board) throw new PublicError('Board not found');

    return { data: board };
  } catch (error) {
    return toActionError('getBoardData', error, 'Failed to fetch board');
  }
}
