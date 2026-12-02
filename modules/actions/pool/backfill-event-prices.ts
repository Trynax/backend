import { Chain, PoolEventType, Prisma } from '@prisma/client';
import _ from 'lodash';
import murmurhash from 'murmurhash';
import { DAYS_OF_HOURLY_PRICES } from '../../../config';
import { prisma } from '../../../prisma/prisma-client';
import { JoinExitEvent, SwapEvent } from '../../../prisma/prisma-types';
import { logger } from '../../common/logger';
import { daysAgo, now, roundToHour, roundToMidnight, secondsPerDay } from '../../common/time';
import { eventsRepository } from '../../repositories/events';
import { updateLifetimeValues } from './update-liftetime-values';
import { updateVolumeAndFees } from './update-volume-and-fees';

const DEFAULT_BATCH_SIZE = 500;
const UPDATE_CHUNK_SIZE = 50;
const LOCK_TRANSACTION_TIMEOUT_MS = 15_000;
const AGGREGATE_REFRESH_TIMEOUT_MS = 60_000;
// Separate 2-arg int4 advisory lock namespace ('FREV') so aggregate refresh locks can never collide
// with the 1-arg bigint worker job advisory locks in apps/worker/job-handlers.ts.
const SWAP_AGGREGATE_REFRESH_LOCK_NAMESPACE = 0x46524556;
// Keep poolId chunks strictly below eventsRepository.getDailySwapsStats's < 30 threshold so poolId filtering always applies.
const SNAPSHOT_STATS_POOL_CHUNK_SIZE = 25;
const MAX_FINITE_PRICE = 1e300;
// Matches strictly positive finite decimal/scientific strings so PostgreSQL treats every zero representation
// ("0", "0.0", "0.00", "-0", "0e0", "", NULL, "NaN", negative numbers) identically as non-positive.
// Embedded as a SQL string literal (not a bind parameter) so PostgreSQL matches the exact Const predicate
// in PartitionedPoolEvent_unpriced_swap_idx on both generic and custom query plans.
const POSITIVE_NUMBER_REGEX =
    '^[[:space:]]*[+]?([0-9]*[1-9][0-9]*(\\.[0-9]*)?|0*\\.[0-9]*[1-9][0-9]*)([eE][+-]?[0-2]?[0-9]{1,2})?[[:space:]]*$';
const POSITIVE_NUMBER_REGEX_SQL = Prisma.raw(`'${POSITIVE_NUMBER_REGEX}'`);

export interface BackfillEventPricesOptions {
    poolIds?: string[];
    types?: PoolEventType[];
    sinceTimestamp?: number;
    batchSize?: number;
    refreshVolumeAndFees?: boolean;
    refreshSnapshots?: boolean;
}

export interface BackfillEventPricesResult {
    updatedJoinExitCount: number;
    updatedSwapCount: number;
    updatedPoolIds: string[];
}

interface EventCursor {
    blockTimestamp: number;
    blockNumber: number;
    logIndex: number;
    id: string;
}

interface PricePoint {
    timestamp: number;
    price: number;
}

interface PriceGap {
    lo: PricePoint | null;
    hi: PricePoint | null;
}

function isPositiveFiniteNumber(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function parsePositiveFiniteAmount(raw: unknown): number {
    if (typeof raw === 'number') {
        return Number.isFinite(raw) && raw > 0 ? raw : 0;
    }
    if (typeof raw === 'string' && raw.trim() !== '') {
        const parsed = Number(raw);
        return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
    }
    return 0;
}

function parseExistingUsd(raw: unknown): number {
    if (typeof raw === 'number') {
        return Number.isFinite(raw) && raw > 0 ? raw : 0;
    }
    if (typeof raw === 'string' && raw.trim() !== '') {
        const parsed = Number(raw);
        return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
    }
    return 0;
}

function preferredPriceBucket(blockTimestamp: number, hourlyCutoff: number): number {
    if (blockTimestamp < hourlyCutoff) {
        return roundToMidnight(blockTimestamp);
    }
    return roundToHour(blockTimestamp);
}

function pickNearestPrice(blockTimestamp: number, lo: PricePoint | null, hi: PricePoint | null): number | undefined {
    if (lo && hi) {
        const diffLo = Math.abs(blockTimestamp - lo.timestamp);
        const diffHi = Math.abs(hi.timestamp - blockTimestamp);
        return diffLo <= diffHi ? lo.price : hi.price;
    }
    return lo?.price ?? hi?.price;
}

class EventPriceResolver {
    private readonly exactPrices = new Map<string, number>();
    private readonly currentPrices = new Map<string, number>();
    private readonly gapCache = new Map<string, PriceGap[]>();
    private readonly hourlyCutoff: number;

    constructor(
        private readonly chain: Chain,
        hourlyCutoff: number,
    ) {
        this.hourlyCutoff = hourlyCutoff;
    }

    async preload(tokenAddresses: string[], blockTimestamps: number[]): Promise<void> {
        const normalizedAddresses = [...new Set(tokenAddresses.map((address) => address.toLowerCase()))];
        if (normalizedAddresses.length === 0) {
            return;
        }

        const buckets = [...new Set(blockTimestamps.map((ts) => preferredPriceBucket(ts, this.hourlyCutoff)))];

        const [currentRows, exactRows] = await Promise.all([
            prisma.prismaTokenCurrentPrice.findMany({
                where: {
                    chain: this.chain,
                    tokenAddress: { in: normalizedAddresses },
                    price: { gt: 0, lt: MAX_FINITE_PRICE },
                },
                select: {
                    tokenAddress: true,
                    price: true,
                },
            }),
            buckets.length > 0
                ? prisma.prismaTokenPrice.findMany({
                      where: {
                          chain: this.chain,
                          tokenAddress: { in: normalizedAddresses },
                          timestamp: { in: buckets },
                          price: { gt: 0, lt: MAX_FINITE_PRICE },
                      },
                      select: {
                          tokenAddress: true,
                          timestamp: true,
                          price: true,
                      },
                  })
                : Promise.resolve([]),
        ]);

        for (const row of currentRows) {
            if (isPositiveFiniteNumber(row.price)) {
                this.currentPrices.set(row.tokenAddress.toLowerCase(), row.price);
            }
        }

        for (const row of exactRows) {
            if (isPositiveFiniteNumber(row.price)) {
                this.exactPrices.set(`${row.tokenAddress.toLowerCase()}:${row.timestamp}`, row.price);
            }
        }
    }

    async resolvePrice(tokenAddress: string | undefined, blockTimestamp: number): Promise<number> {
        if (!tokenAddress) {
            return 0;
        }
        const address = tokenAddress.toLowerCase();
        const bucket = preferredPriceBucket(blockTimestamp, this.hourlyCutoff);

        // 1. Exact historical bucket match
        const exact = this.exactPrices.get(`${address}:${bucket}`);
        if (isPositiveFiniteNumber(exact)) {
            return exact;
        }

        // 2. Nearest historical PrismaTokenPrice point (reusing verified empty intervals)
        const nearest = await this.resolveNearestHistoricalPrice(address, blockTimestamp);
        if (isPositiveFiniteNumber(nearest)) {
            return nearest;
        }

        // 3. Fallback to current price when no historical rows exist
        const current = this.currentPrices.get(address);
        return isPositiveFiniteNumber(current) ? current : 0;
    }

    private async resolveNearestHistoricalPrice(address: string, blockTimestamp: number): Promise<number | undefined> {
        const gaps = this.gapCache.get(address) ?? [];
        for (const gap of gaps) {
            if (gap.lo && blockTimestamp === gap.lo.timestamp) {
                return gap.lo.price;
            }
            if (gap.hi && blockTimestamp === gap.hi.timestamp) {
                return gap.hi.price;
            }
            const afterLo = gap.lo === null || blockTimestamp > gap.lo.timestamp;
            const beforeHi = gap.hi === null || blockTimestamp < gap.hi.timestamp;
            if (afterLo && beforeHi) {
                return pickNearestPrice(blockTimestamp, gap.lo, gap.hi);
            }
        }

        const [beforeRow, afterRow] = await Promise.all([
            prisma.prismaTokenPrice.findFirst({
                where: {
                    chain: this.chain,
                    tokenAddress: address,
                    timestamp: { lte: blockTimestamp },
                    price: { gt: 0, lt: MAX_FINITE_PRICE },
                },
                orderBy: { timestamp: 'desc' },
                select: { timestamp: true, price: true },
            }),
            prisma.prismaTokenPrice.findFirst({
                where: {
                    chain: this.chain,
                    tokenAddress: address,
                    timestamp: { gte: blockTimestamp },
                    price: { gt: 0, lt: MAX_FINITE_PRICE },
                },
                orderBy: { timestamp: 'asc' },
                select: { timestamp: true, price: true },
            }),
        ]);

        const lo = beforeRow && isPositiveFiniteNumber(beforeRow.price) ? beforeRow : null;
        const hi = afterRow && isPositiveFiniteNumber(afterRow.price) ? afterRow : null;

        gaps.push({ lo, hi });
        this.gapCache.set(address, gaps);

        return pickNearestPrice(blockTimestamp, lo, hi);
    }
}

function buildCursorCondition(cursor?: EventCursor): Prisma.Sql {
    if (!cursor) {
        return Prisma.empty;
    }
    return Prisma.sql`AND (e."blockTimestamp", e."blockNumber", e."logIndex", e.id) > (${cursor.blockTimestamp}, ${cursor.blockNumber}, ${cursor.logIndex}, ${cursor.id})`;
}

async function fetchUnpricedJoinExitBatch(
    chain: Chain,
    joinExitTypes: PoolEventType[],
    normalizedPoolIds: string[] | undefined,
    sinceTimestamp: number | undefined,
    batchSize: number,
    cursor?: EventCursor,
): Promise<JoinExitEvent[]> {
    const typeCondition =
        joinExitTypes.length === 1
            ? Prisma.sql`AND e.type = ${joinExitTypes[0]}::"PoolEventType"`
            : Prisma.sql`AND e.type IN ('JOIN', 'EXIT')`;
    const poolCondition = normalizedPoolIds ? Prisma.sql`AND e."poolId" = ANY(${normalizedPoolIds})` : Prisma.empty;
    const sinceCondition =
        sinceTimestamp !== undefined ? Prisma.sql`AND e."blockTimestamp" >= ${sinceTimestamp}` : Prisma.empty;
    const cursorCondition = buildCursorCondition(cursor);

    return prisma.$queryRaw<JoinExitEvent[]>(Prisma.sql`
        WITH priced_tokens AS (
            SELECT LOWER("tokenAddress") AS address
            FROM "PrismaTokenCurrentPrice"
            WHERE chain = ${chain}::"Chain"
              AND price > 0
              AND price <> 'NaN'::double precision
              AND price <> 'Infinity'::double precision
        )
        SELECT
            e.id,
            e.tx,
            e.type,
            e.chain,
            e."poolId",
            e."userAddress",
            e."blockNumber",
            e."blockTimestamp",
            e."logIndex",
            e."protocolVersion",
            e."valueUSD",
            e.payload
        FROM "PartitionedPoolEvent" e
        WHERE e.chain = ${chain}::"Chain"
          ${typeCondition}
          ${poolCondition}
          ${sinceCondition}
          ${cursorCondition}
          AND jsonb_typeof(e.payload->'tokens') = 'array'
          AND EXISTS (
              SELECT 1
              FROM jsonb_array_elements(e.payload->'tokens') AS tok
              WHERE COALESCE(tok->>'amount', '') ~ ${POSITIVE_NUMBER_REGEX_SQL}
                AND NOT (COALESCE(tok->>'valueUSD', '') ~ ${POSITIVE_NUMBER_REGEX_SQL})
                AND LOWER(tok->>'address') IN (SELECT address FROM priced_tokens)
          )
        ORDER BY e."blockTimestamp" ASC, e."blockNumber" ASC, e."logIndex" ASC, e.id ASC
        LIMIT ${batchSize}
    `);
}

async function fetchUnpricedSwapBatch(
    chain: Chain,
    normalizedPoolIds: string[] | undefined,
    sinceTimestamp: number | undefined,
    batchSize: number,
    cursor?: EventCursor,
): Promise<SwapEvent[]> {
    const poolCondition = normalizedPoolIds ? Prisma.sql`AND e."poolId" = ANY(${normalizedPoolIds})` : Prisma.empty;
    const sinceCondition =
        sinceTimestamp !== undefined ? Prisma.sql`AND e."blockTimestamp" >= ${sinceTimestamp}` : Prisma.empty;
    const cursorCondition = buildCursorCondition(cursor);

    return prisma.$queryRaw<SwapEvent[]>(Prisma.sql`
        WITH priced_tokens AS (
            SELECT LOWER("tokenAddress") AS address
            FROM "PrismaTokenCurrentPrice"
            WHERE chain = ${chain}::"Chain"
              AND price > 0
              AND price <> 'NaN'::double precision
              AND price <> 'Infinity'::double precision
        )
        SELECT
            e.id,
            e.tx,
            e.type,
            e.chain,
            e."poolId",
            e."userAddress",
            e."blockNumber",
            e."blockTimestamp",
            e."logIndex",
            e."protocolVersion",
            e."valueUSD",
            e.payload
        FROM "PartitionedPoolEvent" e
        WHERE e.chain = ${chain}::"Chain"
          AND e.type = 'SWAP'
          -- Matches PartitionedPoolEvent_unpriced_swap_idx predicate byte-for-byte so all-time scans stay indexed.
          AND (
              e."valueUSD" <= 0
              OR e."valueUSD" = 'NaN'::double precision
              OR (
                  COALESCE(e.payload->'fee'->>'amount', '') ~ ${POSITIVE_NUMBER_REGEX_SQL}
                  AND NOT (COALESCE(e.payload->'fee'->>'valueUSD', '') ~ ${POSITIVE_NUMBER_REGEX_SQL})
              )
              OR (
                  e.payload ? 'dynamicFee'
                  AND COALESCE(e.payload->'dynamicFee'->>'amount', '') ~ ${POSITIVE_NUMBER_REGEX_SQL}
                  AND NOT (COALESCE(e.payload->'dynamicFee'->>'valueUSD', '') ~ ${POSITIVE_NUMBER_REGEX_SQL})
              )
              OR (
                  e.payload ? 'surplus'
                  AND COALESCE(e.payload->'surplus'->>'amount', '') ~ ${POSITIVE_NUMBER_REGEX_SQL}
                  AND NOT (COALESCE(e.payload->'surplus'->>'valueUSD', '') ~ ${POSITIVE_NUMBER_REGEX_SQL})
              )
          )
          ${poolCondition}
          ${sinceCondition}
          ${cursorCondition}
          AND (
              (
                  (e."valueUSD" <= 0 OR e."valueUSD" = 'NaN'::double precision)
                  AND (
                      (
                          COALESCE(e.payload->'tokenIn'->>'amount', '') ~ ${POSITIVE_NUMBER_REGEX_SQL}
                          AND LOWER(e.payload->'tokenIn'->>'address') IN (SELECT address FROM priced_tokens)
                      )
                      OR (
                          COALESCE(e.payload->'tokenOut'->>'amount', '') ~ ${POSITIVE_NUMBER_REGEX_SQL}
                          AND LOWER(e.payload->'tokenOut'->>'address') IN (SELECT address FROM priced_tokens)
                      )
                  )
              )
              OR (
                  COALESCE(e.payload->'fee'->>'amount', '') ~ ${POSITIVE_NUMBER_REGEX_SQL}
                  AND NOT (COALESCE(e.payload->'fee'->>'valueUSD', '') ~ ${POSITIVE_NUMBER_REGEX_SQL})
                  AND LOWER(e.payload->'fee'->>'address') IN (SELECT address FROM priced_tokens)
              )
              OR (
                  e.payload ? 'dynamicFee'
                  AND COALESCE(e.payload->'dynamicFee'->>'amount', '') ~ ${POSITIVE_NUMBER_REGEX_SQL}
                  AND NOT (COALESCE(e.payload->'dynamicFee'->>'valueUSD', '') ~ ${POSITIVE_NUMBER_REGEX_SQL})
                  AND LOWER(e.payload->'dynamicFee'->>'address') IN (SELECT address FROM priced_tokens)
              )
              OR (
                  e.payload ? 'surplus'
                  AND COALESCE(e.payload->'surplus'->>'amount', '') ~ ${POSITIVE_NUMBER_REGEX_SQL}
                  AND NOT (COALESCE(e.payload->'surplus'->>'valueUSD', '') ~ ${POSITIVE_NUMBER_REGEX_SQL})
                  AND LOWER(e.payload->'surplus'->>'address') IN (SELECT address FROM priced_tokens)
              )
          )
        ORDER BY e."blockTimestamp" ASC, e."blockNumber" ASC, e."logIndex" ASC, e.id ASC
        LIMIT ${batchSize}
    `);
}

function collectMissingJoinExitTokens(events: JoinExitEvent[]): string[] {
    const addresses = new Set<string>();
    for (const event of events) {
        for (const token of event.payload?.tokens ?? []) {
            if (parsePositiveFiniteAmount(token.amount) > 0 && parseExistingUsd(token.valueUSD) === 0) {
                if (token.address) {
                    addresses.add(token.address.toLowerCase());
                }
            }
        }
    }
    return [...addresses];
}

function collectMissingSwapTokens(events: SwapEvent[]): string[] {
    const addresses = new Set<string>();
    for (const event of events) {
        const payload = event.payload;
        if (!payload) continue;

        if (parseExistingUsd(event.valueUSD) === 0) {
            if (parsePositiveFiniteAmount(payload.tokenIn?.amount) > 0 && payload.tokenIn?.address) {
                addresses.add(payload.tokenIn.address.toLowerCase());
            }
            if (parsePositiveFiniteAmount(payload.tokenOut?.amount) > 0 && payload.tokenOut?.address) {
                addresses.add(payload.tokenOut.address.toLowerCase());
            }
        }
        if (
            parsePositiveFiniteAmount(payload.fee?.amount) > 0 &&
            parseExistingUsd(payload.fee?.valueUSD) === 0 &&
            payload.fee?.address
        ) {
            addresses.add(payload.fee.address.toLowerCase());
        }
        if (
            payload.dynamicFee &&
            parsePositiveFiniteAmount(payload.dynamicFee.amount) > 0 &&
            parseExistingUsd(payload.dynamicFee.valueUSD) === 0 &&
            payload.dynamicFee.address
        ) {
            addresses.add(payload.dynamicFee.address.toLowerCase());
        }
        if (
            payload.surplus &&
            parsePositiveFiniteAmount(payload.surplus.amount) > 0 &&
            parseExistingUsd(payload.surplus.valueUSD) === 0 &&
            payload.surplus.address
        ) {
            addresses.add(payload.surplus.address.toLowerCase());
        }
    }
    return [...addresses];
}

function asJsonRecord(value: unknown): Record<string, unknown> {
    if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
        return value as Record<string, unknown>;
    }
    return {};
}

async function backfillJoinExitEvent(
    event: JoinExitEvent,
    resolver: EventPriceResolver,
): Promise<{ valueUSD: number; payload: Prisma.InputJsonValue } | null> {
    const existingTokens = event.payload?.tokens;
    if (!Array.isArray(existingTokens) || existingTokens.length === 0) {
        return null;
    }

    let changed = false;
    const updatedTokens = await Promise.all(
        existingTokens.map(async (token) => {
            const existingValueUSD = parseExistingUsd(token.valueUSD);
            if (existingValueUSD > 0) {
                return token;
            }
            const amount = parsePositiveFiniteAmount(token.amount);
            if (amount === 0) {
                return token;
            }
            const price = await resolver.resolvePrice(token.address, event.blockTimestamp);
            const valueUSD = amount * price;
            if (!isPositiveFiniteNumber(valueUSD)) {
                return token;
            }
            changed = true;
            return {
                ...token,
                valueUSD,
            };
        }),
    );

    if (!changed) {
        return null;
    }

    const totalValueUSD = updatedTokens.reduce((acc, token) => acc + parseExistingUsd(token.valueUSD), 0);
    return {
        valueUSD: totalValueUSD,
        payload: {
            ...asJsonRecord(event.payload),
            tokens: updatedTokens,
        } as Prisma.InputJsonValue,
    };
}

async function backfillSwapEvent(
    event: SwapEvent,
    resolver: EventPriceResolver,
): Promise<{ valueUSD: number; payload: Prisma.InputJsonValue } | null> {
    const payload = event.payload;
    if (!payload) {
        return null;
    }

    let changed = false;
    let valueUSD = parseExistingUsd(event.valueUSD);

    if (valueUSD === 0) {
        const tokenInAmount = parsePositiveFiniteAmount(payload.tokenIn?.amount);
        const tokenOutAmount = parsePositiveFiniteAmount(payload.tokenOut?.amount);
        let computed = 0;
        if (tokenInAmount > 0) {
            const tokenInPrice = await resolver.resolvePrice(payload.tokenIn?.address, event.blockTimestamp);
            const inValue = tokenInAmount * tokenInPrice;
            if (isPositiveFiniteNumber(inValue)) {
                computed = inValue;
            }
        }
        if (computed === 0 && tokenOutAmount > 0) {
            const tokenOutPrice = await resolver.resolvePrice(payload.tokenOut?.address, event.blockTimestamp);
            const outValue = tokenOutAmount * tokenOutPrice;
            if (isPositiveFiniteNumber(outValue)) {
                computed = outValue;
            }
        }
        if (isPositiveFiniteNumber(computed)) {
            valueUSD = computed;
            changed = true;
        }
    }

    let fee = payload.fee;
    if (fee && parsePositiveFiniteAmount(fee.amount) > 0 && parseExistingUsd(fee.valueUSD) === 0) {
        const feePrice = await resolver.resolvePrice(fee.address, event.blockTimestamp);
        const feeValueUSD = parsePositiveFiniteAmount(fee.amount) * feePrice;
        if (isPositiveFiniteNumber(feeValueUSD)) {
            fee = { ...fee, valueUSD: String(feeValueUSD) };
            changed = true;
        }
    }

    let dynamicFee = payload.dynamicFee;
    if (dynamicFee && parsePositiveFiniteAmount(dynamicFee.amount) > 0 && parseExistingUsd(dynamicFee.valueUSD) === 0) {
        const dynamicFeePrice = await resolver.resolvePrice(dynamicFee.address, event.blockTimestamp);
        const dynamicFeeValueUSD = parsePositiveFiniteAmount(dynamicFee.amount) * dynamicFeePrice;
        if (isPositiveFiniteNumber(dynamicFeeValueUSD)) {
            dynamicFee = { ...dynamicFee, valueUSD: String(dynamicFeeValueUSD) };
            changed = true;
        }
    }

    let surplus = payload.surplus;
    if (surplus && parsePositiveFiniteAmount(surplus.amount) > 0 && parseExistingUsd(surplus.valueUSD) === 0) {
        const surplusPrice = await resolver.resolvePrice(surplus.address, event.blockTimestamp);
        const surplusValueUSD = parsePositiveFiniteAmount(surplus.amount) * surplusPrice;
        if (isPositiveFiniteNumber(surplusValueUSD)) {
            surplus = { ...surplus, valueUSD: String(surplusValueUSD) };
            changed = true;
        }
    }

    if (!changed) {
        return null;
    }

    return {
        valueUSD,
        payload: {
            ...asJsonRecord(payload),
            fee,
            ...(dynamicFee ? { dynamicFee } : {}),
            ...(surplus ? { surplus } : {}),
        } as Prisma.InputJsonValue,
    };
}

/**
 * Locks candidate event rows in deterministic `id ASC` order (`SELECT ... FOR UPDATE`), merges only
 * fields that are still unpriced on the live row using the already-warmed resolver, and persists
 * updates within the same transaction so overlapping backfills can never clobber each other's valuations.
 *
 * When `recordSwapAggregateRefreshes` is true, also durably records each repaired swap's
 * `(chain, poolId, dayTimestamp)` in `PrismaPoolSwapAggregateRefresh` within the same transaction
 * so snapshot, rolling volume/fee, and lifetime refreshes survive crashes/failures and retry cleanly.
 */
async function applyLockedEventUpdates<T extends JoinExitEvent | SwapEvent>(
    chain: Chain,
    candidateIds: string[],
    mergeEvent: (event: T) => Promise<{ valueUSD: number; payload: Prisma.InputJsonValue } | null>,
    recordSwapAggregateRefreshes: boolean,
): Promise<T[]> {
    const updatedEvents: T[] = [];
    const chunks = _.chunk(candidateIds, UPDATE_CHUNK_SIZE);

    for (const chunkIds of chunks) {
        const sortedChunkIds = [...chunkIds].sort();
        const chunkUpdated = await prisma.$transaction(
            async (tx) => {
                const lockedRows = await tx.$queryRaw<T[]>(Prisma.sql`
                    SELECT
                        id,
                        tx,
                        type,
                        chain,
                        "poolId",
                        "userAddress",
                        "blockNumber",
                        "blockTimestamp",
                        "logIndex",
                        "protocolVersion",
                        "valueUSD",
                        payload
                    FROM "PartitionedPoolEvent"
                    WHERE chain = ${chain}::"Chain"
                      AND id = ANY(${sortedChunkIds})
                    ORDER BY id ASC
                    FOR UPDATE
                `);

                const committed: T[] = [];
                const writes: Promise<unknown>[] = [];
                for (const liveEvent of lockedRows) {
                    const merged = await mergeEvent(liveEvent);
                    if (!merged) continue;

                    committed.push(liveEvent);
                    writes.push(
                        tx.prismaPoolEvent.update({
                            where: { id_chain: { id: liveEvent.id, chain } },
                            data: {
                                valueUSD: merged.valueUSD,
                                payload: merged.payload,
                            },
                        }),
                    );
                }

                if (writes.length > 0) {
                    await Promise.all(writes);
                }

                if (recordSwapAggregateRefreshes && committed.length > 0) {
                    const uniquePoolDays = new Map<string, { poolId: string; dayTimestamp: number }>();
                    for (const liveEvent of committed) {
                        const dayTimestamp = roundToMidnight(liveEvent.blockTimestamp);
                        uniquePoolDays.set(`${liveEvent.poolId}:${dayTimestamp}`, {
                            poolId: liveEvent.poolId,
                            dayTimestamp,
                        });
                    }
                    const sortedPoolDays = Array.from(uniquePoolDays.values()).sort(
                        (a, b) => a.poolId.localeCompare(b.poolId) || a.dayTimestamp - b.dayTimestamp,
                    );
                    for (const { poolId, dayTimestamp } of sortedPoolDays) {
                        await tx.prismaPoolSwapAggregateRefresh.upsert({
                            where: {
                                chain_poolId_dayTimestamp: { chain, poolId, dayTimestamp },
                            },
                            create: {
                                chain,
                                poolId,
                                dayTimestamp,
                                revision: 1,
                            },
                            update: {
                                revision: { increment: 1 },
                            },
                        });
                    }
                }

                return committed;
            },
            { timeout: LOCK_TRANSACTION_TIMEOUT_MS },
        );

        updatedEvents.push(...chunkUpdated);
    }

    return updatedEvents;
}

/**
 * Drains durable pending `(chain, poolId, dayTimestamp)` aggregate refresh markers recorded when swaps
 * were repaired, serialized per chain via `pg_advisory_xact_lock` inside a single transaction so an
 * older refresh can never read stale daily totals and later overwrite a newer refresh's snapshot or
 * lifetime metrics:
 * - Acquires `pg_advisory_xact_lock` for the chain before reading markers or swap stats.
 * - Refreshes rolling 24h/48h volume & fees for pools with pending days within the last 48h.
 * - Recomputes swap aggregate columns (`volume24h`, `fees24h`, `surplus24h`, `swapsCount`) on existing
 *   daily `PrismaPoolSnapshot` rows without overwriting historical TVL, share counts, or balances.
 * - Refreshes pool lifetime totals (`lifetimeVolume`, `lifetimeSwapFees`, `swapsCount`).
 * - Clears each pending marker only after all refreshes succeed AND only if its `revision` has not
 *   been bumped by a concurrent swap repair in the meantime.
 */
async function drainPendingSwapAggregateRefreshes(
    chain: Chain,
    normalizedPoolIds: string[] | undefined,
    options: { refreshVolumeAndFees: boolean; refreshSnapshots: boolean },
): Promise<void> {
    if (!options.refreshVolumeAndFees && !options.refreshSnapshots) {
        return;
    }

    const chainLockKey = murmurhash.v3(chain) | 0;
    await prisma.$transaction(
        async (tx) => {
            await tx.$executeRaw`SELECT pg_advisory_xact_lock(${SWAP_AGGREGATE_REFRESH_LOCK_NAMESPACE}::int4, ${chainLockKey}::int4)`;

            const pending = await tx.prismaPoolSwapAggregateRefresh.findMany({
                where: {
                    chain,
                    ...(normalizedPoolIds ? { poolId: { in: normalizedPoolIds } } : {}),
                },
                orderBy: [{ poolId: 'asc' }, { dayTimestamp: 'asc' }],
            });
            if (pending.length === 0) {
                return;
            }

            const currentTimestamp = now();
            const recentCutoffDay = roundToMidnight(daysAgo(2));
            const eligibleRows = pending.filter((row) => row.dayTimestamp >= 0 && row.dayTimestamp <= currentTimestamp);
            if (eligibleRows.length === 0) {
                return;
            }

            const recentSwapPoolIds = Array.from(
                new Set(eligibleRows.filter((row) => row.dayTimestamp >= recentCutoffDay).map((row) => row.poolId)),
            );
            const affectedSwapDaysByDay = new Map<number, Set<string>>();
            const allPoolIds = new Set<string>();
            for (const row of eligibleRows) {
                allPoolIds.add(row.poolId);
                const poolsForDay = affectedSwapDaysByDay.get(row.dayTimestamp) ?? new Set<string>();
                poolsForDay.add(row.poolId);
                affectedSwapDaysByDay.set(row.dayTimestamp, poolsForDay);
            }

            if (options.refreshVolumeAndFees && recentSwapPoolIds.length > 0) {
                await updateVolumeAndFees(chain, recentSwapPoolIds, eventsRepository, tx);
            }

            if (options.refreshSnapshots) {
                const snapshotUpdates: Promise<unknown>[] = [];
                for (const [day, poolIdsSet] of affectedSwapDaysByDay.entries()) {
                    const poolChunks = _.chunk(Array.from(poolIdsSet), SNAPSHOT_STATS_POOL_CHUNK_SIZE);
                    for (const poolChunk of poolChunks) {
                        const dailyStats = await eventsRepository.getDailySwapsStats(
                            chain,
                            day,
                            day + secondsPerDay - 1,
                            poolChunk,
                            tx,
                        );
                        for (const stat of dailyStats) {
                            if (stat.timestamp !== day || !poolIdsSet.has(stat.poolId)) {
                                continue;
                            }
                            snapshotUpdates.push(
                                tx.prismaPoolSnapshot.updateMany({
                                    where: {
                                        id: `${stat.poolId}-${day}`,
                                        chain,
                                    },
                                    data: {
                                        volume24h: Number(stat.volume24h || 0),
                                        fees24h: Number(stat.fees24h || 0),
                                        surplus24h: Number(stat.surplus24h || 0),
                                        swapsCount: Number(stat.swapsCount || 0),
                                    },
                                }),
                            );
                        }
                    }
                }

                for (const chunk of _.chunk(snapshotUpdates, 100)) {
                    await Promise.all(chunk);
                }

                await updateLifetimeValues(chain, Array.from(allPoolIds), tx);
            }

            // Only clear durable refresh markers once BOTH rolling and snapshot/lifetime refreshes succeeded.
            // Uses the same deterministic (poolId ASC, dayTimestamp ASC) order as applyLockedEventUpdates.
            if (options.refreshVolumeAndFees && options.refreshSnapshots) {
                for (const row of eligibleRows) {
                    await tx.prismaPoolSwapAggregateRefresh.deleteMany({
                        where: {
                            chain,
                            poolId: row.poolId,
                            dayTimestamp: row.dayTimestamp,
                            revision: row.revision,
                        },
                    });
                }
            }
        },
        { timeout: AGGREGATE_REFRESH_TIMEOUT_MS },
    );
}

/**
 * Backfills missing USD valuations on stored pool events (`JOIN`, `EXIT`, `SWAP`) whose tokens
 * did not have a price when the event was originally synced but have a price now.
 *
 * Preserves already-priced token/swap components under a row-level `FOR UPDATE` lock-and-merge
 * and resolves each missing token price from:
 * 1) the exact historical bucket in `PrismaTokenPrice`,
 * 2) the nearest historical `PrismaTokenPrice` point in time to `blockTimestamp`, or
 * 3) `PrismaTokenCurrentPrice` if no historical price rows exist.
 *
 * Swap repairs durably enqueue `(chain, poolId, dayTimestamp)` in the same transaction, and pending
 * aggregate refreshes (rolling 24h/48h volume & fees, daily snapshot swap aggregates, and lifetime
 * totals) are drained on every swap-enabled run so failures retry independently.
 */
export async function backfillEventPrices(
    chain: Chain,
    options: BackfillEventPricesOptions = {},
): Promise<BackfillEventPricesResult> {
    const normalizedPoolIds =
        options.poolIds !== undefined
            ? [...new Set(options.poolIds.filter(Boolean).map((id) => id.toLowerCase()))]
            : undefined;
    if (normalizedPoolIds && normalizedPoolIds.length === 0) {
        return { updatedJoinExitCount: 0, updatedSwapCount: 0, updatedPoolIds: [] };
    }

    const requestedTypes = options.types ?? [PoolEventType.JOIN, PoolEventType.EXIT, PoolEventType.SWAP];
    const joinExitTypes = requestedTypes.filter((t) => t === PoolEventType.JOIN || t === PoolEventType.EXIT);
    const includeSwaps = requestedTypes.includes(PoolEventType.SWAP);
    const batchSize = Math.max(1, options.batchSize ?? DEFAULT_BATCH_SIZE);
    const refreshVolumeAndFees = options.refreshVolumeAndFees ?? true;
    const refreshSnapshots = options.refreshSnapshots ?? true;

    const hourlyCutoff = daysAgo(DAYS_OF_HOURLY_PRICES);
    const updatedPoolIds = new Set<string>();
    let updatedJoinExitCount = 0;
    let updatedSwapCount = 0;

    if (joinExitTypes.length > 0) {
        let cursor: EventCursor | undefined;
        while (true) {
            const batch = await fetchUnpricedJoinExitBatch(
                chain,
                joinExitTypes,
                normalizedPoolIds,
                options.sinceTimestamp,
                batchSize,
                cursor,
            );
            if (batch.length === 0) {
                break;
            }

            const resolver = new EventPriceResolver(chain, hourlyCutoff);
            await resolver.preload(
                collectMissingJoinExitTokens(batch),
                batch.map((event) => event.blockTimestamp),
            );

            // Resolve prices and warm nearest-historical gap caches outside any row lock.
            const candidateIds: string[] = [];
            for (const event of batch) {
                const preview = await backfillJoinExitEvent(event, resolver);
                if (preview) {
                    candidateIds.push(event.id);
                }
            }

            if (candidateIds.length > 0) {
                const committed = await applyLockedEventUpdates<JoinExitEvent>(
                    chain,
                    candidateIds,
                    (liveEvent) => backfillJoinExitEvent(liveEvent, resolver),
                    false,
                );
                for (const event of committed) {
                    updatedJoinExitCount += 1;
                    updatedPoolIds.add(event.poolId);
                }
            }

            if (batch.length < batchSize) {
                break;
            }
            const last = batch[batch.length - 1];
            cursor = {
                blockTimestamp: last.blockTimestamp,
                blockNumber: last.blockNumber,
                logIndex: last.logIndex,
                id: last.id,
            };
        }
    }

    if (includeSwaps) {
        let cursor: EventCursor | undefined;
        while (true) {
            const batch = await fetchUnpricedSwapBatch(
                chain,
                normalizedPoolIds,
                options.sinceTimestamp,
                batchSize,
                cursor,
            );
            if (batch.length === 0) {
                break;
            }

            const resolver = new EventPriceResolver(chain, hourlyCutoff);
            await resolver.preload(
                collectMissingSwapTokens(batch),
                batch.map((event) => event.blockTimestamp),
            );

            // Resolve prices and warm nearest-historical gap caches outside any row lock.
            const candidateIds: string[] = [];
            for (const event of batch) {
                const preview = await backfillSwapEvent(event, resolver);
                if (preview) {
                    candidateIds.push(event.id);
                }
            }

            if (candidateIds.length > 0) {
                const committed = await applyLockedEventUpdates<SwapEvent>(
                    chain,
                    candidateIds,
                    (liveEvent) => backfillSwapEvent(liveEvent, resolver),
                    true,
                );
                for (const event of committed) {
                    updatedSwapCount += 1;
                    updatedPoolIds.add(event.poolId);
                }
            }

            if (batch.length < batchSize) {
                break;
            }
            const last = batch[batch.length - 1];
            cursor = {
                blockTimestamp: last.blockTimestamp,
                blockNumber: last.blockNumber,
                logIndex: last.logIndex,
                id: last.id,
            };
        }

        // Always drain pending swap aggregate refreshes even when 0 new unpriced swaps were found
        // in this run so a prior failed snapshot/volume/lifetime refresh retries cleanly.
        await drainPendingSwapAggregateRefreshes(chain, normalizedPoolIds, {
            refreshVolumeAndFees,
            refreshSnapshots,
        });
    }

    if (updatedJoinExitCount > 0 || updatedSwapCount > 0) {
        logger.info('Backfilled pool event USD prices', {
            chain,
            updatedJoinExitCount,
            updatedSwapCount,
            poolCount: updatedPoolIds.size,
        });
    }

    return {
        updatedJoinExitCount,
        updatedSwapCount,
        updatedPoolIds: Array.from(updatedPoolIds),
    };
}

/**
 * Runs all-time event-price backfill (`JOIN`, `EXIT`, and indexed unpriced `SWAP` events)
 * across every configured chain, isolating per-chain failures so one failing chain does not
 * block healthy chains.
 */
export async function backfillEventPricesForChains(chains: Chain[]): Promise<void> {
    if (chains.length === 0) {
        return;
    }

    const errors: Error[] = [];
    for (const chain of chains) {
        try {
            await backfillEventPrices(chain);
        } catch (error) {
            logger.error('Failed to backfill pool event prices for chain', { chain, err: error });
            errors.push(error instanceof Error ? error : new Error(`Unknown error: ${error}`));
        }
    }

    if (errors.length > 0) {
        throw new Error(errors.map((e) => e.message).join(', '));
    }
}
