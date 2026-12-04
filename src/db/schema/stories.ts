import { index, pgTable, primaryKey, text, uuid, varchar } from 'drizzle-orm/pg-core';
import { createdAt, id, ts, updatedAt } from './_columns';
import { users } from './identity';
import { storyEntryVisibility } from './enums';

/**
 * LifeStories (Phase 5) — a personal journal with optional, explicit sharing to chosen followers.
 * Blueprint Document 2 MVP scope: text entries + sharing only. Photo albums (listed in the
 * blueprint's MVP column) are deliberately deferred to a later pass — same "no media upload until
 * a scanning vendor is wired in" rule LifeSocial (Phase 2) and LifeCompanions (Phase 3) already
 * applied, since an entry's visibility can extend to other people. Voice-to-narrative AI /
 * generated memoirs are explicitly out of scope per the blueprint's own "Deferred" column.
 *
 * Unlike a trip or event listing, an entry is private by default and never independently
 * discoverable — it only becomes visible to someone else when the author explicitly adds them to
 * `storyEntryShares`, and only once the author has turned on LifeSocial (`socialEnabled`), since a
 * share target must already be one of the author's followers. Plain journaling itself needs no
 * opt-in at all (no stranger-facing surface, same footing as Tasks/Notes) — only sharing does.
 */

export const storyEntries = pgTable(
  'story_entries',
  {
    id: id(),
    authorId: uuid('author_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    title: varchar('title', { length: 140 }),
    body: text('body').notNull(),
    visibility: storyEntryVisibility('visibility').notNull().default('private'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    editedAt: ts('edited_at'),
  },
  (t) => [index('story_entries_author_idx').on(t.authorId, t.createdAt)],
);

/** One row per follower the author has explicitly chosen to share a given entry with. */
export const storyEntryShares = pgTable(
  'story_entry_shares',
  {
    entryId: uuid('entry_id')
      .notNull()
      .references(() => storyEntries.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.entryId, t.userId] }), index('story_entry_shares_user_idx').on(t.userId, t.createdAt)],
);
