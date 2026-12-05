CREATE TABLE "overdue_payment_digests" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"household_id" uuid NOT NULL,
	"local_date" text NOT NULL,
	"status" text DEFAULT 'sending' NOT NULL,
	"telegram_chat_id" text,
	"telegram_message_id" text,
	"claimed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"sent_at" timestamp with time zone,
	"cleared_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "overdue_payment_digests" ADD CONSTRAINT "overdue_payment_digests_household_id_households_id_fk" FOREIGN KEY ("household_id") REFERENCES "public"."households"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "overdue_payment_digests_household_date_unique" ON "overdue_payment_digests" USING btree ("household_id","local_date");