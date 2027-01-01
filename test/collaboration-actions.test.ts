import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Mock } from 'vitest';
import type * as RateLimitModule from '@/lib/rate-limit';

vi.mock('@/lib/prisma', () => ({
  prisma: {
    invitation: { findUnique: vi.fn(), findMany: vi.fn(), create: vi.fn(), update: vi.fn() },
    profile: { findUnique: vi.fn() },
    boardMember: {
      findFirst: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      count: vi.fn(),
      delete: vi.fn(),
    },
    task: { updateMany: vi.fn() },
    activityLog: { create: vi.fn() },
    analyticsEvent: { createMany: vi.fn() },
    $transaction: vi.fn(),
  },
}));

vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn() }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('next/navigation', () => ({ redirect: vi.fn() }));
vi.mock('@/lib/rate-limit', async (importOriginal) => ({
  ...(await importOriginal<typeof RateLimitModule>()),
  enforceRateLimit: vi.fn(async () => {}),
}));

import { redirect } from 'next/navigation';
import { prisma } from '@/lib/prisma';
import { createClient } from '@/lib/supabase/server';
import { RateLimitError, enforceRateLimit } from '@/lib/rate-limit';
import {
  acceptInvitation,
  createInvitation,
  getInvitations,
  revokeInvitation,
} from '@/app/actions/invitation-actions';
import {
  addBoardMember,
  changeMemberRole,
  leaveBoard,
  removeBoardMember,
} from '@/app/actions/board-actions';
import { Prisma } from '@prisma/client';

// Valid UUIDs — the actions `uuidSchema.parse()` every client-supplied id.
const BOARD_A = '11111111-1111-4111-8111-111111111111';
const BOARD_B = '22222222-2222-4222-8222-222222222222';
const USER_ID = '33333333-3333-4333-8333-333333333333';
const TARGET_ID = '44444444-4444-4444-8444-444444444444';
const INVITATION_ID = '55555555-5555-4555-8555-555555555555';

// The real Prisma return types are structurally huge and irrelevant to these
// authorization-branch tests, so drive the mocks through a permissive handle.
const db = prisma as unknown as {
  invitation: { findUnique: Mock; findMany: Mock; create: Mock; update: Mock };
  profile: { findUnique: Mock };
  boardMember: { findFirst: Mock; create: Mock; update: Mock; count: Mock; delete: Mock };
  task: { updateMany: Mock };
  activityLog: { create: Mock };
  analyticsEvent: { createMany: Mock };
  $transaction: Mock;
};
const mockedCreateClient = createClient as unknown as Mock;
const mockedLimit = enforceRateLimit as unknown as Mock;

const CONFIRMED_AT = '2026-01-01T00:00:00Z';

/** Signs in a mocked user; `confirmed: false` models an unverified (no `email_confirmed_at`) address. */
function signInAs(id = USER_ID, email = 'me@example.com', confirmed = true): void {
  mockedCreateClient.mockResolvedValue({
    auth: {
      getUser: vi.fn().mockResolvedValue({
        data: {
          user: { id, email, email_confirmed_at: confirmed ? CONFIRMED_AT : undefined },
        },
        error: null,
      }),
    },
  });
}

function makeInvitation(overrides: Record<string, unknown> = {}) {
  return {
    id: INVITATION_ID,
    boardId: BOARD_A,
    role: 'EDITOR',
    token: 'tok_abc',
    email: null,
    invitedBy: USER_ID,
    // A future expiry: a null expiry with a 2026-01-01 createdAt is a lapsed legacy link.
    expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
    revokedAt: null,
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    ...overrides,
  };
}

function makeMember(overrides: Record<string, unknown> = {}) {
  return {
    id: 'member-1',
    boardId: BOARD_A,
    userId: USER_ID,
    role: 'OWNER',
    joinedAt: new Date('2026-01-01T00:00:00.000Z'),
    ...overrides,
  };
}

/** The full profile row — what `getBoardData` ships for each member. */
function makeProfile(id: string, email: string) {
  return {
    id,
    email,
    fullName: 'Target User',
    avatarUrl: null,
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    updatedAt: new Date('2026-01-01T00:00:00.000Z'),
  };
}

/**
 * Gives `$transaction` a client of its own, so a test can tell a write made on `tx` from one
 * made on the outer `prisma`, which would run outside the transaction (and, with a pool of
 * one connection, wait on it forever).
 */
function useSeparateTx() {
  const tx = {
    boardMember: { findFirst: vi.fn(), count: vi.fn(), delete: vi.fn().mockResolvedValue({}) },
    task: { updateMany: vi.fn().mockResolvedValue({ count: 2 }) },
  };
  db.$transaction.mockImplementation(async (cb: (client: typeof tx) => unknown) => cb(tx));
  return tx;
}

// toActionError logs every rejection (expected PublicErrors included); keep that out of the
// test output. Tests that assert on logging read this same spy.
let errorSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.clearAllMocks();
  errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  signInAs();
  // Default: run a $transaction callback against the same mocked client as `tx`.
  db.$transaction.mockImplementation(async (cb: (tx: typeof prisma) => unknown) => cb(prisma));
  db.activityLog.create.mockResolvedValue({});
  db.analyticsEvent.createMany.mockResolvedValue({ count: 1 });
});

afterEach(() => {
  errorSpy.mockRestore();
});

describe('acceptInvitation', () => {
  it('rejects a revoked link', async () => {
    db.invitation.findUnique.mockResolvedValue(
      makeInvitation({ revokedAt: new Date('2026-01-02T00:00:00.000Z') }),
    );

    const result = await acceptInvitation('tok_abc');

    expect(result).toEqual({ error: 'This invite link is no longer valid' });
    expect(db.boardMember.create).not.toHaveBeenCalled();
  });

  it('rejects an expired link', async () => {
    db.invitation.findUnique.mockResolvedValue(
      makeInvitation({ expiresAt: new Date(Date.now() - 60_000) }),
    );

    const result = await acceptInvitation('tok_abc');

    expect(result).toEqual({ error: 'This invite link is no longer valid' });
    expect(db.boardMember.create).not.toHaveBeenCalled();
  });

  it('rejects a legacy null-expiry link created more than 7 days ago', async () => {
    db.invitation.findUnique.mockResolvedValue(
      makeInvitation({
        expiresAt: null,
        createdAt: new Date(Date.now() - 8 * 24 * 60 * 60 * 1000),
      }),
    );

    const result = await acceptInvitation('tok_abc');

    expect(result).toEqual({ error: 'This invite link is no longer valid' });
    expect(db.boardMember.create).not.toHaveBeenCalled();
  });

  it('is idempotent for an existing member — no duplicate membership created', async () => {
    db.invitation.findUnique.mockResolvedValue(makeInvitation());
    db.boardMember.findFirst.mockResolvedValue({ id: 'member-existing' });

    const result = await acceptInvitation('tok_abc');

    expect(result).toEqual({ data: { boardId: BOARD_A } });
    expect(db.boardMember.create).not.toHaveBeenCalled();
  });

  it('rejects a missing/blank token without hitting the database', async () => {
    const result = await acceptInvitation('');

    expect(result).toEqual({ error: 'This invite link is no longer valid' });
    expect(db.invitation.findUnique).not.toHaveBeenCalled();
  });

  it('creates the membership at the invite role and logs MEMBER_ADDED', async () => {
    db.invitation.findUnique.mockResolvedValue(makeInvitation({ role: 'VIEWER' }));
    db.boardMember.findFirst.mockResolvedValue(null); // not yet a member
    db.boardMember.create.mockResolvedValue({ id: 'member-new' });

    const result = await acceptInvitation('tok_abc');

    expect(result).toEqual({ data: { boardId: BOARD_A } });
    expect(db.boardMember.create).toHaveBeenCalledWith({
      data: { boardId: BOARD_A, userId: USER_ID, role: 'VIEWER' },
    });
    expect(db.activityLog.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ action: 'MEMBER_ADDED' }) }),
    );
  });

  it('refuses an OWNER-role invitation row — a link can never grant ownership', async () => {
    // createInvitation can't produce this row, but a row written around it (e.g.
    // through the Supabase Data API) can. Accepting must not trust the stored role.
    db.invitation.findUnique.mockResolvedValue(makeInvitation({ role: 'OWNER' }));
    db.boardMember.findFirst.mockResolvedValue(null);
    db.boardMember.create.mockResolvedValue({ id: 'member-new' });

    const result = await acceptInvitation('tok_abc');

    expect(result).toEqual({ error: 'This invite link is no longer valid' });
    expect(db.boardMember.create).not.toHaveBeenCalled();
    expect(db.activityLog.create).not.toHaveBeenCalled();
    expect(db.analyticsEvent.createMany).not.toHaveBeenCalled();
    // The refusal is a tamper signal: logged with the row id, never the token.
    expect(errorSpy).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ invitationId: INVITATION_ID, role: 'OWNER' }),
    );
    expect(JSON.stringify(errorSpy.mock.calls)).not.toContain('tok_abc');
  });

  it('still grants EDITOR from an EDITOR link', async () => {
    db.invitation.findUnique.mockResolvedValue(makeInvitation({ role: 'EDITOR' }));
    db.boardMember.findFirst.mockResolvedValue(null);
    db.boardMember.create.mockResolvedValue({ id: 'member-new' });

    const result = await acceptInvitation('tok_abc');

    expect(result).toEqual({ data: { boardId: BOARD_A } });
    expect(db.boardMember.create).toHaveBeenCalledWith({
      data: { boardId: BOARD_A, userId: USER_ID, role: 'EDITOR' },
    });
  });

  it('treats a P2002 unique-violation race as already-a-member', async () => {
    db.invitation.findUnique.mockResolvedValue(makeInvitation());
    db.boardMember.findFirst.mockResolvedValue(null);
    db.boardMember.create.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError('unique', {
        code: 'P2002',
        clientVersion: 'test',
      }),
    );

    const result = await acceptInvitation('tok_abc');

    expect(result).toEqual({ data: { boardId: BOARD_A } });
  });

  it('records invite_accepted only on the real-join branch', async () => {
    db.invitation.findUnique.mockResolvedValue(
      makeInvitation({ role: 'VIEWER', createdAt: new Date(Date.now() - 120_000) }),
    );
    db.boardMember.findFirst.mockResolvedValue(null);
    db.boardMember.create.mockResolvedValue({ id: 'member-new' });

    await acceptInvitation('tok_abc');

    // Exact shape, not objectContaining: an extra key in `properties` would be a
    // privacy regression, so the assertion has to be able to see one. Only the
    // elapsed-seconds value is matched loosely, because it is time-dependent.
    expect(db.analyticsEvent.createMany).toHaveBeenCalledWith({
      data: [
        {
          name: 'invite_accepted',
          userId: USER_ID,
          boardId: BOARD_A,
          dedupeKey: null,
          properties: {
            invitationId: INVITATION_ID,
            role: 'VIEWER',
            secondsSinceLinkCreated: expect.any(Number),
          },
        },
      ],
      skipDuplicates: true,
    });
  });

  it('records NO invite_accepted when the user is already a member', async () => {
    // Re-clicking a link you already accepted must not inflate the accept count.
    db.invitation.findUnique.mockResolvedValue(makeInvitation());
    db.boardMember.findFirst.mockResolvedValue({ id: 'member-existing' });

    await acceptInvitation('tok_abc');

    expect(db.analyticsEvent.createMany).not.toHaveBeenCalled();
  });

  it('records NO invite_accepted when the create loses a P2002 race', async () => {
    db.invitation.findUnique.mockResolvedValue(makeInvitation());
    db.boardMember.findFirst.mockResolvedValue(null);
    db.boardMember.create.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError('unique', { code: 'P2002', clientVersion: 'test' }),
    );

    await acceptInvitation('tok_abc');

    expect(db.analyticsEvent.createMany).not.toHaveBeenCalled();
  });

  it('records seconds-since-link-created as a non-negative number', async () => {
    db.invitation.findUnique.mockResolvedValue(
      makeInvitation({ createdAt: new Date(Date.now() - 90_000) }),
    );
    db.boardMember.findFirst.mockResolvedValue(null);
    db.boardMember.create.mockResolvedValue({ id: 'member-new' });

    await acceptInvitation('tok_abc');

    const [{ data }] = db.analyticsEvent.createMany.mock.calls[0];
    expect(data[0].properties.secondsSinceLinkCreated).toBeGreaterThanOrEqual(89);
    expect(data[0].properties.secondsSinceLinkCreated).toBeLessThanOrEqual(95);
  });
});

describe('acceptInvitation — email-bound invites', () => {
  const MISMATCH =
    'This invite was sent to a different email address. Sign in with that account to join.';

  it('rejects a different signed-in email without touching membership', async () => {
    signInAs(USER_ID, 'bob@example.com');
    db.invitation.findUnique.mockResolvedValue(makeInvitation({ email: 'ann@example.com' }));

    const result = await acceptInvitation('tok_abc');

    expect(result).toEqual({ error: MISMATCH });
    expect(db.boardMember.create).not.toHaveBeenCalled();
    // Checked before the existing-member shortcut: the answer can't depend on membership.
    expect(db.boardMember.findFirst).not.toHaveBeenCalled();
  });

  it('joins when the confirmed email matches case-insensitively', async () => {
    signInAs(USER_ID, 'ANN@example.com');
    db.invitation.findUnique.mockResolvedValue(makeInvitation({ email: 'ann@example.com' }));
    db.boardMember.findFirst.mockResolvedValue(null);
    db.boardMember.create.mockResolvedValue({ id: 'member-new' });

    const result = await acceptInvitation('tok_abc');

    expect(result).toEqual({ data: { boardId: BOARD_A } });
    expect(db.boardMember.create).toHaveBeenCalled();
  });

  it('rejects a matching but unconfirmed email', async () => {
    signInAs(USER_ID, 'ann@example.com', false);
    db.invitation.findUnique.mockResolvedValue(makeInvitation({ email: 'ann@example.com' }));

    const result = await acceptInvitation('tok_abc');

    expect(result).toEqual({ error: MISMATCH });
    expect(db.boardMember.create).not.toHaveBeenCalled();
  });

  it('never echoes the bound address in the mismatch error', async () => {
    signInAs(USER_ID, 'bob@example.com');
    db.invitation.findUnique.mockResolvedValue(makeInvitation({ email: 'ann@example.com' }));

    const result = await acceptInvitation('tok_abc');

    expect(result.error).toBeDefined();
    expect(result.error).not.toContain('ann@example.com');
  });
});

describe('revokeInvitation', () => {
  it('derives the board from the invitation row (anti-IDOR), not from any client id', async () => {
    // The invitation lives on BOARD_B; authorization must be checked against BOARD_B.
    db.invitation.findUnique.mockResolvedValue(makeInvitation({ boardId: BOARD_B }));
    // Caller is not an owner of BOARD_B → requireBoardMember finds nothing.
    db.boardMember.findFirst.mockResolvedValue(null);

    const result = await revokeInvitation(INVITATION_ID);

    expect(result).toEqual({ error: 'Forbidden' });
    // The authorization lookup used the invitation's own board, never a smuggled one.
    expect(db.boardMember.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ boardId: BOARD_B }) }),
    );
    expect(db.invitation.update).not.toHaveBeenCalled();
  });

  it('rejects a token for a non-existent invitation', async () => {
    db.invitation.findUnique.mockResolvedValue(null);

    const result = await revokeInvitation(INVITATION_ID);

    expect(result).toEqual({ error: 'Invite link not found' });
  });
});

describe('createInvitation', () => {
  it('persists role + inviter and returns a generated token (owner-only)', async () => {
    db.boardMember.findFirst.mockResolvedValue(makeMember({ role: 'OWNER' }));
    db.invitation.create.mockImplementation(
      async ({ data }: { data: Record<string, unknown> }) => ({ id: INVITATION_ID, ...data }),
    );

    const result = await createInvitation(BOARD_A, { role: 'EDITOR' });

    expect('data' in result && result.data).toBeTruthy();
    const created = db.invitation.create.mock.calls[0][0].data;
    expect(created.boardId).toBe(BOARD_A);
    expect(created.role).toBe('EDITOR');
    expect(created.invitedBy).toBe(USER_ID);
    // Unguessable server-generated token, never client input.
    expect(typeof created.token).toBe('string');
    expect(created.token.length).toBeGreaterThan(16);
  });

  it('stamps expiresAt 7 days ahead', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-10-06T12:00:00Z'));
      db.boardMember.findFirst.mockResolvedValue(makeMember({ role: 'OWNER' }));
      db.invitation.create.mockImplementation(
        async ({ data }: { data: Record<string, unknown> }) => ({ id: INVITATION_ID, ...data }),
      );

      await createInvitation(BOARD_A, { role: 'EDITOR' });

      expect(db.invitation.create.mock.calls[0][0].data.expiresAt).toEqual(
        new Date('2026-10-13T12:00:00Z'),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects a non-owner caller before creating anything', async () => {
    db.boardMember.findFirst.mockResolvedValue(null);

    const result = await createInvitation(BOARD_A, { role: 'EDITOR' });

    expect(result).toEqual({ error: 'Forbidden' });
    expect(db.invitation.create).not.toHaveBeenCalled();
  });

  it('records invite_link_created with the role and invitation id, never the token', async () => {
    db.boardMember.findFirst.mockResolvedValue(makeMember({ role: 'OWNER' }));
    db.invitation.create.mockImplementation(
      async ({ data }: { data: Record<string, unknown> }) => ({
        id: INVITATION_ID,
        ...data,
      }),
    );

    await createInvitation(BOARD_A, { role: 'EDITOR' });

    const [{ data }] = db.analyticsEvent.createMany.mock.calls[0];
    expect(data[0]).toEqual(
      expect.objectContaining({
        name: 'invite_link_created',
        userId: USER_ID,
        boardId: BOARD_A,
        properties: { role: 'EDITOR', invitationId: INVITATION_ID },
      }),
    );
    // Ids and enums only — no token, no email.
    expect(JSON.stringify(data[0].properties)).not.toContain('token');
  });
});

describe('getInvitations', () => {
  it('queries only active links (non-revoked, non-expired) for the board', async () => {
    db.boardMember.findFirst.mockResolvedValue(makeMember({ role: 'OWNER' }));
    db.invitation.findMany.mockResolvedValue([]);

    const result = await getInvitations(BOARD_A);

    expect(result).toEqual({ data: [] });
    const where = db.invitation.findMany.mock.calls[0][0].where;
    expect(where.boardId).toBe(BOARD_A);
    expect(where.revokedAt).toBeNull();
    // Expiry filter: still in the future, or a legacy null-expiry row inside its 7-day window.
    expect(Array.isArray(where.OR)).toBe(true);
    expect(where.OR).toContainEqual({ expiresAt: { gt: expect.any(Date) } });
    expect(where.OR).toContainEqual({ expiresAt: null, createdAt: { gt: expect.any(Date) } });
  });
});

describe('changeMemberRole', () => {
  it('rejects a non-owner caller', async () => {
    // requireBoardAccess(OWNER_ROLES): caller has no owner membership.
    db.boardMember.findFirst.mockResolvedValueOnce(null);

    const result = await changeMemberRole(BOARD_A, TARGET_ID, { role: 'VIEWER' });

    expect(result).toEqual({ error: 'Forbidden' });
    expect(db.boardMember.update).not.toHaveBeenCalled();
  });

  it("refuses to change an OWNER's role", async () => {
    // 1) auth: caller is an owner. 2) tx: the target is also an owner.
    db.boardMember.findFirst
      .mockResolvedValueOnce(makeMember({ role: 'OWNER' }))
      .mockResolvedValueOnce(
        makeMember({
          id: 'member-2',
          userId: TARGET_ID,
          role: 'OWNER',
          profile: { email: 'o@x.io' },
        }),
      );

    const result = await changeMemberRole(BOARD_A, TARGET_ID, { role: 'VIEWER' });

    expect(result).toEqual({ error: "Owners' roles can't be changed here" });
    expect(db.boardMember.update).not.toHaveBeenCalled();
  });

  it('rejects an OWNER target role in the payload before any lookup', async () => {
    db.boardMember.findFirst.mockResolvedValueOnce(makeMember({ role: 'OWNER' }));

    const result = await changeMemberRole(BOARD_A, TARGET_ID, { role: 'OWNER' });

    expect(result.error).toBeDefined();
    expect(db.boardMember.update).not.toHaveBeenCalled();
  });

  it('updates a non-owner member, returns it with its profile, and logs their email', async () => {
    const updated = makeMember({
      id: 'member-2',
      userId: TARGET_ID,
      role: 'VIEWER',
      profile: makeProfile(TARGET_ID, 'target@x.io'),
    });
    db.boardMember.findFirst
      .mockResolvedValueOnce(makeMember({ role: 'OWNER' })) // caller is owner
      .mockResolvedValueOnce(makeMember({ id: 'member-2', userId: TARGET_ID, role: 'EDITOR' }));
    db.boardMember.update.mockResolvedValue(updated);

    const result = await changeMemberRole(BOARD_A, TARGET_ID, { role: 'VIEWER' });

    // The client dispatches this row straight into board state.
    expect(result).toEqual({ data: updated });
    expect(db.boardMember.update).toHaveBeenCalledWith({
      where: { id: 'member-2' },
      data: { role: 'VIEWER' },
      include: { profile: true },
    });
    expect(db.activityLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          action: 'MEMBER_ROLE_CHANGED',
          metadata: { email: 'target@x.io', role: 'VIEWER' },
        }),
      }),
    );
  });
});

describe('addBoardMember', () => {
  it('returns the new member with the same profile fields getBoardData ships', async () => {
    const created = makeMember({
      id: 'member-new',
      userId: TARGET_ID,
      role: 'VIEWER',
      profile: makeProfile(TARGET_ID, 'target@x.io'),
    });
    db.boardMember.findFirst
      .mockResolvedValueOnce(makeMember({ role: 'OWNER' })) // caller is owner
      .mockResolvedValueOnce(null); // target is not yet a member
    db.profile.findUnique.mockResolvedValue({ id: TARGET_ID });
    db.boardMember.create.mockResolvedValue(created);

    const result = await addBoardMember(BOARD_A, { email: 'target@x.io', role: 'VIEWER' });

    expect(result).toEqual({ data: created });
    expect(db.boardMember.create).toHaveBeenCalledWith({
      data: { boardId: BOARD_A, userId: TARGET_ID, role: 'VIEWER' },
      include: { profile: true },
    });
  });
});

describe('removeBoardMember', () => {
  it('returns the id of the removed membership', async () => {
    db.boardMember.findFirst
      .mockResolvedValueOnce(makeMember({ role: 'OWNER' })) // caller is owner
      .mockResolvedValueOnce(makeMember({ id: 'member-2', userId: TARGET_ID, role: 'EDITOR' }));
    db.boardMember.delete.mockResolvedValue({ id: 'member-2' });

    const result = await removeBoardMember(BOARD_A, TARGET_ID);

    // The client removes the row from board state by this id.
    expect(result).toEqual({ data: { id: 'member-2' } });
    expect(db.boardMember.delete).toHaveBeenCalledWith({ where: { id: 'member-2' } });
  });

  it("unassigns the removed user's tasks on this board in the delete's transaction", async () => {
    const tx = useSeparateTx();
    db.boardMember.findFirst.mockResolvedValue(makeMember({ role: 'OWNER' }));
    tx.boardMember.findFirst.mockResolvedValue(
      makeMember({ id: 'member-2', userId: TARGET_ID, role: 'EDITOR' }),
    );

    const result = await removeBoardMember(BOARD_A, TARGET_ID);

    expect(result).toEqual({ data: { id: 'member-2' } });
    expect(db.$transaction).toHaveBeenCalledTimes(1);
    expect(tx.boardMember.delete).toHaveBeenCalledWith({ where: { id: 'member-2' } });
    // Scoped by board AND by the removed user: not the caller's tasks, not other boards'.
    expect(tx.task.updateMany.mock.calls).toEqual([
      [{ where: { boardId: BOARD_A, assigneeId: TARGET_ID }, data: { assigneeId: null } }],
    ]);
    expect(db.boardMember.delete).not.toHaveBeenCalled();
    expect(db.task.updateMany).not.toHaveBeenCalled();
  });

  it.each(['task', 'boardMember'] as const)(
    'returns an error and logs no removal when the %s write fails',
    async (model) => {
      const tx = useSeparateTx();
      db.boardMember.findFirst.mockResolvedValue(makeMember({ role: 'OWNER' }));
      tx.boardMember.findFirst.mockResolvedValue(
        makeMember({ id: 'member-2', userId: TARGET_ID, role: 'EDITOR' }),
      );
      const write = model === 'task' ? tx.task.updateMany : tx.boardMember.delete;
      write.mockRejectedValue(new Error('connection lost'));

      const result = await removeBoardMember(BOARD_A, TARGET_ID);

      expect(write).toHaveBeenCalledTimes(1);
      expect(result).toEqual({ error: 'Failed to remove member' });
      // Rejecting the callback is what makes Prisma roll both writes back.
      await expect(db.$transaction.mock.results[0]!.value).rejects.toThrow('connection lost');
      expect(db.activityLog.create).not.toHaveBeenCalled();
    },
  );

  it('leaves tasks assigned when the last owner cannot be removed', async () => {
    const tx = useSeparateTx();
    db.boardMember.findFirst.mockResolvedValue(makeMember({ role: 'OWNER' }));
    tx.boardMember.findFirst.mockResolvedValue(makeMember({ role: 'OWNER' }));
    tx.boardMember.count.mockResolvedValue(1);

    const result = await removeBoardMember(BOARD_A, USER_ID);

    expect(result).toEqual({
      error: 'Cannot remove the last owner — promote another owner first',
    });
    expect(tx.boardMember.delete).not.toHaveBeenCalled();
    expect(tx.task.updateMany).not.toHaveBeenCalled();
  });
});

describe('leaveBoard', () => {
  it('refuses to let the last owner leave', async () => {
    // requireBoardMember: caller is an owner of the board.
    db.boardMember.findFirst.mockResolvedValue(makeMember({ role: 'OWNER' }));
    // Only one owner remains.
    db.boardMember.count.mockResolvedValue(1);

    const result = await leaveBoard(BOARD_A);

    expect(result).toEqual({
      error: 'Cannot leave as the last owner — promote another owner first',
    });
    expect(db.boardMember.delete).not.toHaveBeenCalled();
    expect(db.task.updateMany).not.toHaveBeenCalled();
  });

  it('lets a non-owner leave — deletes their membership and logs MEMBER_REMOVED', async () => {
    db.boardMember.findFirst.mockResolvedValue(makeMember({ id: 'member-self', role: 'EDITOR' }));
    db.boardMember.delete.mockResolvedValue({ id: 'member-self' });

    const result = await leaveBoard(BOARD_A);

    // redirect() is mocked to a no-op, so the action returns past it.
    expect(result).toEqual({ data: { id: BOARD_A } });
    expect(db.boardMember.count).not.toHaveBeenCalled(); // no last-owner check for a non-owner
    expect(db.boardMember.delete).toHaveBeenCalledWith({ where: { id: 'member-self' } });
    expect(db.activityLog.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ action: 'MEMBER_REMOVED' }) }),
    );
  });

  it("unassigns the leaver's tasks on this board in the delete's transaction", async () => {
    const tx = useSeparateTx();
    db.boardMember.findFirst.mockResolvedValue(makeMember({ id: 'member-self', role: 'EDITOR' }));

    const result = await leaveBoard(BOARD_A);

    expect(result).toEqual({ data: { id: BOARD_A } });
    expect(db.$transaction).toHaveBeenCalledTimes(1);
    expect(tx.boardMember.delete).toHaveBeenCalledWith({ where: { id: 'member-self' } });
    expect(tx.task.updateMany.mock.calls).toEqual([
      [{ where: { boardId: BOARD_A, assigneeId: USER_ID }, data: { assigneeId: null } }],
    ]);
    expect(db.boardMember.delete).not.toHaveBeenCalled();
    expect(db.task.updateMany).not.toHaveBeenCalled();
  });

  it.each(['task', 'boardMember'] as const)(
    'returns an error and stays on the board when the %s write fails',
    async (model) => {
      const tx = useSeparateTx();
      db.boardMember.findFirst.mockResolvedValue(makeMember({ id: 'member-self', role: 'EDITOR' }));
      const write = model === 'task' ? tx.task.updateMany : tx.boardMember.delete;
      write.mockRejectedValue(new Error('connection lost'));

      const result = await leaveBoard(BOARD_A);

      expect(write).toHaveBeenCalledTimes(1);
      expect(result).toEqual({ error: 'Failed to leave board' });
      await expect(db.$transaction.mock.results[0]!.value).rejects.toThrow('connection lost');
      expect(db.activityLog.create).not.toHaveBeenCalled();
      expect(redirect).not.toHaveBeenCalled();
    },
  );
});

describe('rate limiting', () => {
  const BLOCKED = 'Too many requests, try again in 10 min';

  it('createInvitation spends the invitationCreate bucket and stops when blocked', async () => {
    db.boardMember.findFirst.mockResolvedValue(makeMember({ role: 'OWNER' }));
    db.invitation.create.mockImplementation(
      async ({ data }: { data: Record<string, unknown> }) => ({ id: INVITATION_ID, ...data }),
    );

    await createInvitation(BOARD_A, { role: 'EDITOR' });
    expect(mockedLimit).toHaveBeenCalledWith(USER_ID, 'invitationCreate');

    db.invitation.create.mockClear();
    mockedLimit.mockRejectedValueOnce(new RateLimitError(600));
    const result = await createInvitation(BOARD_A, { role: 'EDITOR' });

    expect(result).toEqual({ error: BLOCKED });
    expect(db.invitation.create).not.toHaveBeenCalled();
  });

  it('acceptInvitation spends the invitationAccept bucket before looking the token up', async () => {
    db.invitation.findUnique.mockResolvedValue(makeInvitation());
    db.boardMember.findFirst.mockResolvedValue({ id: 'member-existing' });

    await acceptInvitation('tok_abc');
    expect(mockedLimit).toHaveBeenCalledWith(USER_ID, 'invitationAccept');

    db.invitation.findUnique.mockClear();
    mockedLimit.mockRejectedValueOnce(new RateLimitError(600));
    const result = await acceptInvitation('tok_abc');

    expect(result).toEqual({ error: BLOCKED });
    expect(db.invitation.findUnique).not.toHaveBeenCalled();
  });

  it('acceptInvitation does not touch the limiter when signed out', async () => {
    mockedCreateClient.mockResolvedValue({
      auth: { getUser: vi.fn().mockResolvedValue({ data: { user: null }, error: null }) },
    });

    const result = await acceptInvitation('tok_abc');

    expect(result).toEqual({ error: 'Unauthorized' });
    expect(mockedLimit).not.toHaveBeenCalled();
  });

  it('never hands the invite token to the limiter', async () => {
    db.invitation.findUnique.mockResolvedValue(makeInvitation());
    db.boardMember.findFirst.mockResolvedValue({ id: 'member-existing' });

    await acceptInvitation('tok_abc');

    expect(mockedLimit).toHaveBeenCalled();
    expect(JSON.stringify(mockedLimit.mock.calls)).not.toContain('tok_abc');
  });

  it('revokeInvitation spends the shared mutation bucket', async () => {
    db.invitation.findUnique.mockResolvedValue(makeInvitation());
    db.boardMember.findFirst.mockResolvedValue(makeMember({ role: 'OWNER' }));
    db.invitation.update.mockResolvedValue({});

    await revokeInvitation(INVITATION_ID);

    expect(mockedLimit).toHaveBeenCalledWith(USER_ID, 'mutation');
  });

  it('addBoardMember spends the memberAdd bucket', async () => {
    db.boardMember.findFirst.mockResolvedValueOnce(makeMember({ role: 'OWNER' }));
    db.profile.findUnique.mockResolvedValue(null);

    await addBoardMember(BOARD_A, { email: 'target@x.io', role: 'VIEWER' });

    expect(mockedLimit).toHaveBeenCalledWith(USER_ID, 'memberAdd');
  });

  it('removeBoardMember spends the shared mutation bucket', async () => {
    db.boardMember.findFirst.mockResolvedValueOnce(makeMember({ role: 'OWNER' }));

    await removeBoardMember(BOARD_A, TARGET_ID);

    expect(mockedLimit).toHaveBeenCalledWith(USER_ID, 'mutation');
  });

  it('changeMemberRole spends the shared mutation bucket', async () => {
    db.boardMember.findFirst.mockResolvedValueOnce(makeMember({ role: 'OWNER' }));

    await changeMemberRole(BOARD_A, TARGET_ID, { role: 'VIEWER' });

    expect(mockedLimit).toHaveBeenCalledWith(USER_ID, 'mutation');
  });
});
