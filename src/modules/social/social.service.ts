import { Inject, Injectable } from '@nestjs/common';
import { and, desc, eq, ilike, inArray, isNull, ne, notInArray, or, sql } from 'drizzle-orm';
import { Actor } from '../../common/auth-context';
import { escapeLike } from '../../common/dto';
import { badRequest, forbidden, notFound } from '../../common/errors';
import { CursorQuery, keyset, lim, pageOf } from '../../common/pagination';
import { PolicyService } from '../../common/policy.service';
import { Database, DB } from '../../db/db';
import { comments, posts, reactions, socialFollows, userBlocks, userPreferences, userProfiles } from '../../db/schema';
import { ModerationService } from '../moderation/moderation.service';

/**
 * LifeSocial (Phase 2), text-only MVP. Deliberately does NOT go through CommunityService: a
 * personal post has no group, no group-membership gate, and a different visibility model (follow
 * graph + care-circle isolation, not group membership). It reuses the shared `posts` / `comments` /
 * `reactions` tables (groupId null marks a personal post) and the generic ModerationService — the
 * same reuse pattern attachments.service.ts already uses for one table serving several domains.
 *
 * Photo uploads and 1:1 DM are deliberately out of scope until a media-scanning vendor is wired in
 * (blueprint Document 6: media scanning must be live from day one for any upload + messaging
 * surface between strangers) — the user chose "text-only first" for this phase.
 */
@Injectable()
export class SocialService {
  constructor(
    @Inject(DB) private readonly db: Database,
    private readonly policy: PolicyService,
    private readonly moderation: ModerationService,
  ) {}

  // ------------------------------------------------------------------ opt-in / profile

  private async requireOptedIn(userId: string) {
    const [p] = await this.db.select({ socialEnabled: userPreferences.socialEnabled }).from(userPreferences).where(eq(userPreferences.userId, userId));
    if (!p?.socialEnabled) throw forbidden('Turn on Discover in Settings to use LifeSocial', 'social_disabled');
  }

  /** Can `viewer` reach `targetUserId`'s social profile at all (existence + care-circle isolation + blocks)? */
  private async visibleProfile(viewerId: string, targetUserId: string) {
    const [t] = await this.db
      .select({
        userId: userProfiles.userId,
        displayName: userProfiles.displayName,
        avatarAttachmentId: userProfiles.avatarAttachmentId,
        bio: userProfiles.bio,
        socialVisibility: userProfiles.socialVisibility,
        hideFromCareCircle: userProfiles.hideFromCareCircle,
        socialEnabled: userPreferences.socialEnabled,
      })
      .from(userProfiles)
      .innerJoin(userPreferences, eq(userPreferences.userId, userProfiles.userId))
      .where(eq(userProfiles.userId, targetUserId));
    if (!t || !t.socialEnabled) return null;
    if (viewerId === targetUserId) return t;
    if (await this.policy.isBlockedEitherWay(viewerId, targetUserId)) return null;
    // Absolute by default, both ways: if either side is in the other's FamilyCare circle and hasn't
    // explicitly turned this off (PATCH /v1/social/me), neither can find or follow the other here.
    // No side-channel override — the only way out is the owner consciously flipping their own switch.
    if (t.hideFromCareCircle && (await this.policy.isInCareCircle(viewerId, targetUserId))) return null;
    return t;
  }

  async me(actor: Actor) {
    await this.requireOptedIn(actor.userId);
    return this.profileWithCounts(actor.userId);
  }

  async updateMe(actor: Actor, dto: { socialVisibility?: 'public' | 'followers_only'; hideFromCareCircle?: boolean }) {
    await this.requireOptedIn(actor.userId);
    const [u] = await this.db.update(userProfiles).set(dto).where(eq(userProfiles.userId, actor.userId)).returning();
    return u;
  }

  async profile(actor: Actor, userId: string) {
    await this.requireOptedIn(actor.userId);
    const t = await this.visibleProfile(actor.userId, userId);
    if (!t) throw notFound('Profile');
    return this.profileWithCounts(userId, actor.userId);
  }

  private async profileWithCounts(userId: string, viewerId: string = userId) {
    const [p] = await this.db
      .select({
        userId: userProfiles.userId,
        displayName: userProfiles.displayName,
        avatarAttachmentId: userProfiles.avatarAttachmentId,
        bio: userProfiles.bio,
        socialVisibility: userProfiles.socialVisibility,
        hideFromCareCircle: userProfiles.hideFromCareCircle,
      })
      .from(userProfiles)
      .where(eq(userProfiles.userId, userId));
    const [{ followers }] = await this.db.select({ followers: sql<number>`count(*)::int` }).from(socialFollows).where(eq(socialFollows.followeeId, userId));
    const [{ following }] = await this.db.select({ following: sql<number>`count(*)::int` }).from(socialFollows).where(eq(socialFollows.followerId, userId));
    const [iFollow] = await this.db.select().from(socialFollows).where(and(eq(socialFollows.followerId, viewerId), eq(socialFollows.followeeId, userId)));
    return { ...p, followerCount: followers, followingCount: following, youFollow: viewerId !== userId && !!iFollow, isSelf: viewerId === userId };
  }

  // ------------------------------------------------------------------ people search

  async search(actor: Actor, q: CursorQuery & { search?: string }) {
    await this.requireOptedIn(actor.userId);
    const limit = lim(q);
    const blocked = await this.policy.blockedIds(actor.userId);
    const rows = await this.db
      .select({ userId: userProfiles.userId, displayName: userProfiles.displayName, avatarAttachmentId: userProfiles.avatarAttachmentId, bio: userProfiles.bio, hideFromCareCircle: userProfiles.hideFromCareCircle })
      .from(userProfiles)
      .innerJoin(userPreferences, eq(userPreferences.userId, userProfiles.userId))
      .where(
        and(
          eq(userPreferences.socialEnabled, true),
          ne(userProfiles.userId, actor.userId),
          blocked.length ? notInArray(userProfiles.userId, blocked) : undefined,
          q.search ? ilike(userProfiles.displayName, `%${escapeLike(q.search)}%`) : undefined,
        ),
      )
      .orderBy(userProfiles.displayName)
      .limit(limit);
    // Same absolute rule as visibleProfile: a care-circle member who hasn't turned this off stays out of search.
    const out = [];
    for (const r of rows) {
      if (r.hideFromCareCircle && (await this.policy.isInCareCircle(actor.userId, r.userId))) continue;
      out.push(r);
    }
    return { items: out };
  }

  // ------------------------------------------------------------------ follow

  async follow(actor: Actor, targetUserId: string) {
    await this.requireOptedIn(actor.userId);
    if (targetUserId === actor.userId) throw badRequest('You cannot follow yourself', 'self_follow');
    const t = await this.visibleProfile(actor.userId, targetUserId);
    if (!t) throw notFound('Profile');
    await this.db.insert(socialFollows).values({ followerId: actor.userId, followeeId: targetUserId }).onConflictDoNothing();
    return { followeeId: targetUserId, following: true };
  }

  async unfollow(actor: Actor, targetUserId: string) {
    await this.db.delete(socialFollows).where(and(eq(socialFollows.followerId, actor.userId), eq(socialFollows.followeeId, targetUserId)));
  }

  async followers(actor: Actor, userId: string, q: CursorQuery) {
    await this.requireOptedIn(actor.userId);
    if (!(await this.visibleProfile(actor.userId, userId))) throw notFound('Profile');
    const limit = lim(q);
    const rows = await this.db
      .select({ userId: userProfiles.userId, displayName: userProfiles.displayName, avatarAttachmentId: userProfiles.avatarAttachmentId, createdAt: socialFollows.createdAt })
      .from(socialFollows)
      .innerJoin(userProfiles, eq(userProfiles.userId, socialFollows.followerId))
      .where(and(eq(socialFollows.followeeId, userId), keyset(socialFollows.createdAt, socialFollows.followerId, q.cursor)))
      .orderBy(desc(socialFollows.createdAt), desc(socialFollows.followerId))
      .limit(limit + 1);
    return pageOf(rows, limit, (r) => [r.createdAt, r.userId]);
  }

  async following(actor: Actor, userId: string, q: CursorQuery) {
    await this.requireOptedIn(actor.userId);
    if (!(await this.visibleProfile(actor.userId, userId))) throw notFound('Profile');
    const limit = lim(q);
    const rows = await this.db
      .select({ userId: userProfiles.userId, displayName: userProfiles.displayName, avatarAttachmentId: userProfiles.avatarAttachmentId, createdAt: socialFollows.createdAt })
      .from(socialFollows)
      .innerJoin(userProfiles, eq(userProfiles.userId, socialFollows.followeeId))
      .where(and(eq(socialFollows.followerId, userId), keyset(socialFollows.createdAt, socialFollows.followeeId, q.cursor)))
      .orderBy(desc(socialFollows.createdAt), desc(socialFollows.followeeId))
      .limit(limit + 1);
    return pageOf(rows, limit, (r) => [r.createdAt, r.userId]);
  }

  // ------------------------------------------------------------------ posts (text-only)

  private async withAuthors<T extends { authorId: string; id: string }>(actor: Actor, rows: T[]) {
    const authorIds = [...new Set(rows.map((r) => r.authorId))];
    const names = authorIds.length ? await this.db.select({ id: userProfiles.userId, n: userProfiles.displayName, a: userProfiles.avatarAttachmentId }).from(userProfiles).where(inArray(userProfiles.userId, authorIds)) : [];
    const ids = rows.map((r) => r.id);
    const mineReacted = ids.length ? await this.db.select({ postId: reactions.postId }).from(reactions).where(and(eq(reactions.userId, actor.userId), inArray(reactions.postId, ids))) : [];
    return rows.map((r) => ({
      ...r,
      author: { userId: r.authorId, displayName: names.find((n) => n.id === r.authorId)?.n ?? 'Member', avatarAttachmentId: names.find((n) => n.id === r.authorId)?.a ?? null },
      likedByMe: mineReacted.some((x) => x.postId === r.id),
    }));
  }

  private async loadPost(id: string) {
    const [p] = await this.db.select().from(posts).where(and(eq(posts.id, id), isNull(posts.groupId)));
    if (!p) throw notFound('Post');
    return p;
  }

  /** Can actor see this personal post at all (author, or a visible, non-deleted/removed post)? */
  private async postVisible(actor: Actor, p: typeof posts.$inferSelect) {
    if (p.authorId === actor.userId) return p.status !== 'deleted';
    if (p.status !== 'published') return false;
    return !!(await this.visibleProfile(actor.userId, p.authorId));
  }

  async createPost(actor: Actor, body: string) {
    await this.requireOptedIn(actor.userId);
    await this.moderation.assertCanPost(actor.userId);
    const held = await this.moderation.spamCheck(actor.userId, body, 'post');
    const [p] = await this.db
      .insert(posts)
      .values({ groupId: null, authorId: actor.userId, kind: 'text', body, status: held ? 'hidden' : 'published' })
      .returning();
    if (held) await this.moderation.systemReport('post', p.id, actor.userId, null, held);
    return { ...p, heldForReview: !!held };
  }

  async deletePost(actor: Actor, id: string) {
    const p = await this.loadPost(id);
    if (p.authorId !== actor.userId) throw notFound('Post');
    await this.db.update(posts).set({ status: 'deleted', body: '' }).where(eq(posts.id, id));
  }

  /** Reverse-chronological: my own posts plus everyone I follow, text-only, newest first. */
  async feed(actor: Actor, q: CursorQuery) {
    await this.requireOptedIn(actor.userId);
    const limit = lim(q);
    const blocked = await this.policy.blockedIds(actor.userId);
    const followees = this.db.select({ id: socialFollows.followeeId }).from(socialFollows).where(eq(socialFollows.followerId, actor.userId));
    const rows = await this.db
      .select()
      .from(posts)
      .where(
        and(
          isNull(posts.groupId),
          or(eq(posts.authorId, actor.userId), and(inArray(posts.authorId, followees), eq(posts.status, 'published'))),
          blocked.length ? notInArray(posts.authorId, blocked) : undefined,
          keyset(posts.createdAt, posts.id, q.cursor),
        ),
      )
      .orderBy(desc(posts.createdAt), desc(posts.id))
      .limit(limit + 1);
    const page = pageOf(rows, limit, (r) => [r.createdAt, r.id]);
    return { ...page, items: await this.withAuthors(actor, page.items) };
  }

  /** A specific person's own text posts, for their profile page. */
  async userPosts(actor: Actor, userId: string, q: CursorQuery) {
    await this.requireOptedIn(actor.userId);
    if (!(await this.visibleProfile(actor.userId, userId))) throw notFound('Profile');
    const limit = lim(q);
    const rows = await this.db
      .select()
      .from(posts)
      .where(and(isNull(posts.groupId), eq(posts.authorId, userId), actor.userId === userId ? undefined : eq(posts.status, 'published'), keyset(posts.createdAt, posts.id, q.cursor)))
      .orderBy(desc(posts.createdAt), desc(posts.id))
      .limit(limit + 1);
    const page = pageOf(rows, limit, (r) => [r.createdAt, r.id]);
    return { ...page, items: await this.withAuthors(actor, page.items) };
  }

  // ------------------------------------------------------------------ comments & likes (reuse shared tables)

  async comments(actor: Actor, postId: string, q: CursorQuery) {
    const p = await this.loadPost(postId);
    if (!(await this.postVisible(actor, p))) throw notFound('Post');
    const limit = lim(q);
    const blocked = await this.policy.blockedIds(actor.userId);
    const rows = await this.db
      .select({ id: comments.id, postId: comments.postId, authorId: comments.authorId, body: comments.body, status: comments.status, createdAt: comments.createdAt })
      .from(comments)
      .where(
        and(
          eq(comments.postId, postId),
          or(eq(comments.status, 'published'), and(eq(comments.status, 'hidden'), eq(comments.authorId, actor.userId))),
          blocked.length ? notInArray(comments.authorId, blocked) : undefined,
        ),
      )
      .orderBy(comments.createdAt)
      .limit(limit + 1);
    const page = pageOf(rows, limit, (r) => [r.createdAt, r.id]);
    return { ...page, items: await this.withAuthors(actor, page.items) };
  }

  async addComment(actor: Actor, postId: string, body: string) {
    const p = await this.loadPost(postId);
    if (p.status !== 'published' && p.authorId !== actor.userId) throw notFound('Post');
    if (!(await this.postVisible(actor, p))) throw notFound('Post');
    await this.moderation.assertCanPost(actor.userId);
    const held = await this.moderation.spamCheck(actor.userId, body, 'comment');
    const [c] = await this.db.insert(comments).values({ postId, authorId: actor.userId, body, status: held ? 'hidden' : 'published' }).returning();
    if (held) await this.moderation.systemReport('comment', c.id, actor.userId, null, held);
    else await this.db.update(posts).set({ commentCount: sql`${posts.commentCount} + 1` }).where(eq(posts.id, postId));
    return { ...c, heldForReview: !!held };
  }

  async like(actor: Actor, postId: string) {
    const p = await this.loadPost(postId);
    if (!(await this.postVisible(actor, p))) throw notFound('Post');
    const existing = await this.db.select().from(reactions).where(and(eq(reactions.postId, postId), eq(reactions.userId, actor.userId)));
    await this.db.insert(reactions).values({ postId, userId: actor.userId, kind: 'like' }).onConflictDoNothing();
    if (!existing.length) await this.db.update(posts).set({ reactionCount: sql`${posts.reactionCount} + 1` }).where(eq(posts.id, postId));
    return { postId, liked: true };
  }

  async unlike(actor: Actor, postId: string) {
    const res = await this.db.delete(reactions).where(and(eq(reactions.postId, postId), eq(reactions.userId, actor.userId))).returning();
    if (res.length) await this.db.update(posts).set({ reactionCount: sql`greatest(${posts.reactionCount} - 1, 0)` }).where(eq(posts.id, postId));
  }
}
