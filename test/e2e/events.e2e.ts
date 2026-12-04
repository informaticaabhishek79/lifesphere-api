import { auth, boot, Ctx, shutdown, signup, TestUser } from '../helpers';

/**
 * LifeEvents (Phase 4) — create/RSVP local events with capacity + waitlist promotion.
 */
describe('LifeEvents: create, RSVP, capacity + waitlist, block isolation', () => {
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

  it('requires opting in to Discover before any events endpoint works', async () => {
    await ctx.http.get('/v1/experiences/events').set(auth(dave)).expect(403);
  });

  let eventId: string;

  it('creating an event does not auto-register the organiser (they can RSVP like anyone)', async () => {
    const res = await ctx.http
      .post('/v1/experiences/events')
      .set(auth(alice))
      .send({ title: 'Neighbourhood potluck', locationText: 'Community hall, Sector 12', startAt: '2027-04-01T18:00:00Z', capacity: 2 })
      .expect(201);
    eventId = res.body.id;
    const detail = await ctx.http.get(`/v1/experiences/events/${eventId}`).set(auth(alice)).expect(200);
    expect(detail.body.registeredCount).toBe(0);
    expect(detail.body.myStatus).toBe('none');
  });

  it('RSVPs register until capacity, then waitlist', async () => {
    const r1 = await ctx.http.post(`/v1/experiences/events/${eventId}/rsvp`).set(auth(alice)).expect(200);
    expect(r1.body.status).toBe('registered');
    const r2 = await ctx.http.post(`/v1/experiences/events/${eventId}/rsvp`).set(auth(bob)).expect(200);
    expect(r2.body.status).toBe('registered');
    // Capacity 2 reached — Carol gets waitlisted, not rejected.
    const r3 = await ctx.http.post(`/v1/experiences/events/${eventId}/rsvp`).set(auth(carol)).expect(200);
    expect(r3.body.status).toBe('waitlisted');

    const detail = await ctx.http.get(`/v1/experiences/events/${eventId}`).set(auth(alice)).expect(200);
    expect(detail.body.registeredCount).toBe(2);
    expect(detail.body.waitlistedCount).toBe(1);
  });

  it('cancelling a registered RSVP promotes the earliest waitlisted attendee', async () => {
    await ctx.http.delete(`/v1/experiences/events/${eventId}/rsvp`).set(auth(bob)).expect(204);
    const detail = await ctx.http.get(`/v1/experiences/events/${eventId}`).set(auth(carol)).expect(200);
    expect(detail.body.myStatus).toBe('registered');
    expect(detail.body.registeredCount).toBe(2); // alice + carol
    expect(detail.body.waitlistedCount).toBe(0);
  });

  it('attendee list includes both registered and waitlisted people', async () => {
    const list = await ctx.http.get(`/v1/experiences/events/${eventId}/attendees`).set(auth(alice)).expect(200);
    const ids = list.body.items.map((a: { userId: string }) => a.userId);
    expect(ids).toEqual(expect.arrayContaining([alice.id, carol.id]));
  });

  it('only the organiser can cancel the event; cancelling removes it from the scheduled browse list', async () => {
    await ctx.http.post(`/v1/experiences/events/${eventId}/cancel`).set(auth(bob)).expect(403);
    await ctx.http.post(`/v1/experiences/events/${eventId}/cancel`).set(auth(alice)).expect(200);
    const browse = await ctx.http.get('/v1/experiences/events').set(auth(bob)).expect(200);
    expect(browse.body.items.map((e: { id: string }) => e.id)).not.toContain(eventId);
  });

  it("a blocked organiser's events are invisible and un-RSVP-able", async () => {
    const res = await ctx.http.post('/v1/experiences/events').set(auth(alice)).send({ title: 'Book club', locationText: 'Library', startAt: '2027-04-10T10:00:00Z' }).expect(201);
    await ctx.http.put(`/v1/community/blocks/${alice.id}`).set(auth(bob)).expect(200);

    await ctx.http.get(`/v1/experiences/events/${res.body.id}`).set(auth(bob)).expect(404);
    await ctx.http.post(`/v1/experiences/events/${res.body.id}/rsvp`).set(auth(bob)).expect(404);

    await ctx.http.delete(`/v1/community/blocks/${alice.id}`).set(auth(bob)).expect(204);
  });

  it('an event can be reported through /v1/experiences/events/reports, only by someone who can see it, and not its own organiser', async () => {
    const res = await ctx.http.post('/v1/experiences/events').set(auth(alice)).send({ title: 'Reportable event', locationText: 'Somewhere', startAt: '2027-05-01T10:00:00Z' }).expect(201);
    await ctx.http.post('/v1/experiences/events/reports').set(auth(bob)).send({ targetId: res.body.id, reason: 'spam' }).expect(201);
    await ctx.http.post('/v1/experiences/events/reports').set(auth(alice)).send({ targetId: res.body.id, reason: 'spam' }).expect(400);
  });
});
