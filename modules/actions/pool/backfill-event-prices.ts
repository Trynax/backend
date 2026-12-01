import { Chain, PoolEventType, Prisma } from '@prisma/client';
import { DAYS_OF_HOURLY_PRICES } from '../../../config';
import { prisma } from '../../../prisma/prisma-client';
import { prismaBulkExecuteOperations } from '../../../prisma/prisma-util';
import { JoinExitEvent, SwapEvent } from '../../../prisma/prisma-types';
import { logger } from '../../common/logger';
import { daysAgo, roundToHour, roundToMidnight } from '../../common/time';
import { updateVolumeAndFees } from './update-volume-and-fees';

const DEFAULT_BATCH_SIZE = 500;
const UPDATE_CHUNK_SIZE = 100;
const MAX_FINITE_PRICE = 1e300;
// Matches finite decimal/scientific strings within float64 exponent range so PostgreSQL double precision casts never throw.
const NUMERIC_STRING_REGEX = '^[+-]?([0-9]+(\\.[0-9]*)?|\\.[0-9]+)([eE][+-]?[0-2]?[0-9]{1,2})?$';

export interface BackfillEventPricesOptions {
    poolIds?: string[];
    types?: PoolEventType[];
    sinceTimestamp?: number;
    batchSize?: number;
    refreshVolumeAndFees?: boolean;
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
              WHERE
                  CASE
                      WHEN (tok->>'amount') ~ ${NUMERIC_STRING_REGEX}
                      THEN (tok->>'amount')::double precision
                      ELSE 0
                  END > 0
                  AND CASE
                      WHEN (tok->>'valueUSD') ~ ${NUMERIC_STRING_REGEX}
                      THEN (tok->>'valueUSD')::double precision
                      ELSE 0
                  END <= 0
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
          ${poolCondition}
          ${sinceCondition}
          ${cursorCondition}
          AND (
              (
                  (e."valueUSD" <= 0 OR e."valueUSD" = 'NaN'::double precision)
                  AND (
                      (
                          CASE
                              WHEN (e.payload->'tokenIn'->>'amount') ~ ${NUMERIC_STRING_REGEX}
                              THEN (e.payload->'tokenIn'->>'amount')::double precision
                              ELSE 0
                          END > 0
                          AND LOWER(e.payload->'tokenIn'->>'address') IN (SELECT address FROM priced_tokens)
                      )
                      OR (
                          CASE
                              WHEN (e.payload->'tokenOut'->>'amount') ~ ${NUMERIC_STRING_REGEX}
                              THEN (e.payload->'tokenOut'->>'amount')::double precision
                              ELSE 0
                          END > 0
                          AND LOWER(e.payload->'tokenOut'->>'address') IN (SELECT address FROM priced_tokens)
                      )
                  )
              )
              OR (
                  CASE
                      WHEN (e.payload->'fee'->>'amount') ~ ${NUMERIC_STRING_REGEX}
                      THEN (e.payload->'fee'->>'amount')::double precision
                      ELSE 0
                  END > 0
                  AND CASE
                      WHEN (e.payload->'fee'->>'valueUSD') ~ ${NUMERIC_STRING_REGEX}
                      THEN (e.payload->'fee'->>'valueUSD')::double precision
                      ELSE 0
                  END <= 0
                  AND LOWER(e.payload->'fee'->>'address') IN (SELECT address FROM priced_tokens)
              )
              OR (
                  e.payload ? 'dynamicFee'
                  AND CASE
                      WHEN (e.payload->'dynamicFee'->>'amount') ~ ${NUMERIC_STRING_REGEX}
                      THEN (e.payload->'dynamicFee'->>'amount')::double precision
                      ELSE 0
                  END > 0
                  AND CASE
                      WHEN (e.payload->'dynamicFee'->>'valueUSD') ~ ${NUMERIC_STRING_REGEX}
                      THEN (e.payload->'dynamicFee'->>'valueUSD')::double precision
                      ELSE 0
                  END <= 0
                  AND LOWER(e.payload->'dynamicFee'->>'address') IN (SELECT address FROM priced_tokens)
              )
              OR (
                  e.payload ? 'surplus'
                  AND CASE
                      WHEN (e.payload->'surplus'->>'amount') ~ ${NUMERIC_STRING_REGEX}
                      THEN (e.payload->'surplus'->>'amount')::double precision
                      ELSE 0
                  END > 0
                  AND CASE
                      WHEN (e.payload->'surplus'->>'valueUSD') ~ ${NUMERIC_STRING_REGEX}
                      THEN (e.payload->'surplus'->>'valueUSD')::double precision
                      ELSE 0
                  END <= 0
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
 * Backfills missing USD valuations on stored pool events (`JOIN`, `EXIT`, `SWAP`) whose tokens
 * did not have a price when the event was originally synced but have a price now.
 *
 * Preserves already-priced token/swap components and resolves each missing token price from:
 * 1) the exact historical bucket in `PrismaTokenPrice`,
 * 2) the nearest historical `PrismaTokenPrice` point in time to `blockTimestamp`, or
 * 3) `PrismaTokenCurrentPrice` if no historical price rows exist.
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

    const hourlyCutoff = daysAgo(DAYS_OF_HOURLY_PRICES);
    const volumeRefreshCutoff = daysAgo(2);
    const updatedPoolIds = new Set<string>();
    const recentSwapPoolIds = new Set<string>();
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

            const operations: Prisma.PrismaPromise<unknown>[] = [];
            for (const event of batch) {
                const updated = await backfillJoinExitEvent(event, resolver);
                if (!updated) continue;

                updatedJoinExitCount += 1;
                updatedPoolIds.add(event.poolId);
                operations.push(
                    prisma.prismaPoolEvent.update({
                        where: { id_chain: { id: event.id, chain } },
                        data: {
                            valueUSD: updated.valueUSD,
                            payload: updated.payload as Prisma.InputJsonValue,
                        },
                    }),
                );
            }

            if (operations.length > 0) {
                await prismaBulkExecuteOperations(operations, true, UPDATE_CHUNK_SIZE);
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

            const operations: Prisma.PrismaPromise<unknown>[] = [];
            for (const event of batch) {
                const updated = await backfillSwapEvent(event, resolver);
                if (!updated) continue;

                updatedSwapCount += 1;
                updatedPoolIds.add(event.poolId);
                if (event.blockTimestamp >= volumeRefreshCutoff) {
                    recentSwapPoolIds.add(event.poolId);
                }
                operations.push(
                    prisma.prismaPoolEvent.update({
                        where: { id_chain: { id: event.id, chain } },
                        data: {
                            valueUSD: updated.valueUSD,
                            payload: updated.payload as Prisma.InputJsonValue,
                        },
                    }),
                );
            }

            if (operations.length > 0) {
                await prismaBulkExecuteOperations(operations, true, UPDATE_CHUNK_SIZE);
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

    if (refreshVolumeAndFees && recentSwapPoolIds.size > 0) {
        await updateVolumeAndFees(chain, Array.from(recentSwapPoolIds));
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
 * Captures the currently priced token addresses (`price > 0`) per chain so callers can diff
 * which tokens transitioned from unpriced to priced across a pricing run.
 */
export async function snapshotPricedTokens(chains: Chain[]): Promise<Map<Chain, Set<string>>> {
    const map = new Map<Chain, Set<string>>();
    for (const chain of chains) {
        map.set(chain, new Set<string>());
    }
    if (chains.length === 0) {
        return map;
    }

    const rows = await prisma.prismaTokenCurrentPrice.findMany({
        where: {
            chain: { in: chains },
            price: { gt: 0, lt: MAX_FINITE_PRICE },
        },
        select: {
            chain: true,
            tokenAddress: true,
        },
    });

    for (const row of rows) {
        const set = map.get(row.chain) ?? new Set<string>();
        set.add(row.tokenAddress.toLowerCase());
        map.set(row.chain, set);
    }

    return map;
}

/**
 * Runs periodic event-price backfill after a token price update on a chain:
 * - All-time `JOIN` / `EXIT` events (small table slice; catches both newly priced tokens and
 *   already-existing unpriced adds/removes regardless of age).
 * - Recent 48h `SWAP` events (heals pool-init/ingest races and keeps 24h/48h volume/fee stats fresh).
 * - All-time `SWAP` events for pools containing any token that just transitioned from unpriced to priced.
 */
export async function backfillEventPricesForPriceUpdate(
    chain: Chain,
    newlyPricedTokenAddresses: string[] = [],
): Promise<BackfillEventPricesResult> {
    const joinExitResult = await backfillEventPrices(chain, {
        types: [PoolEventType.JOIN, PoolEventType.EXIT],
        refreshVolumeAndFees: false,
    });

    const recentSwapResult = await backfillEventPrices(chain, {
        types: [PoolEventType.SWAP],
        sinceTimestamp: daysAgo(2),
    });

    let historicalSwapResult: BackfillEventPricesResult = {
        updatedJoinExitCount: 0,
        updatedSwapCount: 0,
        updatedPoolIds: [],
    };

    const normalizedNewTokens = [...new Set(newlyPricedTokenAddresses.filter(Boolean).map((a) => a.toLowerCase()))];
    if (normalizedNewTokens.length > 0) {
        const poolTokens = await prisma.prismaPoolToken.findMany({
            where: {
                chain,
                address: { in: normalizedNewTokens },
            },
            select: { poolId: true },
            distinct: ['poolId'],
        });
        const affectedPoolIds = poolTokens.map((pt) => pt.poolId);
        if (affectedPoolIds.length > 0) {
            historicalSwapResult = await backfillEventPrices(chain, {
                types: [PoolEventType.SWAP],
                poolIds: affectedPoolIds,
            });
        }
    }

    return {
        updatedJoinExitCount: joinExitResult.updatedJoinExitCount,
        updatedSwapCount: recentSwapResult.updatedSwapCount + historicalSwapResult.updatedSwapCount,
        updatedPoolIds: Array.from(
            new Set([
                ...joinExitResult.updatedPoolIds,
                ...recentSwapResult.updatedPoolIds,
                ...historicalSwapResult.updatedPoolIds,
            ]),
        ),
    };
}

/**
 * Diffs priced tokens before/after a multi-chain price update and runs per-chain event backfill,
 * isolating per-chain failures so one failing chain does not block healthy chains.
 */
export async function backfillEventPricesAfterPriceUpdate(
    chains: Chain[],
    pricedBefore?: Map<Chain, Set<string>>,
): Promise<void> {
    if (chains.length === 0) {
        return;
    }

    let pricedAfter: Map<Chain, Set<string>> | undefined;
    if (pricedBefore) {
        try {
            pricedAfter = await snapshotPricedTokens(chains);
        } catch (error) {
            logger.error('Failed to snapshot priced tokens after price update', { chains, err: error });
        }
    }

    const errors: Error[] = [];
    for (const chain of chains) {
        try {
            const newlyPriced: string[] = [];
            if (pricedBefore && pricedAfter) {
                const beforeSet = pricedBefore.get(chain) ?? new Set<string>();
                const afterSet = pricedAfter.get(chain) ?? new Set<string>();
                for (const address of afterSet) {
                    if (!beforeSet.has(address)) {
                        newlyPriced.push(address);
                    }
                }
            }
            await backfillEventPricesForPriceUpdate(chain, newlyPriced);
        } catch (error) {
            logger.error('Failed to backfill pool event prices for chain', { chain, err: error });
            errors.push(error instanceof Error ? error : new Error(`Unknown error: ${error}`));
        }
    }

    if (errors.length > 0) {
        throw new Error(errors.map((e) => e.message).join(', '));
    }
}
