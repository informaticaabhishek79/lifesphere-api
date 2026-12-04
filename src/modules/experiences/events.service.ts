import { Inject, Injectable } from '@nestjs/common';
import { and, asc, desc, eq, inArray, notInArray, sql } from 'drizzle-orm';
import { Actor } from '../../common/auth-context';
import { forbidden, notFound } from '../../common/errors';
import { CursorQuery, keyset, lim, pageOf } from '../../common/pagination';
import { PolicyService } from '../../common/policy.service';
import { Database, DB } from '../../db/db';
import { eventRegistrations, events, userPreferences, userProfiles } from '../../db/schema';
import { ModerationService } from '../moderation/moderation.service';
import { NotificationsService } from '../notifications/notifications.service';

export type EventStatus = 'scheduled' | 'cancelled' | 'completed';

/**
 * LifeEvents (Phase 4) — create/RSVP local events with capacity + waitlist. See the doc comment on
 * src/db/schema/experiences.ts for the full scope rationale.
 */
@Injectable()
export class EventsService {
  constructor(
    @Inject(DB) private readonly db: Database,
    private readonly policy: PolicyService,
    private readonly moderation: ModerationService,
    private readonly notifications: NotificationsService,
  ) {}

  private async requireOptedIn(userId: string) {
    const [p] = await this.db.select({ socialEnabled: userPreferences.socialEnabled }).from(userPreferences).where(eq(userPreferences.userId, userId));
    if (!p?.socialEnabled) throw forbidden('Turn on Discover in Settings to use LifeEvents', 'social_disabled');
  }

  private async counts(eventId: string): Promise<{ registeredCount: number; waitlistedCount: number }> {
    const rows = await this.db
      .select({ status: eventRegistrations.status, n: sql<number>`count(*)::int` })
      .from(eventRegistrations)
      .where(eq(eventRegistrations.eventId, eventId))
      .groupBy(eventRegistrations.status);
    return {
      registeredCount: rows.find((r) => r.status === 'registered')?.n ?? 0,
      waitlistedCount: rows.find((r) => r.status === 'waitlisted')?.n ?? 0,
    };
  }

  async create(actor: Actor, dto: { title: string; description?: string; locationText: string; startAt: string; endAt?: string; capacity?: number; localityId?: string }) {
    await this.requireOptedIn(actor.userId);
    await this.moderation.assertCanPost(actor.userId);
    const [e] = await this.db
      .insert(events)
      .values({ organiserId: actor.userId, status: 'scheduled', ...dto, startAt: new Date(dto.startAt), endAt: dto.endAt ? new Date(dto.endAt) : undefined })
      .returning();
    return e;
  }

  async detail(actor: Actor, eventId: string) {
    await this.requireOptedIn(actor.userId);
    const [e] = await this.db.select().from(events).where(eq(events.id, eventId));
    if (!e) throw notFound('Event');
    if (await this.policy.isBlockedEitherWay(actor.userId, e.organiserId)) throw notFound('Event');
    const [mine] = await this.db.select({ status: eventRegistrations.status }).from(eventRegistrations).where(and(eq(eventRegistrations.eventId, eventId), eq(eventRegistrations.userId, actor.userId)));
    return { ...e, ...(await this.counts(eventId)), myStatus: mine?.status ?? 'none' };
  }

  async browse(actor: Actor, q: CursorQuery & { status?: EventStatus }) {
    await this.requireOptedIn(actor.userId);
    const limit = lim(q);
    const blocked = await this.policy.blockedIds(actor.userId);
    const rows = await this.db
      .select()
      .from(events)
      .where(
        and(
          q.status ? eq(events.status, q.status) : eq(events.status, 'scheduled'),
          blocked.length ? notInArray(events.organiserId, blocked) : undefined,
          keyset(events.startAt, events.id, q.cursor, 'asc'),
        ),
      )
      .orderBy(asc(events.startAt), asc(events.id))
      .limit(limit + 1);
    const page = pageOf(rows, limit, (r) => [r.startAt, r.id]);
    const countRows = page.items.length
      ? await this.db
          .select({ eventId: eventRegistrations.eventId, status: eventRegistrations.status, n: sql<number>`count(*)::int` })
          .from(eventRegistrations)
          .where(inArray(eventRegistrations.eventId, page.items.map((r) => r.id)))
          .groupBy(eventRegistrations.eventId, eventRegistrations.status)
      : [];
    const organiserIds = [...new Set(page.items.map((r) => r.organiserId))];
    const organisers = organiserIds.length ? await this.db.select({ id: userProfiles.userId, n: userProfiles.displayName, a: userProfiles.avatarAttachmentId }).from(userProfiles).where(inArray(userProfiles.userId, organiserIds)) : [];
    return {
      ...page,
      items: page.items.map((r) => ({
        ...r,
        registeredCount: countRows.find((c) => c.eventId === r.id && c.status === 'registered')?.n ?? 0,
        waitlistedCount: countRows.find((c) => c.eventId === r.id && c.status === 'waitlisted')?.n ?? 0,
        organiserName: organisers.find((o) => o.id === r.organiserId)?.n ?? 'Member',
        organiserAvatarAttachmentId: organisers.find((o) => o.id === r.organiserId)?.a ?? null,
      })),
    };
  }

  async myEvents(actor: Actor, q: CursorQuery) {
    await this.requireOptedIn(actor.userId);
    const limit = lim(q);
    const rows = await this.db
      .select({ event: events })
      .from(eventRegistrations)
      .innerJoin(events, eq(events.id, eventRegistrations.eventId))
      .where(and(eq(eventRegistrations.userId, actor.userId), inArray(eventRegistrations.status, ['registered', 'waitlisted']), keyset(events.startAt, events.id, q.cursor, 'asc')))
      .orderBy(asc(events.startAt), asc(events.id))
      .limit(limit + 1);
    return pageOf(
      rows.map((r) => r.event),
      limit,
      (r) => [r.startAt, r.id],
    );
  }

  /** RSVP: registers if there's room, otherwise waitlists. Idempotent for an already-active registration. */
  async register(actor: Actor, eventId: string) {
    await this.requireOptedIn(actor.userId);
    const [e] = await this.db.select().from(events).where(eq(events.id, eventId));
    if (!e || e.status !== 'scheduled') throw notFound('Event');
    if (await this.policy.isBlockedEitherWay(actor.userId, e.organiserId)) throw notFound('Event');

    return this.db.transaction(async (tx) => {
      const [existing] = await tx.select().from(eventRegistrations).where(and(eq(eventRegistrations.eventId, eventId), eq(eventRegistrations.userId, actor.userId)));
      if (existing?.status === 'registered' || existing?.status === 'waitlisted') return { status: existing.status };

      let status: 'registered' | 'waitlisted' = 'registered';
      if (e.capacity != null) {
        const [{ n }] = await tx
          .select({ n: sql<number>`count(*)::int` })
          .from(eventRegistrations)
          .where(and(eq(eventRegistrations.eventId, eventId), eq(eventRegistrations.status, 'registered')));
        if (n >= e.capacity) status = 'waitlisted';
      }

      if (existing) await tx.update(eventRegistrations).set({ status }).where(and(eq(eventRegistrations.eventId, eventId), eq(eventRegistrations.userId, actor.userId)));
      else await tx.insert(eventRegistrations).values({ eventId, userId: actor.userId, status });
      return { status };
    });
  }

  /** Cancels my own RSVP. If I was 'registered' and a capacity exists, promotes the earliest waitlisted registrant. */
  async cancelRegistration(actor: Actor, eventId: string) {
    const [e] = await this.db.select({ capacity: events.capacity }).from(events).where(eq(events.id, eventId));
    if (!e) throw notFound('Event');
    const [existing] = await this.db.select().from(eventRegistrations).where(and(eq(eventRegistrations.eventId, eventId), eq(eventRegistrations.userId, actor.userId)));
    if (!existing || existing.status === 'cancelled') return;

    await this.db.transaction(async (tx) => {
      await tx.update(eventRegistrations).set({ status: 'cancelled' }).where(and(eq(eventRegistrations.eventId, eventId), eq(eventRegistrations.userId, actor.userId)));
      if (existing.status !== 'registered') return;
      const [next] = await tx
        .select({ userId: eventRegistrations.userId })
        .from(eventRegistrations)
        .where(and(eq(eventRegistrations.eventId, eventId), eq(eventRegistrations.status, 'waitlisted')))
        .orderBy(asc(eventRegistrations.createdAt))
        .limit(1);
      if (!next) return;
      await tx.update(eventRegistrations).set({ status: 'registered' }).where(and(eq(eventRegistrations.eventId, eventId), eq(eventRegistrations.userId, next.userId)));
      await this.notifications.notify({ userId: next.userId, category: 'community', template: 'event_waitlist_promoted', title: "You're off the waitlist — you have a spot now", data: { type: 'event', id: eventId } });
    });
  }

  /** Organiser-only: cancel the event. Notifies everyone registered or waitlisted. */
  async cancel(actor: Actor, eventId: string) {
    const [e] = await this.db.select().from(events).where(eq(events.id, eventId));
    if (!e) throw notFound('Event');
    if (e.organiserId !== actor.userId) throw forbidden('Only the organiser can cancel this event', 'not_organiser');
    const attendees = await this.db
      .select({ userId: eventRegistrations.userId })
      .from(eventRegistrations)
      .where(and(eq(eventRegistrations.eventId, eventId), inArray(eventRegistrations.status, ['registered', 'waitlisted'])));
    await this.db.update(events).set({ status: 'cancelled' }).where(eq(events.id, eventId));
    for (const a of attendees) {
      await this.notifications.notify({ userId: a.userId, category: 'community', template: 'event_cancelled', title: `"${e.title}" was cancelled by the organiser`, data: { type: 'event', id: eventId } });
    }
  }

  async attendees(actor: Actor, eventId: string, q: CursorQuery) {
    await this.detail(actor, eventId); // throws 404 if not visible
    const limit = lim(q);
    const rows = await this.db
      .select({ userId: eventRegistrations.userId, status: eventRegistrations.status, createdAt: eventRegistrations.createdAt })
      .from(eventRegistrations)
      .where(and(eq(eventRegistrations.eventId, eventId), inArray(eventRegistrations.status, ['registered', 'waitlisted']), keyset(eventRegistrations.createdAt, eventRegistrations.userId, q.cursor)))
      .orderBy(desc(eventRegistrations.createdAt), desc(eventRegistrations.userId))
      .limit(limit + 1);
    const page = pageOf(rows, limit, (r) => [r.createdAt, r.userId]);
    const ids = page.items.map((r) => r.userId);
    const profiles = ids.length ? await this.db.select({ id: userProfiles.userId, n: userProfiles.displayName, a: userProfiles.avatarAttachmentId }).from(userProfiles).where(inArray(userProfiles.userId, ids)) : [];
    return { ...page, items: page.items.map((r) => ({ ...r, displayName: profiles.find((p) => p.id === r.userId)?.n ?? 'Member', avatarAttachmentId: profiles.find((p) => p.id === r.userId)?.a ?? null })) };
  }

  async canSeeTarget(actor: Actor, id: string): Promise<boolean> {
    try {
      await this.detail(actor, id);
      return true;
    } catch {
      return false;
    }
  }
}
