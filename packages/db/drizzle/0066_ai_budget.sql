CREATE TABLE "ai_budget_reports" (
	"event" text NOT NULL,
	"period" text NOT NULL,
	"settings_revision" integer NOT NULL,
	"reported_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ai_budget_reports_event_period_settings_revision_pk" PRIMARY KEY("event","period","settings_revision")
);
--> statement-breakpoint
CREATE TABLE "ai_settings" (
	"id" integer PRIMARY KEY DEFAULT 1 NOT NULL,
	"main_model" text NOT NULL,
	"monthly_limit_micro_usd" bigint NOT NULL,
	"revision" integer NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ai_settings_single_row" CHECK ("ai_settings"."id" = 1),
	CONSTRAINT "ai_settings_limit" CHECK ("ai_settings"."monthly_limit_micro_usd" > 0)
);
--> statement-breakpoint
CREATE TABLE "ai_spend_days" (
	"day" date PRIMARY KEY NOT NULL,
	"spent_micro_usd" bigint NOT NULL,
	CONSTRAINT "ai_spend_days_spent" CHECK ("ai_spend_days"."spent_micro_usd" >= 0)
);
