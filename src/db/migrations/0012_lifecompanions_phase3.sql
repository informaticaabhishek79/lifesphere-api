CREATE TYPE "public"."companion_intent" AS ENUM('friendship', 'activity');--> statement-breakpoint
CREATE TYPE "public"."companion_interest_status" AS ENUM('pending', 'matched', 'declined', 'withdrawn');--> statement-breakpoint
ALTER TYPE "public"."report_target_type" ADD VALUE 'companion_profile';--> statement-breakpoint
ALTER TYPE "public"."report_target_type" ADD VALUE 'companion_message';--> statement-breakpoint
CREATE TABLE "companion_interests" (
	"from_user_id" uuid NOT NULL,
	"to_user_id" uuid NOT NULL,
	"status" "companion_interest_status" DEFAULT 'pending' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "companion_messages" (
	"id" uuid PRIMARY KEY NOT NULL,
	"sender_id" uuid NOT NULL,
	"recipient_id" uuid NOT NULL,
	"body" varchar(2000) NOT NULL,
	"status" "content_status" DEFAULT 'published' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "companion_profiles" (
	"user_id" uuid PRIMARY KEY NOT NULL,
	"intent" "companion_intent" DEFAULT 'friendship' NOT NULL,
	"bio" varchar(280),
	"interests" varchar(40)[] DEFAULT '{}'::varchar[] NOT NULL,
	"locality_id" uuid,
	"hide_from_care_circle" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "user_preferences" ADD COLUMN "companion_enabled" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "companion_interests" ADD CONSTRAINT "companion_interests_from_user_id_users_id_fk" FOREIGN KEY ("from_user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "companion_interests" ADD CONSTRAINT "companion_interests_to_user_id_users_id_fk" FOREIGN KEY ("to_user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "companion_messages" ADD CONSTRAINT "companion_messages_sender_id_users_id_fk" FOREIGN KEY ("sender_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "companion_messages" ADD CONSTRAINT "companion_messages_recipient_id_users_id_fk" FOREIGN KEY ("recipient_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "companion_profiles" ADD CONSTRAINT "companion_profiles_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "companion_profiles" ADD CONSTRAINT "companion_profiles_locality_id_localities_id_fk" FOREIGN KEY ("locality_id") REFERENCES "public"."localities"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "companion_interest_pair_uq" ON "companion_interests" USING btree ("from_user_id","to_user_id");--> statement-breakpoint
CREATE INDEX "companion_interest_to_idx" ON "companion_interests" USING btree ("to_user_id","status");--> statement-breakpoint
CREATE INDEX "companion_interest_from_idx" ON "companion_interests" USING btree ("from_user_id","status");--> statement-breakpoint
CREATE INDEX "companion_msg_sender_idx" ON "companion_messages" USING btree ("sender_id","created_at");--> statement-breakpoint
CREATE INDEX "companion_msg_recipient_idx" ON "companion_messages" USING btree ("recipient_id","created_at");