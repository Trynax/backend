-- Track repaired swap (chain, poolId, dayTimestamp) aggregates durably in the same transaction
-- as the swap update so snapshot, rolling volume/fee, and lifetime refreshes survive failures
-- and retry cleanly on subsequent runs.
CREATE TABLE "PrismaPoolSwapAggregateRefresh" (
    "chain" "Chain" NOT NULL,
    "poolId" TEXT NOT NULL,
    "dayTimestamp" INTEGER NOT NULL,
    "revision" INTEGER NOT NULL DEFAULT 1,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PrismaPoolSwapAggregateRefresh_pkey" PRIMARY KEY ("chain","poolId","dayTimestamp")
);

CREATE INDEX "PrismaPoolSwapAggregateRefresh_chain_dayTimestamp_idx"
ON "PrismaPoolSwapAggregateRefresh"("chain", "dayTimestamp");

-- Partial index covering only SWAP events that still have a missing/zero USD valuation on the swap
-- itself or on a nonzero fee/dynamicFee/surplus field, keeping all-time unpriced swap scans fast.
-- Uses a numeric-positive POSIX regex so every zero representation ("0", "0.0", "0.00", etc.) matches.
CREATE INDEX "PartitionedPoolEvent_unpriced_swap_idx"
ON "PartitionedPoolEvent" ("chain", "blockTimestamp", "blockNumber", "logIndex", "id")
WHERE "type" = 'SWAP'
  AND (
    "valueUSD" <= 0
    OR "valueUSD" = 'NaN'::double precision
    OR (
      COALESCE(payload->'fee'->>'amount', '') ~ '^[[:space:]]*[+]?([0-9]*[1-9][0-9]*(\.[0-9]*)?|0*\.[0-9]*[1-9][0-9]*)([eE][+-]?[0-2]?[0-9]{1,2})?[[:space:]]*$'
      AND NOT (COALESCE(payload->'fee'->>'valueUSD', '') ~ '^[[:space:]]*[+]?([0-9]*[1-9][0-9]*(\.[0-9]*)?|0*\.[0-9]*[1-9][0-9]*)([eE][+-]?[0-2]?[0-9]{1,2})?[[:space:]]*$')
    )
    OR (
      payload ? 'dynamicFee'
      AND COALESCE(payload->'dynamicFee'->>'amount', '') ~ '^[[:space:]]*[+]?([0-9]*[1-9][0-9]*(\.[0-9]*)?|0*\.[0-9]*[1-9][0-9]*)([eE][+-]?[0-2]?[0-9]{1,2})?[[:space:]]*$'
      AND NOT (COALESCE(payload->'dynamicFee'->>'valueUSD', '') ~ '^[[:space:]]*[+]?([0-9]*[1-9][0-9]*(\.[0-9]*)?|0*\.[0-9]*[1-9][0-9]*)([eE][+-]?[0-2]?[0-9]{1,2})?[[:space:]]*$')
    )
    OR (
      payload ? 'surplus'
      AND COALESCE(payload->'surplus'->>'amount', '') ~ '^[[:space:]]*[+]?([0-9]*[1-9][0-9]*(\.[0-9]*)?|0*\.[0-9]*[1-9][0-9]*)([eE][+-]?[0-2]?[0-9]{1,2})?[[:space:]]*$'
      AND NOT (COALESCE(payload->'surplus'->>'valueUSD', '') ~ '^[[:space:]]*[+]?([0-9]*[1-9][0-9]*(\.[0-9]*)?|0*\.[0-9]*[1-9][0-9]*)([eE][+-]?[0-2]?[0-9]{1,2})?[[:space:]]*$')
    )
  );
