import { Inject, Injectable } from '@nestjs/common';
import { and, eq, inArray, ne, notInArray, sql } from 'drizzle-orm';
import { Actor } from '../../common/auth-context';
import { forbidden } from '../../common/errors';
import { PolicyService } from '../../common/policy.service';
import { Database, DB } from '../../db/db';
import { communityGroups, groupMemberships, posts, socialFollows, userPreferences, userProfiles } from '../../db/schema';

/**
 * LifeSphere 2.0 Phase 5, the "AI layer" item — scoped (per an explicit scoping discussion) to two
 * surfaces: clubs to join and people to follow. Deliberately rule-based rather than model-backed:
 * deterministic, free, fully explainable, and matches the "no dedicated ML infra, solo founder"
 * reality already established for the rest of this project (see the blueprint's own Document 9
 * estimate and the companions-matching precedent, which chose simple browse over algorithmic
 * ranking for the same reason). Every candidate list is capped to a bounded scan size — this is a
 * snapshot computed per request, not a persisted/background job, since the input tables here are
 * small enough (pilot-city scale) for that to be cheap.
 */

const CANDIDATE_SCAN_LIMIT = 300;

export interface ClubRecommendation {
  id: string;
  name: string;
  slug: string;
  description: string | null;
  category: string | null;
  visibility: 'public' | 'private' | 'invite_only';
  memberCount: number;
  postCount: number;
  score: number;
  reasons: ('followed_by_people_you_follow' | 'similar_interest' | 'near_you' | 'popular')[];
}

export interface PersonRecommendation {
  userId: string;
  displayName: string;
  avatarAttachmentId: string | null;
  bio: string | null;
  followerCount: number;
  score: number;
  reasons: ('mutual_connections' | 'shared_club' | 'popular')[];
}

function clampLimit(limit: unknown, fallback = 10, max = 25): number {
  const n = typeof limit === 'number' ? limit : Number(limit);
  if (!Number.isFinite(n) || n < 1) return fallback;
  return Math.min(Math.floor(n), max);
}

@Injectable()
export class RecommendationsService {
  constructor(
    @Inject(DB) private readonly db: Database,
    private readonly policy: PolicyService,
  ) {}

  // ------------------------------------------------------------------ clubs to join

  /** No opt-in gate — matches CommunityService.discover(), which clubs/LifeClubs has never required one for. */
  async clubs(actor: Actor, limit?: number): Promise<{ items: ClubRecommendation[] }> {
    const take = clampLimit(limit);

    const myMemberships = await this.db
      .select({ groupId: groupMemberships.groupId, category: communityGroups.category })
      .from(groupMemberships)
      .innerJoin(communityGroups, eq(communityGroups.id, groupMemberships.groupId))
      .where(and(eq(groupMemberships.userId, actor.userId), eq(groupMemberships.status, 'active')));
    const myGroupIds = myMemberships.map((m) => m.groupId);
    const myCategories = new Set(myMemberships.map((m) => m.category).filter((c): c is string => !!c));

    const [profile] = await this.db.select({ localityId: userProfiles.localityId }).from(userProfiles).where(eq(userProfiles.userId, actor.userId));
    const myLocalityId = profile?.localityId ?? null;

    const followeeRows = await this.db.select({ id: socialFollows.followeeId }).from(socialFollows).where(eq(socialFollows.followerId, actor.userId));
    const followeeIds = followeeRows.map((r) => r.id);

    const candidates = await this.db
      .select({
        id: communityGroups.id,
        name: communityGroups.name,
        slug: communityGroups.slug,
        description: communityGroups.description,
        category: communityGroups.category,
        visibility: communityGroups.visibility,
        localityId: communityGroups.localityId,
        memberCount: communityGroups.memberCount,
        createdAt: communityGroups.createdAt,
      })
      .from(communityGroups)
      .where(
        and(
          eq(communityGroups.status, 'active'),
          ne(communityGroups.visibility, 'invite_only'),
          myGroupIds.length ? notInArray(communityGroups.id, myGroupIds) : undefined,
        ),
      )
      .orderBy(sql`${communityGroups.memberCount} desc`)
      .limit(CANDIDATE_SCAN_LIMIT);
    if (!candidates.length) return { items: [] };

    const followeeMemberCounts = new Map<string, number>();
    if (followeeIds.length) {
      const rows = await this.db
        .select({ groupId: groupMemberships.groupId, n: sql<number>`count(*)::int` })
        .from(groupMemberships)
        .where(
          and(
            inArray(
              groupMemberships.groupId,
              candidates.map((c) => c.id),
            ),
            inArray(groupMemberships.userId, followeeIds),
            eq(groupMemberships.status, 'active'),
          ),
        )
        .groupBy(groupMemberships.groupId);
      for (const r of rows) followeeMemberCounts.set(r.groupId, r.n);
    }

    const scored = candidates.map((g) => {
      const followeeOverlap = followeeMemberCounts.get(g.id) ?? 0;
      const categoryMatch = !!g.category && myCategories.has(g.category);
      const localityMatch = !!myLocalityId && g.localityId === myLocalityId;
      const score = followeeOverlap * 3 + (categoryMatch ? 2 : 0) + (localityMatch ? 1 : 0);
      const reasons: ClubRecommendation['reasons'] = [];
      if (followeeOverlap > 0) reasons.push('followed_by_people_you_follow');
      if (categoryMatch) reasons.push('similar_interest');
      if (localityMatch) reasons.push('near_you');
      if (!reasons.length) reasons.push('popular');
      return { ...g, score, reasons };
    });

    scored.sort((a, b) => b.score - a.score || b.memberCount - a.memberCount || b.createdAt.getTime() - a.createdAt.getTime());
    const top = scored.slice(0, take);
    const postCounts = new Map<string, number>();
    if (top.length) {
      const rows = await this.db
        .select({ groupId: posts.groupId, n: sql<number>`count(*)::int` })
        .from(posts)
        .where(and(inArray(posts.groupId, top.map((g) => g.id)), eq(posts.status, 'published')))
        .groupBy(posts.groupId);
      for (const r of rows) if (r.groupId) postCounts.set(r.groupId, r.n);
    }
    return { items: top.map(({ createdAt: _createdAt, localityId: _localityId, ...rest }) => ({ ...rest, postCount: postCounts.get(rest.id) ?? 0 })) };
  }

  // ------------------------------------------------------------------ people to follow

  /** LifeSocial surface — requires the same socialEnabled opt-in as the rest of SocialService. */
  async people(actor: Actor, limit?: number): Promise<{ items: PersonRecommendation[] }> {
    const [pref] = await this.db.select({ socialEnabled: userPreferences.socialEnabled }).from(userPreferences).where(eq(userPreferences.userId, actor.userId));
    if (!pref?.socialEnabled) throw forbidden('Turn on Discover in Settings to use LifeSocial', 'social_disabled');
    const take = clampLimit(limit);

    const blocked = await this.policy.blockedIds(actor.userId);
    const followeeRows = await this.db.select({ id: socialFollows.followeeId }).from(socialFollows).where(eq(socialFollows.followerId, actor.userId));
    const followeeIds = followeeRows.map((r) => r.id);
    const excluded = new Set([actor.userId, ...followeeIds, ...blocked]);

    const myGroupRows = await this.db
      .select({ groupId: groupMemberships.groupId })
      .from(groupMemberships)
      .where(and(eq(groupMemberships.userId, actor.userId), eq(groupMemberships.status, 'active')));
    const myGroupIds = myGroupRows.map((r) => r.groupId);

    // friend-of-friend: people followed by people I follow
    const fofCount = new Map<string, number>();
    if (followeeIds.length) {
      const rows = await this.db
        .select({ id: socialFollows.followeeId, n: sql<number>`count(*)::int` })
        .from(socialFollows)
        .where(inArray(socialFollows.followerId, followeeIds))
        .groupBy(socialFollows.followeeId);
      for (const r of rows) if (!excluded.has(r.id)) fofCount.set(r.id, r.n);
    }

    // shared club co-membership
    const coMemberCount = new Map<string, number>();
    if (myGroupIds.length) {
      const rows = await this.db
        .select({ userId: groupMemberships.userId, n: sql<number>`count(*)::int` })
        .from(groupMemberships)
        .where(and(inArray(groupMemberships.groupId, myGroupIds), eq(groupMemberships.status, 'active')))
        .groupBy(groupMemberships.userId);
      for (const r of rows) if (!excluded.has(r.userId)) coMemberCount.set(r.userId, r.n);
    }

    let candidateIds = [...new Set([...fofCount.keys(), ...coMemberCount.keys()])];

    // Cold start: a new account with no follows/club overlap yet gets the most-followed opted-in
    // profiles instead of an empty list, same "give something rather than nothing" idea as
    // CommunityService.discover() always returning all active groups.
    let popularFallback = false;
    if (!candidateIds.length) {
      popularFallback = true;
      const rows = await this.db
        .select({ id: socialFollows.followeeId, n: sql<number>`count(*)::int` })
        .from(socialFollows)
        .groupBy(socialFollows.followeeId)
        .orderBy(sql`count(*) desc`)
        .limit(CANDIDATE_SCAN_LIMIT);
      candidateIds = rows.map((r) => r.id).filter((id) => !excluded.has(id));
    }
    if (!candidateIds.length) return { items: [] };

    const profiles = await this.db
      .select({
        userId: userProfiles.userId,
        displayName: userProfiles.displayName,
        avatarAttachmentId: userProfiles.avatarAttachmentId,
        bio: userProfiles.bio,
        hideFromCareCircle: userProfiles.hideFromCareCircle,
        socialEnabled: userPreferences.socialEnabled,
      })
      .from(userProfiles)
      .innerJoin(userPreferences, eq(userPreferences.userId, userProfiles.userId))
      .where(inArray(userProfiles.userId, candidateIds));

    const followerCounts = new Map<string, number>();
    const countRows = await this.db
      .select({ id: socialFollows.followeeId, n: sql<number>`count(*)::int` })
      .from(socialFollows)
      .where(inArray(socialFollows.followeeId, candidateIds))
      .groupBy(socialFollows.followeeId);
    for (const r of countRows) followerCounts.set(r.id, r.n);

    const scored: PersonRecommendation[] = [];
    for (const p of profiles) {
      if (!p.socialEnabled) continue;
      // Same absolute isolation rule SocialService applies everywhere else: a care-circle member
      // who hasn't explicitly turned this off never surfaces here, regardless of other signals.
      if (p.hideFromCareCircle && (await this.policy.isInCareCircle(actor.userId, p.userId))) continue;
      const fof = fofCount.get(p.userId) ?? 0;
      const coMember = coMemberCount.get(p.userId) ?? 0;
      const score = fof * 3 + coMember * 2;
      const reasons: PersonRecommendation['reasons'] = [];
      if (fof > 0) reasons.push('mutual_connections');
      if (coMember > 0) reasons.push('shared_club');
      if (popularFallback && !reasons.length) reasons.push('popular');
      scored.push({ userId: p.userId, displayName: p.displayName, avatarAttachmentId: p.avatarAttachmentId, bio: p.bio, followerCount: followerCounts.get(p.userId) ?? 0, score, reasons });
    }

    scored.sort((a, b) => b.score - a.score || b.followerCount - a.followerCount);
    return { items: scored.slice(0, take) };
  }
}
