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
-- The payments topic is renamed too, but only from the name setup gave it: a topic
-- bound by hand has no stored name, and may well have one of its own.
UPDATE "household_topic_bindings" AS "binding"
SET "pending_name" = CASE WHEN "household"."default_locale" = 'en' THEN 'Bills and payments' ELSE 'Счета и оплаты' END,
  "updated_at" = now()
FROM "households" AS "household"
WHERE "binding"."role" = 'payments'
  AND "household"."id" = "binding"."household_id"
  AND "binding"."topic_name" IN ('Оплаты', 'Payments');
--> statement-breakpoint
-- The 'chat' role was never bindable.
DELETE FROM "household_topic_bindings" WHERE "role" = 'chat';
