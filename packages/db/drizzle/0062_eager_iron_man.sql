ALTER TABLE "household_chores" ADD COLUMN "nudged_open_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "household_chores" ADD COLUMN "nudged_taker_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "household_chores" ADD COLUMN "posted_thread_id" text;--> statement-breakpoint
ALTER TABLE "household_chores" ADD COLUMN "posted_at" timestamp with time zone;