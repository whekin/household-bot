ALTER TABLE "household_topic_bindings" ADD COLUMN "pending_name" text;--> statement-breakpoint
-- Payment reminders now go to the payments topic. The reminders topic becomes the
-- chores topic, and the bot renames it in Telegram.
UPDATE "household_topic_bindings" AS "binding"
SET "role" = 'chores',
  "pending_name" = CASE WHEN "household"."default_locale" = 'en' THEN 'House chores' ELSE 'Дела по дому' END,
  "updated_at" = now()
FROM "households" AS "household"
WHERE "binding"."role" = 'reminders' AND "household"."id" = "binding"."household_id";
--> statement-breakpoint
-- The 'chat' role was never bindable.
DELETE FROM "household_topic_bindings" WHERE "role" = 'chat';
