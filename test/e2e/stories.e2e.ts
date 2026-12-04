import { auth, boot, Ctx, shutdown, signup, TestUser } from '../helpers';

/**
 * LifeStories (Phase 5) — private-by-default journal entries, optionally shared with chosen
 * followers. Mirrors the isolation pattern of the other social-adjacent suites: sharing requires
 * the LifeSocial opt-in and an actual follow relationship, blocked users never gain access, and a
 * private entry stays invisible to everyone but its author regardless of any other state.
 */
describe('LifeStories: journal entries, follower-gated sharing, block isolation', () => {
  let ctx: Ctx;
  let alice: TestUser;
  let bob: TestUser;
  let carol: TestUser;
  let dave: TestUser; // never opted into Discover, never follows alice

  beforeAll(async () => {
    ctx = await boot();
    alice = await signup(ctx, 'Alice');
    bob = await signup(ctx, 'Bob');
    carol = await signup(ctx, 'Carol');
    dave = await signup(ctx, 'Dave (opted out)');
    for (const u of [alice, bob, carol]) await ctx.http.patch('/v1/me/preferences').set(auth(u)).send({ socialEnabled: true }).expect(200);
    // Bob follows Alice (so Alice can share with him); Carol never follows Alice.
    await ctx.http.post(`/v1/social/people/${alice.id}/follow`).set(auth(bob)).expect(200);
  });
  afterAll(() => shutdown(ctx));

  it('a private entry needs no opt-in at all and is invisible to everyone else', async () => {
    const res = await ctx.http.post('/v1/stories').set(auth(dave)).send({ title: 'Just for me', body: 'Nobody else will read this.', visibility: 'private' }).expect(201);
    const entryId = res.body.id;
    await ctx.http.get(`/v1/stories/${entryId}`).set(auth(dave)).expect(200);
    await ctx.http.get(`/v1/stories/${entryId}`).set(auth(alice)).expect(404);
  });

  it('sharing requires the Discover opt-in', async () => {
    await ctx.http.post('/v1/stories').set(auth(dave)).send({ body: 'Trying to share', visibility: 'shared', shareWithUserIds: [bob.id] }).expect(403);
  });

  it('sharing requires the target to actually be a follower', async () => {
    // Carol never followed Alice.
    await ctx.http.post('/v1/stories').set(auth(alice)).send({ body: 'For Bob only', visibility: 'shared', shareWithUserIds: [carol.id] }).expect(400);
  });

  let entryId: string;

  it('creating a shared entry notifies the chosen follower, who can then see it', async () => {
    const res = await ctx.http.post('/v1/stories').set(auth(alice)).send({ title: 'A good day', body: 'Went for a long walk and felt great.', visibility: 'shared', shareWithUserIds: [bob.id] }).expect(201);
    entryId = res.body.id;
    expect(res.body.shareCount).toBe(1);

    const detail = await ctx.http.get(`/v1/stories/${entryId}`).set(auth(bob)).expect(200);
    expect(detail.body.title).toBe('A good day');

    // Carol wasn't shared with, and isn't even a follower.
    await ctx.http.get(`/v1/stories/${entryId}`).set(auth(carol)).expect(404);

    const sharedWithBob = await ctx.http.get('/v1/stories/shared-with-me').set(auth(bob)).expect(200);
    expect(sharedWithBob.body.items.map((e: { id: string }) => e.id)).toContain(entryId);
  });

  it("only the author can see an entry's full share list", async () => {
    await ctx.http.get(`/v1/stories/${entryId}/shares`).set(auth(bob)).expect(404);
    const shares = await ctx.http.get(`/v1/stories/${entryId}/shares`).set(auth(alice)).expect(200);
    expect(shares.body.items.map((s: { userId: string }) => s.userId)).toEqual([bob.id]);
  });

  it('switching a shared entry back to private revokes every existing share', async () => {
    await ctx.http.patch(`/v1/stories/${entryId}`).set(auth(alice)).send({ visibility: 'private' }).expect(200);
    await ctx.http.get(`/v1/stories/${entryId}`).set(auth(bob)).expect(404);
    const shares = await ctx.http.get(`/v1/stories/${entryId}/shares`).set(auth(alice)).expect(200);
    expect(shares.body.items).toHaveLength(0);
  });

  it('cannot add shares to an entry that is not visibility: shared', async () => {
    await ctx.http.post(`/v1/stories/${entryId}/shares`).set(auth(alice)).send({ userIds: [bob.id] }).expect(400);
  });

  it('only the author can edit or delete an entry', async () => {
    await ctx.http.patch(`/v1/stories/${entryId}`).set(auth(bob)).send({ body: 'hijacked' }).expect(404);
    await ctx.http.delete(`/v1/stories/${entryId}`).set(auth(bob)).expect(404);
    await ctx.http.delete(`/v1/stories/${entryId}`).set(auth(alice)).expect(204);
    await ctx.http.get(`/v1/stories/${entryId}`).set(auth(alice)).expect(404);
  });

  it('a blocked follower loses access to entries shared with them', async () => {
    const res = await ctx.http.post('/v1/stories').set(auth(alice)).send({ body: 'Weekend plans', visibility: 'shared', shareWithUserIds: [bob.id] }).expect(201);
    const id = res.body.id;
    await ctx.http.get(`/v1/stories/${id}`).set(auth(bob)).expect(200);

    await ctx.http.put(`/v1/community/blocks/${bob.id}`).set(auth(alice)).expect(200);
    await ctx.http.get(`/v1/stories/${id}`).set(auth(bob)).expect(404);
  });

  it('reporting rejects self-reports and requires visibility', async () => {
    const res = await ctx.http.post('/v1/stories').set(auth(carol)).send({ title: 'Carols entry', body: 'Shared with no one, visible only to Carol.', visibility: 'private' }).expect(201);
    await ctx.http.post('/v1/stories/reports').set(auth(carol)).send({ targetId: res.body.id, reason: 'other' }).expect(400);
    // Alice can't see Carol's private entry at all, so her report is rejected as "not found" (can't probe existence).
    await ctx.http.post('/v1/stories/reports').set(auth(alice)).send({ targetId: res.body.id, reason: 'spam' }).expect(404);
  });
});
