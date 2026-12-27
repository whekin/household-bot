DROP INDEX "purchase_messages_household_tg_message_unique";--> statement-breakpoint
DROP INDEX "purchase_messages_household_tg_update_unique";--> statement-breakpoint
ALTER TABLE "purchase_messages" ADD COLUMN "message_item" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "purchase_messages_household_tg_message_unique" ON "purchase_messages" USING btree ("household_id","telegram_chat_id","telegram_message_id","message_item");--> statement-breakpoint
CREATE UNIQUE INDEX "purchase_messages_household_tg_update_unique" ON "purchase_messages" USING btree ("household_id","telegram_update_id","message_item");