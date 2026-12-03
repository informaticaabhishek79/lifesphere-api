import { Inject, Injectable } from '@nestjs/common';
import { and, desc, eq, inArray, ne, notInArray, or } from 'drizzle-orm';
import { Actor } from '../../common/auth-context';
import { badRequest, forbidden, notFound } from '../../common/errors';
import { CursorQuery, keyset, lim, pageOf } from '../../common/pagination';
import { PolicyService } from '../../common/policy.service';
import { Database, DB } from '../../db/db';
import { companionInterests, companionMessages, companionProfiles, userPreferences, userProfiles } from '../../db/schema';
import { ModerationService } from '../moderation/moderation.service';
import { NotificationsService } from '../notifications/notifications.service';

export type CompanionIntent = 'friendship' | 'activity';

/**
 * LifeCompanions (Phase 3), friendship/activity-only — see the doc comment on
 * src/db/schema/companions.ts for the full scope rationale (no dating mode, no swipe queue, no
 * media in chat yet). Mirrors SocialService's reuse-maximizing shape: own tables for the genuinely
 * new domain concepts (profile, interest, message), but the same PolicyService isolation
 * primitives (isInCareCircle, isBlockedEitherWay) and the same generic ModerationService used by
 * every other content surface in the app.
 */
@Injectable()
export class CompanionService {
  constructor(
    @Inject(DB) private readonly db: Database,
    private readonly policy: PolicyService,
    private readonly moderation: ModerationService,
    private readonly notifications: NotificationsService,
  ) {}

  // ------------------------------------------------------------------ opt-in / profile

  private async requireOptedIn(userId: string) {
    const [p] = await this.db.select({ companionEnabled: userPreferences.companionEnabled }).from(userPreferences).where(eq(userPreferences.userId, userId));
    if (!p?.companionEnabled) throw forbidden('Turn on LifeCompanions in Settings to use this', 'companion_disabled');
  }

  /** Can `viewer` reach `targetUserId`'s companion profile at all (opted-in, exists, not blocked, care-circle isolation)? */
  private async visibleProfile(viewerId: string, targetUserId: string) {
    const [t] = await this.db
      .select({
        userId: companionProfiles.userId,
        intent: companionProfiles.intent,
        bio: companionProfiles.bio,
        interests: companionProfiles.interests,
        hideFromCareCircle: companionProfiles.hideFromCareCircle,
        companionEnabled: userPreferences.companionEnabled,
      })
      .from(companionProfiles)
      .innerJoin(userPreferences, eq(userPreferences.userId, companionProfiles.userId))
      .where(eq(companionProfiles.userId, targetUserId));
    if (!t || !t.companionEnabled) return null;
    if (viewerId === targetUserId) return t;
    if (await this.policy.isBlockedEitherWay(viewerId, targetUserId)) return null;
    // Same absolute, non-overridable default as LifeSocial: a care-circle member who hasn't turned
    // this off on their own companion profile stays invisible here, both ways, no exceptions.
    if (t.hideFromCareCircle && (await this.policy.isInCareCircle(viewerId, targetUserId))) return null;
    return t;
  }

  async me(actor: Actor) {
    await this.requireOptedIn(actor.userId);
    return this.profileOf(actor.userId);
  }

  private async profileOf(userId: string) {
    const [p] = await this.db.select().from(companionProfiles).where(eq(companionProfiles.userId, userId));
    return (
      p ?? {
        userId,
        intent: 'friendship' as CompanionIntent,
        bio: null,
        interests: [] as string[],
        localityId: null,
        hideFromCareCircle: true,
      }
    );
  }

  async updateMe(actor: Actor, dto: { intent?: CompanionIntent; bio?: string | null; interests?: string[]; hideFromCareCircle?: boolean }) {
    await this.requireOptedIn(actor.userId);
    const [existing] = await this.db.select({ userId: companionProfiles.userId }).from(companionProfiles).where(eq(companionProfiles.userId, actor.userId));
    if (existing) {
      const [u] = await this.db.update(companionProfiles).set(dto).where(eq(companionProfiles.userId, actor.userId)).returning();
      return u;
    }
    const [u] = await this.db
      .insert(companionProfiles)
      .values({ userId: actor.userId, ...dto })
      .returning();
    return u;
  }

  async profile(actor: Actor, userId: string) {
    await this.requireOptedIn(actor.userId);
    const t = await this.visibleProfile(actor.userId, userId);
    if (!t) throw notFound('Profile');
    return { ...t, myInterestStatus: await this.myInterestStatus(actor.userId, userId) };
  }

  private async myInterestStatus(viewerId: string, targetUserId: string): Promise<'none' | 'pending' | 'matched' | 'declined' | 'withdrawn'> {
    if (viewerId === targetUserId) return 'none';
    const [row] = await this.db.select({ status: companionInterests.status }).from(companionInterests).where(and(eq(companionInterests.fromUserId, viewerId), eq(companionInterests.toUserId, targetUserId)));
    return row?.status ?? 'none';
  }

  // ------------------------------------------------------------------ browse

  /** Opted-in, visible companion profiles other than the actor's own, newest-updated first. */
  async browse(actor: Actor, q: CursorQuery & { intent?: CompanionIntent }) {
    await this.requireOptedIn(actor.userId);
    const limit = lim(q);
    const blocked = await this.policy.blockedIds(actor.userId);
    const rows = await this.db
      .select({
        userId: companionProfiles.userId,
        displayName: userProfiles.displayName,
        avatarAttachmentId: userProfiles.avatarAttachmentId,
        intent: companionProfiles.intent,
        bio: companionProfiles.bio,
        interests: companionProfiles.interests,
        hideFromCareCircle: companionProfiles.hideFromCareCircle,
        updatedAt: companionProfiles.updatedAt,
      })
      .from(companionProfiles)
      .innerJoin(userPreferences, eq(userPreferences.userId, companionProfiles.userId))
      .innerJoin(userProfiles, eq(userProfiles.userId, companionProfiles.userId))
      .where(
        and(
          eq(userPreferences.companionEnabled, true),
          ne(companionProfiles.userId, actor.userId),
          q.intent ? eq(companionProfiles.intent, q.intent) : undefined,
          blocked.length ? notInArray(companionProfiles.userId, blocked) : undefined,
        ),
      )
      .orderBy(desc(companionProfiles.updatedAt))
      .limit(limit * 2); // over-fetch; the care-circle filter below may drop some rows, pagination stays approximate like LifeSocial's search

    const out = [];
    for (const r of rows) {
      if (r.hideFromCareCircle && (await this.policy.isInCareCircle(actor.userId, r.userId))) continue;
      out.push({ ...r, myInterestStatus: await this.myInterestStatus(actor.userId, r.userId) });
      if (out.length >= limit) break;
    }
    return { items: out };
  }

  // ------------------------------------------------------------------ interest / matching

  async expressInterest(actor: Actor, targetUserId: string) {
    await this.requireOptedIn(actor.userId);
    if (targetUserId === actor.userId) throw badRequest('You cannot express interest in yourself', 'self_interest');
    if (!(await this.visibleProfile(actor.userId, targetUserId))) throw notFound('Profile');

    return this.db.transaction(async (tx) => {
      const [mine] = await tx
        .insert(companionInterests)
        .values({ fromUserId: actor.userId, toUserId: targetUserId, status: 'pending' })
        .onConflictDoUpdate({ target: [companionInterests.fromUserId, companionInterests.toUserId], set: { status: 'pending', updatedAt: new Date() } })
        .returning();

      const [reverse] = await tx.select().from(companionInterests).where(and(eq(companionInterests.fromUserId, targetUserId), eq(companionInterests.toUserId, actor.userId)));
      if (reverse?.status === 'pending') {
        await tx
          .update(companionInterests)
          .set({ status: 'matched' })
          .where(or(and(eq(companionInterests.fromUserId, actor.userId), eq(companionInterests.toUserId, targetUserId)), and(eq(companionInterests.fromUserId, targetUserId), eq(companionInterests.toUserId, actor.userId))));
        return { status: 'matched' as const };
      }
      return { status: mine.status };
    });
  }

  /** Before a match: withdraws my own expression of interest. After a match: ends the match for both (unmatch). Either way, disables messaging between the pair. */
  async withdrawOrUnmatch(actor: Actor, targetUserId: string) {
    const matched = await this.isMatched(actor.userId, targetUserId);
    if (matched) {
      await this.db
        .update(companionInterests)
        .set({ status: 'withdrawn' })
        .where(or(and(eq(companionInterests.fromUserId, actor.userId), eq(companionInterests.toUserId, targetUserId)), and(eq(companionInterests.fromUserId, targetUserId), eq(companionInterests.toUserId, actor.userId))));
    } else {
      await this.db.update(companionInterests).set({ status: 'withdrawn' }).where(and(eq(companionInterests.fromUserId, actor.userId), eq(companionInterests.toUserId, targetUserId)));
    }
  }

  private async isMatched(a: string, b: string): Promise<boolean> {
    const [row] = await this.db
      .select({ s: companionInterests.status })
      .from(companionInterests)
      .where(and(eq(companionInterests.fromUserId, a), eq(companionInterests.toUserId, b), eq(companionInterests.status, 'matched')));
    return !!row;
  }

  /** My current matches: the other person in each mutual, un-ended match, most recently matched first. */
  async matches(actor: Actor, q: CursorQuery) {
    await this.requireOptedIn(actor.userId);
    const limit = lim(q);
    const rows = await this.db
      .select({ otherUserId: companionInterests.toUserId, matchedAt: companionInterests.updatedAt })
      .from(companionInterests)
      .where(and(eq(companionInterests.fromUserId, actor.userId), eq(companionInterests.status, 'matched'), keyset(companionInterests.updatedAt, companionInterests.toUserId, q.cursor)))
      .orderBy(desc(companionInterests.updatedAt), desc(companionInterests.toUserId))
      .limit(limit + 1);
    const page = pageOf(rows, limit, (r) => [r.matchedAt, r.otherUserId]);
    const ids = page.items.map((r) => r.otherUserId);
    const profiles = ids.length ? await this.db.select({ id: userProfiles.userId, n: userProfiles.displayName, a: userProfiles.avatarAttachmentId }).from(userProfiles).where(inArray(userProfiles.userId, ids)) : [];
    return {
      ...page,
      items: page.items.map((r) => ({
        userId: r.otherUserId,
        matchedAt: r.matchedAt,
        displayName: profiles.find((p) => p.id === r.otherUserId)?.n ?? 'Member',
        avatarAttachmentId: profiles.find((p) => p.id === r.otherUserId)?.a ?? null,
      })),
    };
  }

  // ------------------------------------------------------------------ messaging (text-only, matched pairs only)

  private async requireMatched(actor: Actor, otherUserId: string) {
    if (await this.policy.isBlockedEitherWay(actor.userId, otherUserId)) throw notFound('Match');
    if (!(await this.isMatched(actor.userId, otherUserId))) throw notFound('Match');
  }

  async messages(actor: Actor, otherUserId: string, q: CursorQuery) {
    await this.requireMatched(actor, otherUserId);
    const limit = lim(q);
    const rows = await this.db
      .select()
      .from(companionMessages)
      .where(
        and(
          or(and(eq(companionMessages.senderId, actor.userId), eq(companionMessages.recipientId, otherUserId)), and(eq(companionMessages.senderId, otherUserId), eq(companionMessages.recipientId, actor.userId))),
          ne(companionMessages.status, 'deleted'),
          keyset(companionMessages.createdAt, companionMessages.id, q.cursor),
        ),
      )
      .orderBy(desc(companionMessages.createdAt), desc(companionMessages.id))
      .limit(limit + 1);
    return pageOf(rows, limit, (r) => [r.createdAt, r.id]);
  }

  async sendMessage(actor: Actor, otherUserId: string, body: string) {
    await this.requireMatched(actor, otherUserId);
    await this.moderation.assertCanPost(actor.userId);
    const held = await this.moderation.spamCheck(actor.userId, body, 'comment');
    const [m] = await this.db
      .insert(companionMessages)
      .values({ senderId: actor.userId, recipientId: otherUserId, body, status: held ? 'hidden' : 'published' })
      .returning();
    if (held) await this.moderation.systemReport('companion_message', m.id, actor.userId, null, held);
    else {
      const [me] = await this.db.select({ n: userProfiles.displayName }).from(userProfiles).where(eq(userProfiles.userId, actor.userId));
      await this.notifications.notify({
        userId: otherUserId,
        category: 'community',
        template: 'companion_message',
        title: `${me?.n ?? 'Someone'} sent you a message`,
        data: { type: 'companion_message', id: m.id, fromUserId: actor.userId },
      });
    }
    return { ...m, heldForReview: !!held };
  }

  // ------------------------------------------------------------------ reporting support (used by CommunityController's generic /v1/community/reports)

  /** Can `actor` see this companion target at all? Used so the shared report endpoint only lets you report what you can actually see. */
  async canSeeTarget(actor: Actor, type: 'companion_profile' | 'companion_message', id: string): Promise<boolean> {
    if (type === 'companion_profile') {
      return !!(await this.visibleProfile(actor.userId, id));
    }
    const [m] = await this.db.select().from(companionMessages).where(eq(companionMessages.id, id));
    return !!m && m.status !== 'deleted' && (m.senderId === actor.userId || m.recipientId === actor.userId);
  }
}
