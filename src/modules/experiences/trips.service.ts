import { Inject, Injectable } from '@nestjs/common';
import { and, desc, eq, gte, inArray, ne, notInArray, sql } from 'drizzle-orm';
import { Actor } from '../../common/auth-context';
import { badRequest, forbidden, notFound } from '../../common/errors';
import { CursorQuery, keyset, lim, pageOf } from '../../common/pagination';
import { PolicyService } from '../../common/policy.service';
import { Database, DB } from '../../db/db';
import { tripParticipants, trips, userPreferences, userProfiles } from '../../db/schema';
import { ModerationService } from '../moderation/moderation.service';
import { NotificationsService } from '../notifications/notifications.service';

export type TripStatus = 'open' | 'closed' | 'cancelled' | 'completed';

/**
 * LifeExperiences (Phase 4) — travel-companion discovery and trip coordination. See the doc
 * comment on src/db/schema/experiences.ts for the full scope rationale (no booking/payments, no
 * waitlist, no trip-specific messaging in this phase — coordination happens outside the app for
 * now, same as blueprint Document 2's MVP column).
 */
@Injectable()
export class TripsService {
  constructor(
    @Inject(DB) private readonly db: Database,
    private readonly policy: PolicyService,
    private readonly moderation: ModerationService,
    private readonly notifications: NotificationsService,
  ) {}

  private async requireOptedIn(userId: string) {
    const [p] = await this.db.select({ socialEnabled: userPreferences.socialEnabled }).from(userPreferences).where(eq(userPreferences.userId, userId));
    if (!p?.socialEnabled) throw forbidden('Turn on Discover in Settings to use LifeExperiences', 'social_disabled');
  }

  private async participantCount(tripId: string): Promise<number> {
    const [row] = await this.db
      .select({ n: sql<number>`count(*)::int` })
      .from(tripParticipants)
      .where(and(eq(tripParticipants.tripId, tripId), eq(tripParticipants.status, 'joined')));
    return row?.n ?? 0;
  }

  async create(actor: Actor, dto: { title: string; description?: string; destination: string; startDate: string; endDate?: string; capacity?: number; localityId?: string }) {
    await this.requireOptedIn(actor.userId);
    await this.moderation.assertCanPost(actor.userId);
    return this.db.transaction(async (tx) => {
      const [t] = await tx
        .insert(trips)
        .values({ organiserId: actor.userId, status: 'open', ...dto })
        .returning();
      await tx.insert(tripParticipants).values({ tripId: t.id, userId: actor.userId, role: 'organiser', status: 'joined' });
      return t;
    });
  }

  /** Full detail, including live participant count — only for trips the actor is allowed to see (not blocked either way with the organiser). */
  async detail(actor: Actor, tripId: string) {
    await this.requireOptedIn(actor.userId);
    const [t] = await this.db.select().from(trips).where(eq(trips.id, tripId));
    if (!t) throw notFound('Trip');
    if (await this.policy.isBlockedEitherWay(actor.userId, t.organiserId)) throw notFound('Trip');
    const [mine] = await this.db.select({ status: tripParticipants.status }).from(tripParticipants).where(and(eq(tripParticipants.tripId, tripId), eq(tripParticipants.userId, actor.userId)));
    return { ...t, participantCount: await this.participantCount(tripId), myStatus: mine?.status ?? 'none' };
  }

  async browse(actor: Actor, q: CursorQuery & { status?: TripStatus }) {
    await this.requireOptedIn(actor.userId);
    const limit = lim(q);
    const blocked = await this.policy.blockedIds(actor.userId);
    const rows = await this.db
      .select()
      .from(trips)
      .where(
        and(
          q.status ? eq(trips.status, q.status) : eq(trips.status, 'open'),
          blocked.length ? notInArray(trips.organiserId, blocked) : undefined,
          keyset(trips.createdAt, trips.id, q.cursor),
        ),
      )
      .orderBy(desc(trips.createdAt), desc(trips.id))
      .limit(limit + 1);
    const page = pageOf(rows, limit, (r) => [r.createdAt, r.id]);
    const counts = page.items.length
      ? await this.db
          .select({ tripId: tripParticipants.tripId, n: sql<number>`count(*)::int` })
          .from(tripParticipants)
          .where(and(inArray(tripParticipants.tripId, page.items.map((r) => r.id)), eq(tripParticipants.status, 'joined')))
          .groupBy(tripParticipants.tripId)
      : [];
    const organiserIds = [...new Set(page.items.map((r) => r.organiserId))];
    const organisers = organiserIds.length ? await this.db.select({ id: userProfiles.userId, n: userProfiles.displayName, a: userProfiles.avatarAttachmentId }).from(userProfiles).where(inArray(userProfiles.userId, organiserIds)) : [];
    return {
      ...page,
      items: page.items.map((r) => ({
        ...r,
        participantCount: counts.find((c) => c.tripId === r.id)?.n ?? 0,
        organiserName: organisers.find((o) => o.id === r.organiserId)?.n ?? 'Member',
        organiserAvatarAttachmentId: organisers.find((o) => o.id === r.organiserId)?.a ?? null,
      })),
    };
  }

  async myTrips(actor: Actor, q: CursorQuery) {
    await this.requireOptedIn(actor.userId);
    const limit = lim(q);
    const rows = await this.db
      .select({ trip: trips })
      .from(tripParticipants)
      .innerJoin(trips, eq(trips.id, tripParticipants.tripId))
      .where(and(eq(tripParticipants.userId, actor.userId), eq(tripParticipants.status, 'joined'), keyset(trips.createdAt, trips.id, q.cursor)))
      .orderBy(desc(trips.createdAt), desc(trips.id))
      .limit(limit + 1);
    return pageOf(
      rows.map((r) => r.trip),
      limit,
      (r) => [r.createdAt, r.id],
    );
  }

  async join(actor: Actor, tripId: string) {
    await this.requireOptedIn(actor.userId);
    const [t] = await this.db.select().from(trips).where(eq(trips.id, tripId));
    if (!t || t.status !== 'open') throw notFound('Trip');
    if (await this.policy.isBlockedEitherWay(actor.userId, t.organiserId)) throw notFound('Trip');

    return this.db.transaction(async (tx) => {
      const [existing] = await tx.select().from(tripParticipants).where(and(eq(tripParticipants.tripId, tripId), eq(tripParticipants.userId, actor.userId)));
      if (existing?.status === 'joined') return { status: 'joined' as const };

      if (t.capacity != null) {
        const [{ n }] = await tx
          .select({ n: sql<number>`count(*)::int` })
          .from(tripParticipants)
          .where(and(eq(tripParticipants.tripId, tripId), eq(tripParticipants.status, 'joined')));
        if (n >= t.capacity) throw badRequest('This trip is full', 'trip_full');
      }

      if (existing) {
        await tx.update(tripParticipants).set({ status: 'joined' }).where(and(eq(tripParticipants.tripId, tripId), eq(tripParticipants.userId, actor.userId)));
      } else {
        await tx.insert(tripParticipants).values({ tripId, userId: actor.userId, role: 'participant', status: 'joined' });
      }
      return { status: 'joined' as const };
    });
  }

  async leave(actor: Actor, tripId: string) {
    const [t] = await this.db.select({ organiserId: trips.organiserId }).from(trips).where(eq(trips.id, tripId));
    if (!t) throw notFound('Trip');
    if (t.organiserId === actor.userId) throw badRequest('The organiser cannot leave their own trip — cancel it instead', 'organiser_cannot_leave');
    await this.db.update(tripParticipants).set({ status: 'left' }).where(and(eq(tripParticipants.tripId, tripId), eq(tripParticipants.userId, actor.userId)));
  }

  /** Organiser-only: cancel the trip. Notifies everyone who had joined. */
  async cancel(actor: Actor, tripId: string) {
    const [t] = await this.db.select().from(trips).where(eq(trips.id, tripId));
    if (!t) throw notFound('Trip');
    if (t.organiserId !== actor.userId) throw forbidden('Only the organiser can cancel this trip', 'not_organiser');
    const participants = await this.db
      .select({ userId: tripParticipants.userId })
      .from(tripParticipants)
      .where(and(eq(tripParticipants.tripId, tripId), eq(tripParticipants.status, 'joined'), ne(tripParticipants.userId, actor.userId)));
    await this.db.update(trips).set({ status: 'cancelled' }).where(eq(trips.id, tripId));
    for (const p of participants) {
      await this.notifications.notify({ userId: p.userId, category: 'community', template: 'trip_cancelled', title: `"${t.title}" was cancelled by the organiser`, data: { type: 'trip', id: tripId } });
    }
  }

  /** Participant list — visible to anyone who can see the trip (organiser + joined participants, newest first). */
  async participants(actor: Actor, tripId: string, q: CursorQuery) {
    await this.detail(actor, tripId); // throws 404 if not visible
    const limit = lim(q);
    const rows = await this.db
      .select({ userId: tripParticipants.userId, role: tripParticipants.role, joinedAt: tripParticipants.joinedAt })
      .from(tripParticipants)
      .where(and(eq(tripParticipants.tripId, tripId), eq(tripParticipants.status, 'joined'), keyset(tripParticipants.joinedAt, tripParticipants.userId, q.cursor)))
      .orderBy(desc(tripParticipants.joinedAt), desc(tripParticipants.userId))
      .limit(limit + 1);
    const page = pageOf(rows, limit, (r) => [r.joinedAt, r.userId]);
    const ids = page.items.map((r) => r.userId);
    const profiles = ids.length ? await this.db.select({ id: userProfiles.userId, n: userProfiles.displayName, a: userProfiles.avatarAttachmentId }).from(userProfiles).where(inArray(userProfiles.userId, ids)) : [];
    return { ...page, items: page.items.map((r) => ({ ...r, displayName: profiles.find((p) => p.id === r.userId)?.n ?? 'Member', avatarAttachmentId: profiles.find((p) => p.id === r.userId)?.a ?? null })) };
  }

  /** Used by the shared report endpoint so you can only report a trip you can actually see. */
  async canSeeTarget(actor: Actor, id: string): Promise<boolean> {
    try {
      await this.detail(actor, id);
      return true;
    } catch {
      return false;
    }
  }
}
