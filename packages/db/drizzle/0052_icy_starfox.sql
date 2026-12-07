CREATE TABLE "utility_contributions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"household_id" uuid NOT NULL,
	"member_id" uuid NOT NULL,
	"amount_minor" bigint NOT NULL,
	"currency" text NOT NULL,
	"period" text NOT NULL,
	"note" text,
	"shares" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "utility_contributions_positive_amount" CHECK ("utility_contributions"."amount_minor" > 0),
	CONSTRAINT "utility_contributions_currency" CHECK ("utility_contributions"."currency" in ('GEL', 'USD')),
	CONSTRAINT "utility_contributions_period" CHECK ("utility_contributions"."period" ~ '^[0-9]{4}-[0-9]{2}$')
);
--> statement-breakpoint
ALTER TABLE "utility_contributions" ADD CONSTRAINT "utility_contributions_household_id_households_id_fk" FOREIGN KEY ("household_id") REFERENCES "public"."households"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "utility_contributions" ADD CONSTRAINT "utility_contributions_member_id_members_id_fk" FOREIGN KEY ("member_id") REFERENCES "public"."members"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "utility_contributions_household_idx" ON "utility_contributions" USING btree ("household_id","created_at");