CREATE TABLE "household_chore_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"household_id" uuid NOT NULL,
	"chore_id" uuid NOT NULL,
	"title" text NOT NULL,
	"member_id" uuid,
	"kind" text NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL,
	CONSTRAINT "household_chore_events_kind_check" CHECK ("household_chore_events"."kind" in ('taken', 'released', 'done', 'skipped'))
);
--> statement-breakpoint
ALTER TABLE "household_chore_events" ADD CONSTRAINT "household_chore_events_household_id_households_id_fk" FOREIGN KEY ("household_id") REFERENCES "public"."households"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "household_chore_events" ADD CONSTRAINT "household_chore_events_member_id_members_id_fk" FOREIGN KEY ("member_id") REFERENCES "public"."members"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "household_chore_events_household_occurred_idx" ON "household_chore_events" USING btree ("household_id","occurred_at");--> statement-breakpoint
-- The chore row kept only its last completion: start the history from it.
INSERT INTO "household_chore_events" ("household_id", "chore_id", "title", "member_id", "kind", "occurred_at")
SELECT "household_id", "id", "title", "last_done_by_member_id", 'done', "last_done_at"
FROM "household_chores"
WHERE "last_done_at" IS NOT NULL;
