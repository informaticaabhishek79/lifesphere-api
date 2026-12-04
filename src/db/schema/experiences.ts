import { date, index, integer, pgTable, timestamp, uniqueIndex, uuid, varchar } from 'drizzle-orm/pg-core';
import { createdAt, id, updatedAt } from './_columns';
import { localities, users } from './identity';
import { eventRegistrationStatus, eventStatus, tripParticipantRole, tripParticipantStatus, tripStatus } from './enums';

/**
 * LifeExperiences + LifeEvents (Phase 4) — travel-companion coordination and local meetups.
 * Blueprint Document 9 MVP scope, deliberately narrow: discovery, creation, join/RSVP, and a
 * participant list only. No in-app booking, no payments, no ticketing, no organiser verification
 * yet (Document 2's "Deferred" column for both modules).
 *
 * Unlike LifeSocial/LifeCompanions profiles, trips and events are public listings (closer to
 * LifeClubs' groups than to a personal profile), so there is no `hideFromCareCircle` flag here —
 * nothing personally identifying beyond what's already public via the organiser's user profile.
 * Block enforcement still applies (ExperiencesService/EventsService never show or allow joining a
 * listing from someone who has blocked you or whom you've blocked), and both modules gate on the
 * existing `socialEnabled` opt-in rather than inventing a third toggle — they carry no stranger-
 * messaging surface of their own (no trip/event chat in this phase), so they don't need
 * LifeCompanions' separate, higher-risk opt-in.
 */

// ---------------------------------------------------------------- LifeExperiences (trips)

export const trips = pgTable(
  'trips',
  {
    id: id(),
    organiserId: uuid('organiser_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    title: varchar('title', { length: 140 }).notNull(),
    description: varchar('description', { length: 2000 }),
    destination: varchar('destination', { length: 160 }).notNull(),
    localityId: uuid('locality_id').references(() => localities.id, { onDelete: 'set null' }),
    startDate: date('start_date').notNull(),
    endDate: date('end_date'),
    /** Null = unlimited. No waitlist for trips — see module doc comment above. */
    capacity: integer('capacity'),
    status: tripStatus('status').notNull().default('open'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index('trips_organiser_idx').on(t.organiserId, t.createdAt), index('trips_status_idx').on(t.status, t.startDate)],
);

/** One row per (trip, user). The organiser also gets a row (role 'organiser') so participant-count queries don't need a UNION. */
export const tripParticipants = pgTable(
  'trip_participants',
  {
    tripId: uuid('trip_id')
      .notNull()
      .references(() => trips.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    role: tripParticipantRole('role').notNull().default('participant'),
    status: tripParticipantStatus('status').notNull().default('joined'),
    joinedAt: createdAt(),
  },
  (t) => [uniqueIndex('trip_participant_uq').on(t.tripId, t.userId), index('trip_participant_user_idx').on(t.userId, t.status)],
);

// ---------------------------------------------------------------- LifeEvents

export const events = pgTable(
  'events',
  {
    id: id(),
    organiserId: uuid('organiser_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    title: varchar('title', { length: 140 }).notNull(),
    description: varchar('description', { length: 2000 }),
    /** Free-text venue/area — deliberately not a full street address (Document 4's isolation posture applied here too: no precise location data collected beyond what the organiser chooses to write). */
    locationText: varchar('location_text', { length: 200 }).notNull(),
    localityId: uuid('locality_id').references(() => localities.id, { onDelete: 'set null' }),
    startAt: timestamp('start_at', { withTimezone: true }).notNull(),
    endAt: timestamp('end_at', { withTimezone: true }),
    /** Null = unlimited. Unlike trips, events DO waitlist once capacity is hit — see eventRegistrations. */
    capacity: integer('capacity'),
    status: eventStatus('status').notNull().default('scheduled'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index('events_organiser_idx').on(t.organiserId, t.createdAt), index('events_status_idx').on(t.status, t.startAt)],
);

/** One row per (event, user). 'waitlisted' rows are promoted to 'registered' in arrival order when a registered row is cancelled — see EventsService.cancelRegistration. */
export const eventRegistrations = pgTable(
  'event_registrations',
  {
    eventId: uuid('event_id')
      .notNull()
      .references(() => events.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    status: eventRegistrationStatus('status').notNull().default('registered'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [uniqueIndex('event_registration_uq').on(t.eventId, t.userId), index('event_registration_status_idx').on(t.eventId, t.status, t.createdAt)],
);
