-- Notices now go to the topic they are about; the notifications topic has no role left.
-- The Telegram topic itself stays until an admin closes it.
DELETE FROM "household_topic_bindings" WHERE "role" = 'notifications';
