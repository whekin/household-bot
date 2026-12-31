CREATE TABLE "wrapped_deliveries" (
	"household_id" uuid NOT NULL,
	"year" integer NOT NULL,
	"part" text NOT NULL,
	"confirmed" integer DEFAULT 0 NOT NULL,
	"retry_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "wrapped_predictions" (
	"household_id" uuid NOT NULL,
	"year" integer NOT NULL,
	"member_id" uuid NOT NULL,
	"slot" integer NOT NULL
);
--> statement-breakpoint
ALTER TABLE "wrapped_deliveries" ADD CONSTRAINT "wrapped_deliveries_household_id_households_id_fk" FOREIGN KEY ("household_id") REFERENCES "public"."households"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "wrapped_predictions" ADD CONSTRAINT "wrapped_predictions_household_id_households_id_fk" FOREIGN KEY ("household_id") REFERENCES "public"."households"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "wrapped_predictions" ADD CONSTRAINT "wrapped_predictions_member_id_members_id_fk" FOREIGN KEY ("member_id") REFERENCES "public"."members"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "wrapped_delivery_part_unique" ON "wrapped_deliveries" USING btree ("household_id","year","part");--> statement-breakpoint
CREATE UNIQUE INDEX "wrapped_prediction_member_unique" ON "wrapped_predictions" USING btree ("household_id","year","member_id");