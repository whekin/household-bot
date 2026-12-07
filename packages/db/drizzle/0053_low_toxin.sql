CREATE TABLE "purchase_chip_in_choices" (
	"purchase_message_id" uuid NOT NULL,
	"member_id" uuid NOT NULL,
	"choice" text NOT NULL,
	"amount_minor" bigint,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "purchase_chip_in_choices_purchase_message_id_member_id_pk" PRIMARY KEY("purchase_message_id","member_id"),
	CONSTRAINT "purchase_chip_in_choices_choice" CHECK (("purchase_chip_in_choices"."choice" in ('equal', 'declined') and "purchase_chip_in_choices"."amount_minor" is null)
        or ("purchase_chip_in_choices"."choice" = 'amount' and "purchase_chip_in_choices"."amount_minor" > 0))
);
--> statement-breakpoint
CREATE TABLE "purchase_chip_ins" (
	"purchase_message_id" uuid PRIMARY KEY NOT NULL,
	"household_id" uuid NOT NULL,
	"ask_kind" text NOT NULL,
	"ask_denominator" integer,
	"ask_amount_minor" bigint,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "purchase_chip_ins_ask" CHECK (("purchase_chip_ins"."ask_kind" = 'none' and "purchase_chip_ins"."ask_denominator" is null and "purchase_chip_ins"."ask_amount_minor" is null)
        or ("purchase_chip_ins"."ask_kind" = 'fraction' and "purchase_chip_ins"."ask_denominator" between 2 and 6 and "purchase_chip_ins"."ask_amount_minor" is null)
        or ("purchase_chip_ins"."ask_kind" = 'amount' and "purchase_chip_ins"."ask_denominator" is null and "purchase_chip_ins"."ask_amount_minor" > 0))
);
--> statement-breakpoint
ALTER TABLE "purchase_chip_in_choices" ADD CONSTRAINT "purchase_chip_in_choices_purchase_message_id_purchase_chip_ins_purchase_message_id_fk" FOREIGN KEY ("purchase_message_id") REFERENCES "public"."purchase_chip_ins"("purchase_message_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "purchase_chip_in_choices" ADD CONSTRAINT "purchase_chip_in_choices_member_id_members_id_fk" FOREIGN KEY ("member_id") REFERENCES "public"."members"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "purchase_chip_ins" ADD CONSTRAINT "purchase_chip_ins_purchase_message_id_purchase_messages_id_fk" FOREIGN KEY ("purchase_message_id") REFERENCES "public"."purchase_messages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "purchase_chip_ins" ADD CONSTRAINT "purchase_chip_ins_household_id_households_id_fk" FOREIGN KEY ("household_id") REFERENCES "public"."households"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "purchase_chip_ins_household_idx" ON "purchase_chip_ins" USING btree ("household_id");