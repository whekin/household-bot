CREATE TABLE "household_chores" (
	"id" uuid PRIMARY KEY NOT NULL,
	"household_id" uuid NOT NULL,
	"title" text NOT NULL,
	"interval_days" integer,
	"due_date" date NOT NULL,
	"last_done_at" timestamp with time zone,
	"last_done_by_member_id" uuid,
	"version" integer DEFAULT 0 NOT NULL,
	"posted_claim_id" text,
	"posted_due_date" date,
	"posted_chat_id" text,
	"posted_message_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "household_chores_interval_check" CHECK ("household_chores"."interval_days" is null or "household_chores"."interval_days" between 1 and 365)
);
--> statement-breakpoint
ALTER TABLE "household_chores" ADD CONSTRAINT "household_chores_household_id_households_id_fk" FOREIGN KEY ("household_id") REFERENCES "public"."households"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "household_chores" ADD CONSTRAINT "household_chores_last_done_by_member_id_members_id_fk" FOREIGN KEY ("last_done_by_member_id") REFERENCES "public"."members"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "household_chores_household_due_idx" ON "household_chores" USING btree ("household_id","due_date");