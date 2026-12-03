import { sql } from 'drizzle-orm';
import { boolean, index, pgTable, uniqueIndex, uuid, varchar } from 'drizzle-orm/pg-core';
import { createdAt, id, updatedAt } from './_columns';
import { localities, users } from './identity';
import { companionIntent, companionInterestStatus, contentStatus } from './enums';

/**
 * LifeCompanions (Phase 3), friendship/activity-only MVP — deliberately NOT a dating product yet:
 * no swipe queue, no relationship-intent field beyond 'friendship'/'activity', no dating mode at
 * all (blueprint Document 9: dating mode stays out of code until moderation funding exists, not
 * just flagged off). Separate opt-in from LifeSocial's Discover toggle (companionEnabled on
 * userPreferences) since this is a materially higher-risk surface users should separately consent
 * to — see CompanionService.requireOptedIn.
 *
 * Messaging is text-only and gated strictly to a mutual match (see companionInterests below),
 * staying inside the same Trust & Safety non-negotiable that deferred LifeSocial's DMs: no media
 * in companion chat until a media-scanning vendor is integrated.
 */
export const companionProfiles = pgTable('companion_profiles', {
  userId: uuid('user_id')
    .primaryKey()
    .references(() => users.id, { onDelete: 'cascade' }),
  intent: companionIntent('intent').notNull().default('friendship'),
  bio: varchar('bio', { length: 280 }),
  /** Free-form interest tags (e.g. "hiking", "chess", "classical music") used for browse filtering, never for an algorithmic match score. */
  interests: varchar('interests', { length: 40 }).array().notNull().default(sql`'{}'::varchar[]`),
  localityId: uuid('locality_id').references(() => localities.id, { onDelete: 'set null' }),
  /**
   * Same absolute, non-overridable isolation default as LifeSocial's hideFromCareCircle: a
   * companion profile is invisible to (and can't browse, be found by, or match with) anyone
   * already in the user's FamilyCare circle, both ways, unless the owner explicitly turns this
   * off on their own profile. Enforced in CompanionService.
   */
  hideFromCareCircle: boolean('hide_from_care_circle').notNull().default(true),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

/**
 * A one-way expression of interest. When the reverse row also exists, CompanionService flips both
 * rows to 'matched' — that mutual-match transition is the ONLY thing that unlocks messaging between
 * the pair. One row per direction (not a single symmetric row) so each side's own pending/declined/
 * withdrawn state is independent until a match happens.
 */
export const companionInterests = pgTable(
  'companion_interests',
  {
    fromUserId: uuid('from_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    toUserId: uuid('to_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    status: companionInterestStatus('status').notNull().default('pending'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('companion_interest_pair_uq').on(t.fromUserId, t.toUserId),
    index('companion_interest_to_idx').on(t.toUserId, t.status),
    index('companion_interest_from_idx').on(t.fromUserId, t.status),
  ],
);

/** Text-only, matched-pair-only messages. No media column by design (see module doc comment above). */
export const companionMessages = pgTable(
  'companion_messages',
  {
    id: id(),
    senderId: uuid('sender_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    recipientId: uuid('recipient_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    body: varchar('body', { length: 2000 }).notNull(),
    status: contentStatus('status').notNull().default('published'),
    createdAt: createdAt(),
  },
  (t) => [index('companion_msg_sender_idx').on(t.senderId, t.createdAt), index('companion_msg_recipient_idx').on(t.recipientId, t.createdAt)],
);
