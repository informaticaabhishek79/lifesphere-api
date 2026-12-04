import { auth, boot, Ctx, shutdown, signup, TestUser } from '../helpers';

/**
 * LifeExperiences (Phase 4) — trip creation/join/participant-list MVP. Mirrors companions.e2e.ts's
 * isolation suite: gated on the socialEnabled opt-in, blocked users never see or can join each
 * other's trips, and capacity is a hard cap (no waitlist for trips — see experiences.ts doc comment).
 */
describe('LifeExperiences: trips, capacity, block isolation', () => {
  let ctx: Ctx;
  let alice: TestUser;
  let bob: TestUser;
  let carol: TestUser;
  let dave: TestUser; // never opted in

  beforeAll(async () => {
    ctx = await boot();
    alice = await signup(ctx, 'Alice');
    bob = await signup(ctx, 'Bob');
    carol = await signup(ctx, 'Carol');
    dave = await signup(ctx, 'Dave (opted out)');
    for (const u of [alice, bob, carol]) await ctx.http.patch('/v1/me/preferences').set(auth(u)).send({ socialEnabled: true }).expect(200);
  });
  afterAll(() => shutdown(ctx));

  it('requires opting in to Discover before any experiences endpoint works', async () => {
    await ctx.http.get('/v1/experiences/trips').set(auth(dave)).expect(403);
    await ctx.http.post('/v1/experiences/trips').set(auth(dave)).send({ title: 'Goa trip', destination: 'Goa', startDate: '2027-01-10' }).expect(403);
  });

  let tripId: string;

  it('creating a trip auto-joins the organiser', async () => {
    const res = await ctx.http
      .post('/v1/experiences/trips')
      .set(auth(alice))
      .send({ title: 'Himalayan trek', description: 'Looking for 2-3 companions', destination: 'Manali', startDate: '2027-03-01', endDate: '2027-03-07', capacity: 3 })
      .expect(201);
    tripId = res.body.id;
    const detail = await ctx.http.get(`/v1/experiences/trips/${tripId}`).set(auth(alice)).expect(200);
    expect(detail.body.participantCount).toBe(1);
    expect(detail.body.myStatus).toBe('joined');
  });

  it('others can browse and join, up to capacity', async () => {
    const browse = await ctx.http.get('/v1/experiences/trips').set(auth(bob)).expect(200);
    expect(browse.body.items.map((t: { id: string }) => t.id)).toContain(tripId);

    await ctx.http.post(`/v1/experiences/trips/${tripId}/join`).set(auth(bob)).expect(200);
    await ctx.http.post(`/v1/experiences/trips/${tripId}/join`).set(auth(carol)).expect(200);

    const full = await ctx.http.get(`/v1/experiences/trips/${tripId}`).set(auth(alice)).expect(200);
    expect(full.body.participantCount).toBe(3);

    // Capacity 3 reached (organiser + bob + carol) — a fourth joiner is rejected.
    const dave2 = await signup(ctx, 'Dave2');
    await ctx.http.patch('/v1/me/preferences').set(auth(dave2)).send({ socialEnabled: true }).expect(200);
    await ctx.http.post(`/v1/experiences/trips/${tripId}/join`).set(auth(dave2)).expect(400);
  });

  it('participant list shows everyone who joined', async () => {
    const list = await ctx.http.get(`/v1/experiences/trips/${tripId}/participants`).set(auth(bob)).expect(200);
    const ids = list.body.items.map((p: { userId: string }) => p.userId);
    expect(ids).toEqual(expect.arrayContaining([alice.id, bob.id, carol.id]));
  });

  it('leaving frees a capacity slot for someone else', async () => {
    await ctx.http.delete(`/v1/experiences/trips/${tripId}/join`).set(auth(carol)).expect(204);
    const detail = await ctx.http.get(`/v1/experiences/trips/${tripId}`).set(auth(carol)).expect(200);
    expect(detail.body.participantCount).toBe(2);
    expect(detail.body.myStatus).toBe('left');
    await ctx.http.post(`/v1/experiences/trips/${tripId}/join`).set(auth(carol)).expect(200); // rejoin works
  });

  it('the organiser cannot leave their own trip, only cancel it', async () => {
    await ctx.http.delete(`/v1/experiences/trips/${tripId}/join`).set(auth(alice)).expect(400);
  });

  it('only the organiser can cancel; cancelling removes it from the open browse list', async () => {
    await ctx.http.post(`/v1/experiences/trips/${tripId}/cancel`).set(auth(bob)).expect(403);
    await ctx.http.post(`/v1/experiences/trips/${tripId}/cancel`).set(auth(alice)).expect(200);
    const browse = await ctx.http.get('/v1/experiences/trips').set(auth(bob)).expect(200);
    expect(browse.body.items.map((t: { id: string }) => t.id)).not.toContain(tripId);
  });

  it('a blocked organiser\'s trips are invisible and unjoinable', async () => {
    const res = await ctx.http.post('/v1/experiences/trips').set(auth(alice)).send({ title: 'Goa weekend', destination: 'Goa', startDate: '2027-02-01' }).expect(201);
    await ctx.http.put(`/v1/community/blocks/${alice.id}`).set(auth(bob)).expect(200);

    await ctx.http.get(`/v1/experiences/trips/${res.body.id}`).set(auth(bob)).expect(404);
    await ctx.http.post(`/v1/experiences/trips/${res.body.id}/join`).set(auth(bob)).expect(404);
    const browse = await ctx.http.get('/v1/experiences/trips').set(auth(bob)).expect(200);
    expect(browse.body.items.map((t: { id: string }) => t.id)).not.toContain(res.body.id);

    await ctx.http.delete(`/v1/community/blocks/${alice.id}`).set(auth(bob)).expect(204);
  });

  it('a trip can be reported through /v1/experiences/trips/reports, only by someone who can see it', async () => {
    const res = await ctx.http.post('/v1/experiences/trips').set(auth(alice)).send({ title: 'Reportable trip', destination: 'Nowhere', startDate: '2027-05-01' }).expect(201);
    await ctx.http.post('/v1/experiences/trips/reports').set(auth(bob)).send({ targetId: res.body.id, reason: 'spam' }).expect(201);
    await ctx.http.post('/v1/experiences/trips/reports').set(auth(alice)).send({ targetId: res.body.id, reason: 'spam' }).expect(400); // can't report your own
  });
});
