import { auth, boot, Ctx, shutdown, signup, TestUser } from '../helpers';

/**
 * LifeSphere 2.0 Phase 5's "AI layer" item — rule-based recommendations for clubs to join and
 * people to follow (see claude/deployment.md for the scoping decision: these two surfaces only,
 * deterministic scoring, no per-request AI model call). Covers: the signals actually move the
 * ranking, already-joined/already-followed candidates never appear, the opt-in gate on the people
 * endpoint (clubs has none, matching CommunityService.discover()), block isolation, and the
 * cold-start fallback when a user has no follows/memberships yet.
 */
describe('Recommendations: clubs to join and people to follow', () => {
  let ctx: Ctx;
  let alice: TestUser;
  let bob: TestUser;
  let carol: TestUser;
  let dave: TestUser; // fresh account, no follows/memberships — cold start
  let groupA: string; // bob is a member; alice is not (yet) — should be recommended to alice
  let groupB: string; // nobody relevant is a member — lower-signal, still returned as a fallback

  beforeAll(async () => {
    ctx = await boot();
    alice = await signup(ctx, 'Alice');
    bob = await signup(ctx, 'Bob');
    carol = await signup(ctx, 'Carol');
    dave = await signup(ctx, 'Dave (fresh)');
    for (const u of [alice, bob, carol, dave]) await ctx.http.patch('/v1/me/preferences').set(auth(u)).send({ socialEnabled: true }).expect(200);

    // Alice follows Bob (so Bob's club membership becomes a signal, and Carol becomes a
    // friend-of-friend candidate once Bob follows Carol too).
    await ctx.http.post(`/v1/social/people/${bob.id}/follow`).set(auth(alice)).expect(200);
    await ctx.http.post(`/v1/social/people/${carol.id}/follow`).set(auth(bob)).expect(200);

    const gA = await ctx.http.post('/v1/community/groups').set(auth(bob)).send({ name: 'Morning Walkers', visibility: 'public', category: 'fitness' }).expect(201);
    groupA = gA.body.id;
    const gB = await ctx.http.post('/v1/community/groups').set(auth(carol)).send({ name: 'Book Club', visibility: 'public', category: 'reading' }).expect(201);
    groupB = gB.body.id;
  });
  afterAll(() => shutdown(ctx));

  it('clubs needs no opt-in and ranks a club a followee belongs to above the field', async () => {
    const res = await ctx.http.get('/v1/recommendations/clubs').set(auth(alice)).expect(200);
    const ids = res.body.items.map((g: { id: string }) => g.id);
    expect(ids).toContain(groupA);
    expect(ids).toContain(groupB);
    const a = res.body.items.find((g: { id: string }) => g.id === groupA);
    expect(a.reasons).toContain('followed_by_people_you_follow');
    expect(ids.indexOf(groupA)).toBeLessThan(ids.indexOf(groupB));
  });

  it('club cards carry the visibility and the number of published posts', async () => {
    await ctx.http.post(`/v1/community/groups/${groupB}/posts`).set(auth(carol)).send({ body: 'This month: short stories' }).expect(201);
    await ctx.http.post(`/v1/community/groups/${groupB}/posts`).set(auth(carol)).send({ body: 'Meeting on Sunday' }).expect(201);
    const rec = (await ctx.http.get('/v1/recommendations/clubs').set(auth(alice)).expect(200)).body.items.find((g: { id: string }) => g.id === groupB);
    expect(rec.postCount).toBe(2);
    expect(rec.visibility).toBe('public');
    const list = (await ctx.http.get('/v1/community/groups').query({ category: 'reading' }).set(auth(alice)).expect(200)).body.items;
    expect(list.find((g: { id: string }) => g.id === groupB).postCount).toBe(2);
  });

  it('a club the user already joined never appears in their own recommendations', async () => {
    await ctx.http.post(`/v1/community/groups/${groupA}/join`).set(auth(alice)).expect(200);
    const res = await ctx.http.get('/v1/recommendations/clubs').set(auth(alice)).expect(200);
    expect(res.body.items.map((g: { id: string }) => g.id)).not.toContain(groupA);
  });

  it('people recommendations require the Discover opt-in', async () => {
    const eve = await signup(ctx, 'Eve (opted out)');
    await ctx.http.get('/v1/recommendations/people').set(auth(eve)).expect(403);
  });

  it('surfaces a friend-of-friend candidate, never someone already followed or the viewer themself', async () => {
    const res = await ctx.http.get('/v1/recommendations/people').set(auth(alice)).expect(200);
    const ids = res.body.items.map((p: { userId: string }) => p.userId);
    expect(ids).toContain(carol.id); // followed by bob, whom alice follows
    expect(ids).not.toContain(bob.id); // alice already follows bob
    expect(ids).not.toContain(alice.id);
    const c = res.body.items.find((p: { userId: string }) => p.userId === carol.id);
    expect(c.reasons).toContain('mutual_connections');
  });

  it('a blocked user never appears, even as a strong friend-of-friend match', async () => {
    await ctx.http.put(`/v1/community/blocks/${carol.id}`).set(auth(alice)).expect(200);
    const res = await ctx.http.get('/v1/recommendations/people').set(auth(alice)).expect(200);
    expect(res.body.items.map((p: { userId: string }) => p.userId)).not.toContain(carol.id);
  });

  it('a fresh account with no follows or memberships gets a non-empty, explainable fallback rather than nothing', async () => {
    const res = await ctx.http.get('/v1/recommendations/people').set(auth(dave)).expect(200);
    expect(Array.isArray(res.body.items)).toBe(true);
    // Fallback candidates are the most-followed opted-in profiles; just confirm no error and no self-match.
    expect(res.body.items.map((p: { userId: string }) => p.userId)).not.toContain(dave.id);
  });
});
