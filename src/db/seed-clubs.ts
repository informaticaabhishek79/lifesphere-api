/*
 * Seeds the 12 curated LifeClubs (Discover) starter clubs, owned by a dedicated
 * "LifeSphere Team" system account, so Discover isn't empty on first launch.
 * Idempotent — safe to re-run; existing clubs (matched by slug) are left alone.
 * Usage: npm run db:seed:clubs
 */
import { randomBytes } from 'node:crypto';
import { drizzle } from 'drizzle-orm/node-postgres';
import { eq } from 'drizzle-orm';
import { loadEnv } from '../config/env';
import { createPool } from './db';
import * as s from './schema';

const TEAM_EMAIL = 'team@mail.deemona.com';

// Keys must match the CLUB_CATEGORIES list in lifesphere-web's /discover page and the
// discover.categories.* i18n keys, so these clubs actually show up under their category chip.
const CLUBS: { category: string; name: string; description: string }[] = [
  { category: 'music', name: 'The Music Circle', description: 'For anyone who loves discovering, discussing and sharing music across genres — from classical to the latest releases.' },
  { category: 'dance', name: 'Dance & Movement Club', description: 'From classical forms to freestyle — for anyone who loves to move, swap steps, and share videos of practice sessions.' },
  { category: 'photography', name: 'Sunday Photography Walk', description: 'Weekly walks, phone-camera tips, and a place to share your best shots and get friendly feedback.' },
  { category: 'gardening', name: 'Balcony & Backyard Gardeners', description: 'Tips, plant swaps, and show-and-tell for home gardening — whether you have a balcony pot or a backyard plot.' },
  { category: 'cooking', name: "Home Cooks' Table", description: 'Recipes, techniques, and kitchen experiments from home cooks — share what worked (and what didn’t).' },
  { category: 'books', name: 'The Reading Circle', description: 'Book discussions, recommendations, and reading challenges for anyone who loves getting lost in a good book.' },
  { category: 'yoga', name: 'Yoga & Everyday Fitness', description: 'Gentle yoga, stretching routines, and everyday fitness tips for every age and ability.' },
  { category: 'walking', name: 'Walkers & Cyclists', description: 'Walking groups, cycling routes, and outdoor fitness meetups for people who like to move at their own pace.' },
  { category: 'travel', name: 'Fellow Travellers', description: 'Trip stories, planning tips, and a place to find travel companions for your next journey.' },
  { category: 'theatreCinema', name: 'Theatre & Film Appreciation', description: 'For lovers of plays, classic cinema, and everything from arthouse to blockbusters.' },
  { category: 'languageLearning', name: 'Language Exchange Corner', description: 'Practice a new language with others learning alongside you — all levels welcome.' },
  { category: 'general', name: 'General Interest Lounge', description: 'For good conversation and interests that do not fit anywhere else on Discover yet.' },
];

function slugify(s: string) {
  return (
    s
      .toLowerCase()
      .normalize('NFKD')
      .replace(/[^\w\s-]/g, '')
      .trim()
      .replace(/[\s_]+/g, '-')
      .slice(0, 80) || 'group'
  );
}

function randomSlugSuffix() {
  return randomBytes(4).toString('hex').slice(0, 5);
}

export async function runSeedClubs() {
  const env = loadEnv();
  const pool = createPool(env.DATABASE_DIRECT_URL ?? env.DATABASE_URL, env, 2);
  const db = drizzle(pool, { schema: s });
  try {
    let [team] = await db.select().from(s.users).where(eq(s.users.email, TEAM_EMAIL));
    if (!team) {
      const now = new Date();
      [team] = await db.insert(s.users).values({ email: TEAM_EMAIL, emailVerifiedAt: now, ageConfirmedAt: now }).returning();
      await db.insert(s.userProfiles).values({ userId: team.id, displayName: 'LifeSphere Team', discoverable: false });
      await db.insert(s.userPreferences).values({ userId: team.id });
      await db.insert(s.consentRecords).values([
        { userId: team.id, purpose: 'terms', policyVersion: '2026-10' },
        { userId: team.id, purpose: 'privacy_notice', policyVersion: '2026-10' },
      ]);
      console.log(`Created LifeSphere Team account (${team.id}) as owner for seeded clubs.`);
    } else {
      console.log(`Using existing LifeSphere Team account (${team.id}).`);
    }

    for (const c of CLUBS) {
      const baseSlug = slugify(c.name);
      const [byName] = await db.select({ id: s.communityGroups.id }).from(s.communityGroups).where(eq(s.communityGroups.name, c.name));
      if (byName) {
        console.log(`Skipping "${c.name}" — already exists.`);
        continue;
      }
      const slug = `${baseSlug}-${randomSlugSuffix()}`;
      const [g] = await db
        .insert(s.communityGroups)
        .values({
          name: c.name,
          slug,
          description: c.description,
          visibility: 'public',
          category: c.category,
          localityId: null,
          postingPolicy: 'all_members',
          createdBy: team.id,
          memberCount: 1,
        })
        .returning();
      await db.insert(s.groupMemberships).values({ groupId: g.id, userId: team.id, role: 'owner', status: 'active' });
      console.log(`Created club "${c.name}" (${c.category}).`);
    }
    console.log('Club seeding complete.');
  } finally {
    await pool.end();
  }
}

if (require.main === module) {
  runSeedClubs().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
