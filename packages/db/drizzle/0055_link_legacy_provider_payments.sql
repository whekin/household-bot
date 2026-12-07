-- Payment records and the provider payments outside them now count as separate money.
-- Until now a member's utilities counted as the larger of the two. Link every unlinked
-- provider payment to its payer's latest utilities payment record in the same month,
-- which keeps that rule for what is already saved: closed months keep the amounts they
-- closed with, and the open month shows what it showed.
UPDATE "utility_vendor_payment_facts" AS "fact"
SET "payment_record_id" = (
  SELECT "payment"."id"
  FROM "payment_records" AS "payment"
  WHERE "payment"."household_id" = "fact"."household_id"
    AND "payment"."cycle_id" = "fact"."cycle_id"
    AND "payment"."member_id" = "fact"."payer_member_id"
    AND "payment"."kind" = 'utilities'
  ORDER BY "payment"."recorded_at" DESC, "payment"."id" DESC
  LIMIT 1
)
WHERE "fact"."payment_record_id" IS NULL
  AND EXISTS (
    SELECT 1
    FROM "payment_records" AS "payment"
    WHERE "payment"."household_id" = "fact"."household_id"
      AND "payment"."cycle_id" = "fact"."cycle_id"
      AND "payment"."member_id" = "fact"."payer_member_id"
      AND "payment"."kind" = 'utilities'
  );
