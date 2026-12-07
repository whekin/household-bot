-- Payment records and the provider payments outside them now count as separate money.
-- Until now a member's utilities counted as the larger of the two. Link every unlinked
-- provider payment to its payer's latest utilities payment record in the same month
-- (one that holds money and is not a rounding or confirmation receipt), which keeps
-- that rule for what is already saved: closed months keep the amounts they closed
-- with, and the open month shows what it showed. This takes in payments off the plan
-- or carrying a gift too, which their payers then can no longer take back on their own.
UPDATE "utility_vendor_payment_facts" AS "fact"
SET "payment_record_id" = "target"."id"
FROM (
  SELECT DISTINCT ON ("payment"."household_id", "payment"."cycle_id", "payment"."member_id")
    "payment"."id",
    "payment"."household_id",
    "payment"."cycle_id",
    "payment"."member_id"
  FROM "payment_records" AS "payment"
  WHERE "payment"."kind" = 'utilities'
    AND "payment"."amount_minor" > 0
    AND coalesce("payment"."idempotency_key", '') NOT LIKE 'utility-rounding:%'
    AND coalesce("payment"."idempotency_key", '') NOT LIKE 'utility-confirmation:%'
  ORDER BY
    "payment"."household_id",
    "payment"."cycle_id",
    "payment"."member_id",
    "payment"."recorded_at" DESC,
    "payment"."id" DESC
) AS "target"
WHERE "fact"."payment_record_id" IS NULL
  AND "target"."household_id" = "fact"."household_id"
  AND "target"."cycle_id" = "fact"."cycle_id"
  AND "target"."member_id" = "fact"."payer_member_id";
