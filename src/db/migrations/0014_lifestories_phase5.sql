CREATE TYPE "public"."story_entry_visibility" AS ENUM('private', 'shared');--> statement-breakpoint
ALTER TYPE "public"."report_target_type" ADD VALUE 'story_entry';--> statement-breakpoint
CREATE TABLE "story_entries" (
	"id" uuid PRIMARY KEY NOT NULL,
	"author_id" uuid NOT NULL,
	"title" varchar(140),
	"body" text NOT NULL,
	"visibility" "story_entry_visibility" DEFAULT 'private' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"edited_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "story_entry_shares" (
	"entry_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "story_entry_shares_entry_id_user_id_pk" PRIMARY KEY("entry_id","user_id")
);
--> statement-breakpoint
ALTER TABLE "story_entries" ADD CONSTRAINT "story_entries_author_id_users_id_fk" FOREIGN KEY ("author_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "story_entry_shares" ADD CONSTRAINT "story_entry_shares_entry_id_story_entries_id_fk" FOREIGN KEY ("entry_id") REFERENCES "public"."story_entries"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "story_entry_shares" ADD CONSTRAINT "story_entry_shares_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "story_entries_author_idx" ON "story_entries" USING btree ("author_id","created_at");--> statement-breakpoint
CREATE INDEX "story_entry_shares_user_idx" ON "story_entry_shares" USING btree ("user_id","created_at");