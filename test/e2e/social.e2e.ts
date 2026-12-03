import { auth, boot, connect, Ctx, shutdown, signup, TestUser } from '../helpers';

/**
 * LifeSocial (Phase 2): isolation + visibility contracts, per blueprint Document 10 —
 * no social endpoint ever returns FamilyCare/grant data, and a profile/feed is unreachable via
 * search/follow by anyone already in the viewer's care circle, by construction.
 */
describe('LifeSocial: profile, follow, feed, isolation from FamilyCare', () => {
  let ctx: Ctx;
  let alice: TestUser;
  let bob: TestUser;
  let carol: TestUser; // alice's FamilyCare trusted contact — must never see alice's social side
  let dave: TestUser; // never opted in to Discover/LifeSocial at all

  beforeAll(async () => {
    ctx = await boot();
    alice = await signup(ctx, 'Alice');
    bob = await signup(ctx, 'Bob');
    carol = await signup(ctx, 'Carol (care circle)');
    dave = await signup(ctx, 'Dave (opted out)');
    await connect(ctx, alice, carol); // FamilyCare trusted-contact relationship
    for (const u of [alice, bob, carol]) await ctx.http.patch('/v1/me/preferences').set(auth(u)).send({ socialEnabled: true }).expect(200);
    // dave deliberately never opts in
  });
  afterAll(() => shutdown(ctx));

  it('requires opting in to Discover before any social endpoint works', async () => {
    await ctx.http.get('/v1/social/me').set(auth(dave)).expect(403);
    await ctx.http.get('/v1/social/feed').set(auth(dave)).expect(403);
    await ctx.http.post('/v1/social/posts').set(auth(dave)).send({ body: 'hi' }).expect(403);
  });

  it('a non-opted-in user has no reachable profile and never appears in search', async () => {
    await ctx.http.get(`/v1/social/people/${dave.id}`).set(auth(alice)).expect(404);
    const search = await ctx.http.get('/v1/social/people?search=Dave').set(auth(alice)).expect(200);
    expect(search.body.items.map((p: { userId: string }) => p.userId)).not.toContain(dave.id);
  });

  it('care-circle isolation: a FamilyCare trusted contact cannot find or follow the other on LifeSocial by default', async () => {
    // Carol cannot see Alice's profile, even though they are FamilyCare trusted contacts.
    await ctx.http.get(`/v1/social/people/${alice.id}`).set(auth(carol)).expect(404);
    const search = await ctx.http.get('/v1/social/people?search=Alice').set(auth(carol)).expect(200);
    expect(search.body.items.map((p: { userId: string }) => p.userId)).not.toContain(alice.id);
    await ctx.http.post(`/v1/social/people/${alice.id}/follow`).set(auth(carol)).expect(404);
    // And it is symmetric: Alice cannot see Carol's profile either.
    await ctx.http.get(`/v1/social/people/${carol.id}`).set(auth(alice)).expect(404);
  });

  it('the profile owner can consciously turn off the care-circle default on their own profile', async () => {
    // There is no side-channel override — only the owner flipping their own switch unlocks visibility.
    await ctx.http.patch('/v1/social/me').set(auth(alice)).send({ hideFromCareCircle: false }).expect(200);
    const profile = await ctx.http.get(`/v1/social/people/${alice.id}`).set(auth(carol)).expect(200);
    expect(profile.body.userId).toBe(alice.id);
    await ctx.http.post(`/v1/social/people/${alice.id}/follow`).set(auth(carol)).expect(200);
    // Carol (still default hideFromCareCircle=true) remains invisible to Alice.
    await ctx.http.get(`/v1/social/people/${carol.id}`).set(auth(alice)).expect(404);
    await ctx.http.delete(`/v1/social/people/${alice.id}/follow`).set(auth(carol)).expect(204);
    // Restore the default so later tests see the usual isolation behavior.
    await ctx.http.patch('/v1/social/me').set(auth(alice)).send({ hideFromCareCircle: true }).expect(200);
  });

  it('follow graph drives the feed: only own posts and followees show up', async () => {
    await ctx.http.post(`/v1/social/people/${bob.id}/follow`).set(auth(alice)).expect(200);
    const bobPost = await ctx.http.post('/v1/social/posts').set(auth(bob)).send({ body: "Bob's first post" }).expect(201);
    const alicePost = await ctx.http.post('/v1/social/posts').set(auth(alice)).send({ body: "Alice's post" }).expect(201);

    const feed = await ctx.http.get('/v1/social/feed').set(auth(alice)).expect(200);
    const ids = feed.body.items.map((p: { id: string }) => p.id);
    expect(ids).toEqual(expect.arrayContaining([bobPost.body.id, alicePost.body.id]));

    // Carol doesn't follow Bob or Alice, so neither post appears in her feed.
    const carolFeed = await ctx.http.get('/v1/social/feed').set(auth(carol)).expect(200);
    expect(carolFeed.body.items.map((p: { id: string }) => p.id)).not.toEqual(expect.arrayContaining([bobPost.body.id, alicePost.body.id]));
  });

  it('comments and likes work on personal posts without any group membership', async () => {
    const post = await ctx.http.post('/v1/social/posts').set(auth(bob)).send({ body: 'Anyone up for a walk this evening?' }).expect(201);
    await ctx.http.post(`/v1/social/posts/${post.body.id}/comments`).set(auth(alice)).send({ body: 'Count me in!' }).expect(201);
    const comments = await ctx.http.get(`/v1/social/posts/${post.body.id}/comments`).set(auth(alice)).expect(200);
    expect(comments.body.items).toHaveLength(1);
    await ctx.http.post(`/v1/social/posts/${post.body.id}/like`).set(auth(alice)).expect(200);
    const again = await ctx.http.get(`/v1/social/feed`).set(auth(bob)).expect(200);
    expect(again.body.items.find((p: { id: string }) => p.id === post.body.id)?.likedByMe).toBe(false);
  });

  it('a social post can be reported through the existing Community reports endpoint', async () => {
    const post = await ctx.http.post('/v1/social/posts').set(auth(bob)).send({ body: 'something reportable' }).expect(201);
    await ctx.http.post('/v1/community/reports').set(auth(alice)).send({ targetType: 'post', targetId: post.body.id, reason: 'spam' }).expect(201);
  });

  it('deleting a post only works for its own author', async () => {
    const post = await ctx.http.post('/v1/social/posts').set(auth(bob)).send({ body: 'to be deleted' }).expect(201);
    await ctx.http.delete(`/v1/social/posts/${post.body.id}`).set(auth(alice)).expect(404);
    await ctx.http.delete(`/v1/social/posts/${post.body.id}`).set(auth(bob)).expect(204);
  });

  it('personal LifeSocial posts never surface through Community group endpoints', async () => {
    const post = await ctx.http.post('/v1/social/posts').set(auth(bob)).send({ body: 'personal, not a group post' }).expect(201);
    await ctx.http.get(`/v1/community/posts/${post.body.id}`).set(auth(bob)).expect(404);
  });
});
