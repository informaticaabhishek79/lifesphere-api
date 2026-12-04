import { Inject, Injectable } from '@nestjs/common';
import { and, desc, eq, inArray, notInArray } from 'drizzle-orm';
import { Actor } from '../../common/auth-context';
import { badRequest, forbidden, notFound } from '../../common/errors';
import { CursorQuery, keyset, lim, pageOf } from '../../common/pagination';
import { PolicyService } from '../../common/policy.service';
import { Database, DB } from '../../db/db';
import { socialFollows, storyEntries, storyEntryShares, userPreferences, userProfiles } from '../../db/schema';
import { ModerationService } from '../moderation/moderation.service';
import { NotificationsService } from '../notifications/notifications.service';

export type StoryEntryVisibility = 'private' | 'shared';

/**
 * LifeStories (Phase 5). See the doc comment on src/db/schema/stories.ts for the full scope
 * rationale (text-only, photo albums deferred until media scanning is wired in; sharing requires
 * the LifeSocial follow graph).
 */
@Injectable()
export class StoriesService {
  constructor(
    @Inject(DB) private readonly db: Database,
    private readonly policy: PolicyService,
    private readonly moderation: ModerationService,
    private readonly notifications: NotificationsService,
  ) {}

  private async requireOptedIn(userId: string) {
    const [p] = await this.db.select({ socialEnabled: userPreferences.socialEnabled }).from(userPreferences).where(eq(userPreferences.userId, userId));
    if (!p?.socialEnabled) throw forbidden('Turn on Discover in Settings to share entries with followers', 'social_disabled');
  }

  /** `userIds` must all be current followers of `authorId` (the author's actual audience) and not blocked either way. */
  private async validateShareTargets(authorId: string, userIds: string[]) {
    const ids = [...new Set(userIds)].filter((id) => id !== authorId);
    if (!ids.length) return [];
    const followers = await this.db.select({ id: socialFollows.followerId }).from(socialFollows).where(and(eq(socialFollows.followeeId, authorId), inArray(socialFollows.followerId, ids)));
    const followerIds = new Set(followers.map((f) => f.id));
    for (const uid of ids) {
      if (!followerIds.has(uid)) throw badRequest('You can only share entries with people who follow you', 'not_a_follower');
      if (await this.policy.isBlockedEitherWay(authorId, uid)) throw badRequest('You can only share entries with people who follow you', 'not_a_follower');
    }
    return ids;
  }

  async create(actor: Actor, dto: { title?: string; body: string; visibility: StoryEntryVisibility; shareWithUserIds?: string[] }) {
    const shareWith = dto.visibility === 'shared' ? await (async () => {
      await this.requireOptedIn(actor.userId);
      await this.moderation.assertCanPost(actor.userId);
      return this.validateShareTargets(actor.userId, dto.shareWithUserIds ?? []);
    })() : [];
    return this.db.transaction(async (tx) => {
      const [entry] = await tx.insert(storyEntries).values({ authorId: actor.userId, title: dto.title, body: dto.body, visibility: dto.visibility }).returning();
      if (shareWith.length) await tx.insert(storyEntryShares).values(shareWith.map((userId) => ({ entryId: entry.id, userId })));
      for (const userId of shareWith) {
        await this.notifications.notify({ userId, category: 'community', template: 'story_shared', title: 'Someone shared a journal entry with you', data: { type: 'story_entry', id: entry.id } }, tx);
      }
      return { ...entry, shareCount: shareWith.length };
    });
  }

  /** Full detail — the author always sees their own; anyone else only if the entry is shared with them and neither side has blocked the other. */
  async detail(actor: Actor, entryId: string) {
    const [e] = await this.db.select().from(storyEntries).where(eq(storyEntries.id, entryId));
    if (!e) throw notFound('Entry');
    if (e.authorId === actor.userId) return e;
    if (e.visibility !== 'shared') throw notFound('Entry');
    if (await this.policy.isBlockedEitherWay(actor.userId, e.authorId)) throw notFound('Entry');
    const [shared] = await this.db.select().from(storyEntryShares).where(and(eq(storyEntryShares.entryId, entryId), eq(storyEntryShares.userId, actor.userId)));
    if (!shared) throw notFound('Entry');
    return e;
  }

  async myEntries(actor: Actor, q: CursorQuery) {
    const limit = lim(q);
    const rows = await this.db
      .select()
      .from(storyEntries)
      .where(and(eq(storyEntries.authorId, actor.userId), keyset(storyEntries.createdAt, storyEntries.id, q.cursor)))
      .orderBy(desc(storyEntries.createdAt), desc(storyEntries.id))
      .limit(limit + 1);
    return pageOf(rows, limit, (r) => [r.createdAt, r.id]);
  }

  async sharedWithMe(actor: Actor, q: CursorQuery) {
    const limit = lim(q);
    const blocked = await this.policy.blockedIds(actor.userId);
    const rows = await this.db
      .select({ entry: storyEntries, sharedAt: storyEntryShares.createdAt })
      .from(storyEntryShares)
      .innerJoin(storyEntries, eq(storyEntries.id, storyEntryShares.entryId))
      .where(
        and(
          eq(storyEntryShares.userId, actor.userId),
          eq(storyEntries.visibility, 'shared'),
          blocked.length ? notInArray(storyEntries.authorId, blocked) : undefined,
          keyset(storyEntryShares.createdAt, storyEntryShares.entryId, q.cursor),
        ),
      )
      .orderBy(desc(storyEntryShares.createdAt), desc(storyEntryShares.entryId))
      .limit(limit + 1);
    const page = pageOf(rows, limit, (r) => [r.sharedAt, r.entry.id]);
    const authorIds = [...new Set(page.items.map((r) => r.entry.authorId))];
    const authors = authorIds.length ? await this.db.select({ id: userProfiles.userId, n: userProfiles.displayName, a: userProfiles.avatarAttachmentId }).from(userProfiles).where(inArray(userProfiles.userId, authorIds)) : [];
    return { ...page, items: page.items.map((r) => ({ ...r.entry, authorName: authors.find((a) => a.id === r.entry.authorId)?.n ?? 'Member', authorAvatarAttachmentId: authors.find((a) => a.id === r.entry.authorId)?.a ?? null })) };
  }

  async update(actor: Actor, entryId: string, dto: { title?: string; body?: string; visibility?: StoryEntryVisibility }) {
    const [e] = await this.db.select().from(storyEntries).where(eq(storyEntries.id, entryId));
    if (!e || e.authorId !== actor.userId) throw notFound('Entry');
    return this.db.transaction(async (tx) => {
      const [updated] = await tx
        .update(storyEntries)
        .set({ title: dto.title, body: dto.body, visibility: dto.visibility, editedAt: new Date() })
        .where(eq(storyEntries.id, entryId))
        .returning();
      // Switching back to private revokes every existing share — a shared entry's visibility is
      // only ever extended by the author explicitly adding people, never implicitly kept around.
      if (dto.visibility === 'private' && e.visibility === 'shared') await tx.delete(storyEntryShares).where(eq(storyEntryShares.entryId, entryId));
      return updated;
    });
  }

  async remove(actor: Actor, entryId: string) {
    const [e] = await this.db.select({ authorId: storyEntries.authorId }).from(storyEntries).where(eq(storyEntries.id, entryId));
    if (!e || e.authorId !== actor.userId) throw notFound('Entry');
    await this.db.delete(storyEntries).where(eq(storyEntries.id, entryId));
  }

  /** Add one or more followers to an already-shared entry's audience. The entry must already be `visibility: 'shared'` (set via update() first). */
  async addShares(actor: Actor, entryId: string, userIds: string[]) {
    const [e] = await this.db.select().from(storyEntries).where(eq(storyEntries.id, entryId));
    if (!e || e.authorId !== actor.userId) throw notFound('Entry');
    if (e.visibility !== 'shared') throw badRequest('Set this entry to "shared" before adding people to it', 'entry_not_shared');
    await this.requireOptedIn(actor.userId);
    const toAdd = await this.validateShareTargets(actor.userId, userIds);
    if (!toAdd.length) return { added: 0 };
    const existing = await this.db.select({ userId: storyEntryShares.userId }).from(storyEntryShares).where(and(eq(storyEntryShares.entryId, entryId), inArray(storyEntryShares.userId, toAdd)));
    const existingIds = new Set(existing.map((r) => r.userId));
    const fresh = toAdd.filter((id) => !existingIds.has(id));
    if (fresh.length) {
      await this.db.insert(storyEntryShares).values(fresh.map((userId) => ({ entryId, userId })));
      for (const userId of fresh) {
        await this.notifications.notify({ userId, category: 'community', template: 'story_shared', title: 'Someone shared a journal entry with you', data: { type: 'story_entry', id: entryId } });
      }
    }
    return { added: fresh.length };
  }

  async removeShare(actor: Actor, entryId: string, userId: string) {
    const [e] = await this.db.select({ authorId: storyEntries.authorId }).from(storyEntries).where(eq(storyEntries.id, entryId));
    if (!e || e.authorId !== actor.userId) throw notFound('Entry');
    await this.db.delete(storyEntryShares).where(and(eq(storyEntryShares.entryId, entryId), eq(storyEntryShares.userId, userId)));
  }

  /** Author-only: who this entry is currently shared with. */
  async shares(actor: Actor, entryId: string, q: CursorQuery) {
    const [e] = await this.db.select({ authorId: storyEntries.authorId }).from(storyEntries).where(eq(storyEntries.id, entryId));
    if (!e || e.authorId !== actor.userId) throw notFound('Entry');
    const limit = lim(q);
    const rows = await this.db
      .select({ userId: storyEntryShares.userId, sharedAt: storyEntryShares.createdAt })
      .from(storyEntryShares)
      .where(and(eq(storyEntryShares.entryId, entryId), keyset(storyEntryShares.createdAt, storyEntryShares.userId, q.cursor)))
      .orderBy(desc(storyEntryShares.createdAt), desc(storyEntryShares.userId))
      .limit(limit + 1);
    const page = pageOf(rows, limit, (r) => [r.sharedAt, r.userId]);
    const ids = page.items.map((r) => r.userId);
    const profiles = ids.length ? await this.db.select({ id: userProfiles.userId, n: userProfiles.displayName, a: userProfiles.avatarAttachmentId }).from(userProfiles).where(inArray(userProfiles.userId, ids)) : [];
    return { ...page, items: page.items.map((r) => ({ ...r, displayName: profiles.find((p) => p.id === r.userId)?.n ?? 'Member', avatarAttachmentId: profiles.find((p) => p.id === r.userId)?.a ?? null })) };
  }

  /** Used by the shared report endpoint so you can only report an entry you can actually see. */
  async canSeeTarget(actor: Actor, id: string): Promise<boolean> {
    try {
      await this.detail(actor, id);
      return true;
    } catch {
      return false;
    }
  }
}
