ALTER TABLE "purchase_messages" ADD COLUMN "billing_period" text;--> statement-breakpoint
ALTER TABLE "purchase_messages" ADD COLUMN "billing_period_override" text;--> statement-breakpoint
-- Fix the bill of every purchase already in the books: the one still open when it
-- was recorded (bills close on the utilities reminder day, household time).
UPDATE "purchase_messages" AS pm
SET "billing_period" = to_char(
  date_trunc('month', pm."ingested_at" AT TIME ZONE s."timezone")
    + CASE
        WHEN extract(day FROM pm."ingested_at" AT TIME ZONE s."timezone") >= least(
          greatest(s."utilities_reminder_day", 1),
          extract(day FROM date_trunc('month', pm."ingested_at" AT TIME ZONE s."timezone") + interval '1 month - 1 day')
        )
        THEN interval '1 month'
        ELSE interval '0 months'
      END,
  'YYYY-MM'
)
FROM "household_billing_settings" AS s
WHERE s."household_id" = pm."household_id"
  AND pm."processing_status" IN ('parsed', 'confirmed');
