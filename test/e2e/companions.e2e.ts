import { auth, boot, connect, Ctx, shutdown, signup, TestUser } from '../helpers';

/**
 * LifeCompanions (Phase 3), friendship/activity-only MVP — isolation + contract tests, per
 * blueprint Document 10. Mirrors social.e2e.ts's isolation suite: no companion endpoint ever
 * returns FamilyCare/grant data, a profile is unreachable by anyone already in the viewer's care
 * circle by default, messaging is strictly gated to a mutual match, and blocking disables
 * messaging between a matched pair.
 */
describe('LifeCompanions: profile, interest/match, text-only messaging, isolation', () => {
  let ctx: Ctx;
  let alice: TestUser;
  let bob: TestUser;
  let carol: TestUser; // alice's FamilyCare trusted contact — must never match/message alice here
  let dave: TestUser; // never opted in to LifeCompanions at all

  beforeAll(async () => {
    ctx = await boot();
    alice = await signup(ctx, 'Alice');
    bob = await signup(ctx, 'Bob');
    carol = await signup(ctx, 'Carol (care circle)');
    dave = await signup(ctx, 'Dave (opted out)');
    await connect(ctx, alice, carol); // FamilyCare trusted-contact relationship
    for (const u of [alice, bob, carol]) await ctx.http.patch('/v1/me/preferences').set(auth(u)).send({ companionEnabled: true }).expect(200);
    // dave deliberately never opts in
  });
  afterAll(() => shutdown(ctx));

  it('requires opting in to LifeCompanions before any endpoint works', async () => {
    await ctx.http.get('/v1/companions/me').set(auth(dave)).expect(403);
    await ctx.http.get('/v1/companions/browse').set(auth(dave)).expect(403);
    await ctx.http.post(`/v1/companions/people/${alice.id}/interest`).set(auth(dave)).expect(403);
  });

  it('a non-opted-in user has no reachable profile and never appears in browse', async () => {
    await ctx.http.get(`/v1/companions/people/${dave.id}`).set(auth(alice)).expect(404);
    const browse = await ctx.http.get('/v1/companions/browse').set(auth(alice)).expect(200);
    expect(browse.body.items.map((p: { userId: string }) => p.userId)).not.toContain(dave.id);
  });

  it('care-circle isolation: a FamilyCare trusted contact cannot find or express interest in the other by default', async () => {
    await ctx.http.get(`/v1/companions/people/${alice.id}`).set(auth(carol)).expect(404);
    const browse = await ctx.http.get('/v1/companions/browse').set(auth(carol)).expect(200);
    expect(browse.body.items.map((p: { userId: string }) => p.userId)).not.toContain(alice.id);
    await ctx.http.post(`/v1/companions/people/${alice.id}/interest`).set(auth(carol)).expect(404);
    // Symmetric: Alice cannot see Carol's profile either.
    await ctx.http.get(`/v1/companions/people/${carol.id}`).set(auth(alice)).expect(404);
  });

  it('the profile owner can consciously turn off the care-circle default on their own profile', async () => {
    await ctx.http.patch('/v1/companions/me').set(auth(alice)).send({ hideFromCareCircle: false }).expect(200);
    const profile = await ctx.http.get(`/v1/companions/people/${alice.id}`).set(auth(carol)).expect(200);
    expect(profile.body.userId).toBe(alice.id);
    // Carol (still default hideFromCareCircle=true) remains invisible to Alice.
    await ctx.http.get(`/v1/companions/people/${carol.id}`).set(auth(alice)).expect(404);
    // Restore the default so later tests see the usual isolation behavior.
    await ctx.http.patch('/v1/companions/me').set(auth(alice)).send({ hideFromCareCircle: true }).expect(200);
  });

  it('messaging is locked until a mutual match, and unlocks the moment both sides express interest', async () => {
    await ctx.http.patch('/v1/companions/me').set(auth(alice)).send({ intent: 'activity', bio: 'Looking for a hiking buddy', interests: ['hiking'] }).expect(200);
    await ctx.http.patch('/v1/companions/me').set(auth(bob)).send({ intent: 'activity', bio: 'Also into hiking', interests: ['hiking'] }).expect(200);

    // No match yet: messaging is refused both ways.
    await ctx.http.get(`/v1/companions/matches/${bob.id}/messages`).set(auth(alice)).expect(404);
    await ctx.http.post(`/v1/companions/matches/${alice.id}/messages`).set(auth(bob)).send({ body: 'hi' }).expect(404);

    const first = await ctx.http.post(`/v1/companions/people/${bob.id}/interest`).set(auth(alice)).expect(200);
    expect(first.body.status).toBe('pending');
    // Still one-sided: Bob hasn't reciprocated, so Alice still can't message Bob.
    await ctx.http.post(`/v1/companions/matches/${bob.id}/messages`).set(auth(alice)).send({ body: 'too soon' }).expect(404);

    const second = await ctx.http.post(`/v1/companions/people/${alice.id}/interest`).set(auth(bob)).expect(200);
    expect(second.body.status).toBe('matched');

    const matches = await ctx.http.get('/v1/companions/matches').set(auth(alice)).expect(200);
    expect(matches.body.items.map((m: { userId: string }) => m.userId)).toContain(bob.id);

    const sent = await ctx.http.post(`/v1/companions/matches/${bob.id}/messages`).set(auth(alice)).send({ body: 'Hey, want to hike this weekend?' }).expect(201);
    const thread = await ctx.http.get(`/v1/companions/matches/${alice.id}/messages`).set(auth(bob)).expect(200);
    expect(thread.body.items.map((m: { id: string }) => m.id)).toContain(sent.body.id);
  });

  it('unmatching ends the match and disables further messaging both ways', async () => {
    await ctx.http.delete(`/v1/companions/people/${bob.id}/interest`).set(auth(alice)).expect(204);
    await ctx.http.post(`/v1/companions/matches/${bob.id}/messages`).set(auth(alice)).send({ body: 'still there?' }).expect(404);
    await ctx.http.post(`/v1/companions/matches/${alice.id}/messages`).set(auth(bob)).send({ body: 'hello?' }).expect(404);
    const matches = await ctx.http.get('/v1/companions/matches').set(auth(alice)).expect(200);
    expect(matches.body.items.map((m: { userId: string }) => m.userId)).not.toContain(bob.id);
  });

  it('blocking a matched companion disables messaging even though the match row is untouched', async () => {
    await ctx.http.post(`/v1/companions/people/${bob.id}/interest`).set(auth(alice)).expect(200);
    await ctx.http.post(`/v1/companions/people/${alice.id}/interest`).set(auth(bob)).expect(200);
    await ctx.http.post(`/v1/companions/matches/${bob.id}/messages`).set(auth(alice)).send({ body: 'hi again' }).expect(201);

    await ctx.http.put(`/v1/community/blocks/${bob.id}`).set(auth(alice)).expect(200);
    await ctx.http.post(`/v1/companions/matches/${alice.id}/messages`).set(auth(bob)).send({ body: 'after block' }).expect(404);
    await ctx.http.get(`/v1/companions/people/${bob.id}`).set(auth(alice)).expect(404);
    await ctx.http.delete(`/v1/community/blocks/${bob.id}`).set(auth(alice)).expect(204);
  });

  it('a companion message can be reported through the dedicated /v1/companions/reports endpoint, visible only to its two parties', async () => {
    const msg = await ctx.http.post(`/v1/companions/matches/${bob.id}/messages`).set(auth(alice)).send({ body: 'reportable message' }).expect(201);
    // Carol is neither sender nor recipient, so she cannot report it.
    await ctx.http.post('/v1/companions/reports').set(auth(carol)).send({ targetType: 'companion_message', targetId: msg.body.id, reason: 'harassment' }).expect(404);
    await ctx.http.post('/v1/companions/reports').set(auth(bob)).send({ targetType: 'companion_message', targetId: msg.body.id, reason: 'harassment' }).expect(201);
  });

  it('express interest in yourself, and messaging a non-match, are both rejected cleanly', async () => {
    await ctx.http.post(`/v1/companions/people/${alice.id}/interest`).set(auth(alice)).expect(400);
    await ctx.http.post(`/v1/companions/matches/${carol.id}/messages`).set(auth(alice)).send({ body: 'nope' }).expect(404);
  });

  it('no companion endpoint response ever leaks FamilyCare data', async () => {
    const profile = await ctx.http.get(`/v1/companions/people/${bob.id}`).set(auth(alice)).expect(200);
    const asString = JSON.stringify(profile.body).toLowerCase();
    expect(asString).not.toMatch(/checkin|trusted_contact|care_circle_only|medicine/);
  });
});
