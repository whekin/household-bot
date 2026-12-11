CREATE TABLE "purchase_review_bills" (
	"household_id" uuid NOT NULL,
	"billing_period" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"released_at" timestamp with time zone,
	"publish_pending" boolean DEFAULT false NOT NULL,
	"card_chat_id" text,
	"card_thread_id" text,
	"card_message_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "purchase_review_bills_household_id_billing_period_pk" PRIMARY KEY("household_id","billing_period"),
	CONSTRAINT "purchase_review_bills_status" CHECK (("purchase_review_bills"."status" = 'pending' and "purchase_review_bills"."released_at" is null)
        or ("purchase_review_bills"."status" = 'released' and "purchase_review_bills"."released_at" is not null)),
	CONSTRAINT "purchase_review_bills_period" CHECK ("purchase_review_bills"."billing_period" ~ '^[0-9]{4}-[0-9]{2}$')
);
--> statement-breakpoint
CREATE TABLE "purchase_review_signoffs" (
	"household_id" uuid NOT NULL,
	"billing_period" text NOT NULL,
	"member_id" uuid NOT NULL,
	"fingerprint" text NOT NULL,
	"total_share_minor" bigint NOT NULL,
	"signed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "purchase_review_signoffs_household_id_billing_period_member_id_pk" PRIMARY KEY("household_id","billing_period","member_id"),
	CONSTRAINT "purchase_review_signoffs_share" CHECK ("purchase_review_signoffs"."total_share_minor" >= 0),
	CONSTRAINT "purchase_review_signoffs_period" CHECK ("purchase_review_signoffs"."billing_period" ~ '^[0-9]{4}-[0-9]{2}$')
);
--> statement-breakpoint
CREATE TABLE "purchase_reviews" (
	"purchase_message_id" uuid NOT NULL,
	"member_id" uuid NOT NULL,
	"household_id" uuid NOT NULL,
	"core_version" integer NOT NULL,
	"seen_share_minor" bigint NOT NULL,
	"status" text NOT NULL,
	"note" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "purchase_reviews_purchase_message_id_member_id_pk" PRIMARY KEY("purchase_message_id","member_id"),
	CONSTRAINT "purchase_reviews_status" CHECK ("purchase_reviews"."status" in ('confirmed', 'disputed')),
	CONSTRAINT "purchase_reviews_share" CHECK ("purchase_reviews"."seen_share_minor" >= 0)
);
--> statement-breakpoint
ALTER TABLE "household_billing_settings" ADD COLUMN "purchase_review_enabled" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "purchase_messages" ADD COLUMN "core_version" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "purchase_review_bills" ADD CONSTRAINT "purchase_review_bills_household_id_households_id_fk" FOREIGN KEY ("household_id") REFERENCES "public"."households"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "purchase_review_signoffs" ADD CONSTRAINT "purchase_review_signoffs_household_id_households_id_fk" FOREIGN KEY ("household_id") REFERENCES "public"."households"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "purchase_review_signoffs" ADD CONSTRAINT "purchase_review_signoffs_member_id_members_id_fk" FOREIGN KEY ("member_id") REFERENCES "public"."members"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "purchase_reviews" ADD CONSTRAINT "purchase_reviews_purchase_message_id_purchase_messages_id_fk" FOREIGN KEY ("purchase_message_id") REFERENCES "public"."purchase_messages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "purchase_reviews" ADD CONSTRAINT "purchase_reviews_member_id_members_id_fk" FOREIGN KEY ("member_id") REFERENCES "public"."members"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "purchase_reviews" ADD CONSTRAINT "purchase_reviews_household_id_households_id_fk" FOREIGN KEY ("household_id") REFERENCES "public"."households"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "purchase_review_signoffs_member_idx" ON "purchase_review_signoffs" USING btree ("member_id");--> statement-breakpoint
CREATE INDEX "purchase_reviews_household_idx" ON "purchase_reviews" USING btree ("household_id");--> statement-breakpoint
CREATE INDEX "purchase_reviews_member_idx" ON "purchase_reviews" USING btree ("member_id");