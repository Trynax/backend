import { Prisma, Chain, PoolEventType } from '@prisma/client';
import { prisma } from '../../../prisma/prisma-client';
import { JoinExitEvent, SwapEvent } from '../../../prisma/prisma-types';
import type { RawQueryClient, SwapStats } from './types';
import { daysAgo, now } from '../../common/time';
import { normalizeAddress } from '../../web3/addresses';

const orderBy: Prisma.PrismaPoolEventOrderByWithRelationInput[] = [
    { blockTimestamp: 'desc' },
    { blockNumber: 'desc' },
    { logIndex: 'desc' },
];

export const eventsRepository = {
    getEvents: async ({
        chain,
        poolId,
        poolIdIn,
        eventType,
        eventTypeIn,
        userAddress,
        limit,
        offset,
    }: {
        chain: Chain;
        poolId?: string;
        poolIdIn?: string[];
        eventType?: PoolEventType;
        eventTypeIn?: PoolEventType[];
        userAddress?: string;
        limit?: number;
        offset?: number;
    }): Promise<(SwapEvent | JoinExitEvent)[]> => {
        // Defaults
        limit = Math.min(1000, limit ?? 1000); // Limiting to 1000 events
        offset = offset ?? 0;

        const normalizedPoolIds = poolIdIn?.filter(Boolean).map((id) => normalizeAddress(id));
        const normalizedTypes = eventTypeIn?.filter(Boolean);

        const where: Prisma.PrismaPoolEventWhereInput = {
            chain,
            ...(poolId
                ? { poolId: normalizeAddress(poolId) }
                : normalizedPoolIds && normalizedPoolIds.length === 1
                  ? { poolId: normalizedPoolIds[0] }
                  : normalizedPoolIds && normalizedPoolIds.length > 1
                    ? { poolId: { in: normalizedPoolIds } }
                    : {}),
            ...(userAddress ? { userAddress: normalizeAddress(userAddress) } : {}),
            ...(eventType
                ? { type: eventType }
                : normalizedTypes && normalizedTypes.length === 1
                  ? { type: normalizedTypes[0] }
                  : normalizedTypes && normalizedTypes.length > 1
                    ? { type: { in: normalizedTypes } }
                    : {}),
        };

        const dbEvents = await prisma.prismaPoolEvent.findMany({
            where,
            take: limit,
            skip: offset,
            orderBy,
        });

        const results = dbEvents.map((event) =>
            event.type === 'SWAP' ? (event as SwapEvent) : (event as JoinExitEvent),
        );

        return results;
    },
    getLatestEvent: async ({
        chain,
        protocolVersion,
        types,
        timestamp,
        block,
        poolId,
    }: {
        chain: Chain;
        protocolVersion?: number;
        types?: PoolEventType[];
        timestamp?: number;
        block?: number;
        poolId?: string;
    }) => {
        if (timestamp && (timestamp < 0 || timestamp > now() || timestamp < now() - 3 * 365 * 24 * 60 * 60)) {
            throw new Error(`Invalid timestamp ${timestamp}`);
        }

        const where: Prisma.PrismaPoolEventWhereInput = {
            chain,
            ...(protocolVersion ? { protocolVersion } : {}),
            ...(timestamp ? { blockTimestamp: { lte: timestamp } } : {}),
            ...(block ? { blockNumber: { lte: block } } : {}),
            ...(poolId ? { poolId } : {}),
        };

        if (!types) {
            types = ['EXIT', 'JOIN', 'SWAP'];
        }

        // To use the index properly, query must have a type
        // Get events for all types separately and match which one is the latest
        const events = await Promise.all(
            types.map(async (type) =>
                prisma.prismaPoolEvent.findFirst({
                    where: {
                        ...where,
                        type,
                    },
                    orderBy,
                }),
            ),
        );

        const sortedEvents = events
            .filter((event): event is NonNullable<typeof event> => event !== null)
            .sort((a, b) => b.blockNumber - a.blockNumber);

        const latestEvent = sortedEvents[0] || null;

        if (!latestEvent) {
            return null;
        }

        return latestEvent.type === 'SWAP' ? (latestEvent as SwapEvent) : (latestEvent as JoinExitEvent);
    },
    getDailySwapsStats: async (
        chain: Chain,
        since: number,
        until?: number,
        poolIds?: string[],
        db: RawQueryClient = prisma,
    ) => {
        if (since < 0 || since > now()) {
            throw new Error(`Invalid timestamp for since ${since}`);
        }
        if (until && (until < 0 || until < since)) {
            throw new Error(`Invalid timestamp for until ${until}`);
        }

        const untilCondition = until ? Prisma.sql`AND "blockTimestamp" <= ${until}` : Prisma.empty;
        const poolCondition =
            poolIds && poolIds.length > 0 && poolIds.length < 30
                ? Prisma.sql`AND "poolId" = ANY(${poolIds})`
                : Prisma.empty;

        const query = Prisma.sql`
          SELECT
            extract(epoch from date_trunc('day', to_timestamp("blockTimestamp")))::int AS timestamp,
            "poolId",
            SUM("valueUSD") AS volume24h,
            SUM((payload->'fee'->>'valueUSD')::numeric) AS fees24h,
            SUM((payload->'surplus'->>'valueUSD')::numeric) AS surplus24h,
            MAX("blockNumber") AS "latestBlockNumber",
            count(*) AS "swapsCount"
          FROM "PartitionedPoolEvent"
          WHERE
            "blockTimestamp" >= ${since}
            ${untilCondition}
            AND chain = ${chain}::"Chain"
            AND type = 'SWAP'
            ${poolCondition}
          GROUP BY 1, 2`;

        const result = await db.$queryRaw(query);

        return result as {
            timestamp: number;
            poolId: string;
            volume24h: number;
            fees24h: number;
            surplus24h: number;
            swapsCount: bigint;
            latestBlockNumber: number;
        }[];
    },
    getSwapStats: async ({
        chain,
        poolIds,
        since,
        until,
        db = prisma,
    }: {
        chain: Chain;
        poolIds?: string[];
        since: number;
        until?: number;
        db?: RawQueryClient;
    }) => {
        if (since < 0 || since > now() || since < now() - 3 * 365 * 24 * 60 * 60) {
            throw new Error(`Invalid timestamp for since ${since}`);
        }
        if (until && (until < 0 || until < since)) {
            throw new Error(`Invalid timestamp for until ${until}`);
        }

        const untilCondition = until ? Prisma.sql`AND "blockTimestamp" <= ${until}` : Prisma.empty;
        const poolCondition =
            poolIds && poolIds.length > 0 && poolIds.length < 30
                ? Prisma.sql`AND "poolId" = ANY(${poolIds})`
                : Prisma.empty;

        const query = Prisma.sql`
          SELECT
            "poolId",
            SUM("valueUSD") AS volume,
            SUM((payload->'fee'->>'valueUSD')::numeric) AS fees,
            SUM((payload->'dynamicFee'->>'valueUSD')::numeric) AS "dynamicFees",
            SUM((payload->'surplus'->>'valueUSD')::numeric) AS surplus,
            MAX("blockNumber") AS "latestBlockNumber",
            count(*) AS "swapsCount"
          FROM "PartitionedPoolEvent"
          WHERE
            "blockTimestamp" >= ${since}
            ${untilCondition}
            AND chain = ${chain}::"Chain"
            AND type = 'SWAP'
            ${poolCondition}
          GROUP BY 1`;

        const stats = await db.$queryRaw<SwapStats[]>(query);

        return stats;
    },
    getDailyBlockNumbers: async (chain: Chain, days: number) => {
        const since = daysAgo(days);
        const blocks = await prisma.$queryRaw<{ timestamp: number; number: number }[]>(Prisma.sql`
            SELECT
                ("blockTimestamp"/86400)::INTEGER * 86400 as timestamp,
                MIN("blockNumber") as number
            FROM "PartitionedPoolEvent"
            WHERE chain = ${chain}::"Chain"
            AND type = 'SWAP'
            AND "blockTimestamp" >= ${since}
            GROUP BY 1
            ORDER BY 1 DESC`);

        return blocks;
    },
    getSwapsForPricing: async (chain: Chain) => {
        const swaps = await prisma.prismaPoolEvent.findMany({
            select: { payload: true },
            where: {
                chain,
                type: 'SWAP',
                blockTimestamp: { gt: now() - 900 }, // only search for the last 15 minutes
            },
            orderBy,
        });

        return swaps as SwapEvent[];
    },
    getAllEventsForTimeRange: async (chain: Chain, poolId: string, startTime?: number, endTime?: number) => {
        const events = await prisma.prismaPoolEvent.findMany({
            where: {
                chain,
                poolId,
                blockTimestamp: {
                    ...(startTime ? { gte: startTime } : {}),
                    ...(endTime ? { lte: endTime } : {}),
                },
            },
            orderBy,
        });

        return events as (SwapEvent | JoinExitEvent)[];
    },
    getTokenFlows: async (
        chain: Chain,
        poolId: string,
        tokenA: string,
        tokenB: string,
        interval = 3600,
        from?: number,
    ) => {
        const normalizedA = normalizeAddress(tokenA);
        const normalizedB = normalizeAddress(tokenB);
        const fromConditionSwaps = from ? Prisma.sql`AND "blockTimestamp" >= ${from}` : Prisma.empty;
        const fromConditionJoinExits = from ? Prisma.sql`AND pe."blockTimestamp" >= ${from}` : Prisma.empty;

        const query = Prisma.sql`
          -- 1) Aggregate SWAPs
          WITH swaps AS (
            SELECT
              FLOOR("blockTimestamp"/${interval})::int * ${interval} AS timestamp,
              SUM(
                CASE
                  WHEN LOWER("payload"->'tokenIn'->>'address') = ${normalizedA}
                    THEN ("payload"->'tokenIn'->>'amount')::float
                  WHEN LOWER("payload"->'tokenOut'->>'address') = ${normalizedA}
                    THEN -("payload"->'tokenOut'->>'amount')::float
                  ELSE 0
                END
              ) AS "tokenAFlow",
              SUM(
                CASE
                  WHEN LOWER("payload"->'tokenIn'->>'address') = ${normalizedB}
                    THEN ("payload"->'tokenIn'->>'amount')::float
                  WHEN LOWER("payload"->'tokenOut'->>'address') = ${normalizedB}
                    THEN -("payload"->'tokenOut'->>'amount')::float
                  ELSE 0
                END
              ) AS "tokenBFlow",
              SUM(
                CASE
                  WHEN LOWER("payload"->'tokenOut'->>'address') = ${normalizedA}
                    THEN ("payload"->'tokenOut'->>'amount')::float
                  ELSE 0
                END
              ) AS "tokenABuy",
              SUM(
                CASE
                  WHEN LOWER("payload"->'tokenIn'->>'address') = ${normalizedA}
                    THEN ("payload"->'tokenIn'->>'amount')::float
                  ELSE 0
                END
              ) AS "tokenASell",
              COUNT(*) AS "swapCount",
              SUM("valueUSD") AS volume
            FROM "PartitionedPoolEvent"
            WHERE
              "type" = 'SWAP'
              AND chain = ${chain}::"Chain"
              AND "poolId" = ${poolId}
              ${fromConditionSwaps}
            GROUP BY 1
          ),

          -- 2) Unnest & aggregate JOIN/EXIT tokens
          joinexits AS (
            SELECT
              FLOOR(pe."blockTimestamp"/${interval})::int * ${interval} AS timestamp,
              SUM(
                CASE
                  WHEN LOWER(token->>'address') = ${normalizedA}
                    THEN (token->>'amount')::float
                         * (CASE WHEN pe."type" = 'EXIT' THEN -1 ELSE 1 END)
                  ELSE 0
                END
              ) AS "tokenAFlow",
              SUM(
                CASE
                  WHEN LOWER(token->>'address') = ${normalizedB}
                    THEN (token->>'amount')::float
                         * (CASE WHEN pe."type" = 'EXIT' THEN -1 ELSE 1 END)
                  ELSE 0
                END
              ) AS "tokenBFlow"
            FROM "PartitionedPoolEvent" pe
            CROSS JOIN LATERAL
              jsonb_array_elements(pe."payload"->'tokens') AS token
            WHERE
              pe."type" IN ('JOIN','EXIT')
              AND pe.chain = ${chain}::"Chain"
              AND pe."poolId" = ${poolId}
              ${fromConditionJoinExits}
            GROUP BY 1
          )

          -- 3) Glue them back together
          SELECT
            COALESCE(s.timestamp, j.timestamp) AS timestamp,
            COALESCE(s."tokenAFlow", 0) + COALESCE(j."tokenAFlow", 0) AS "tokenAFlow",
            COALESCE(s."tokenBFlow", 0) + COALESCE(j."tokenBFlow", 0) AS "tokenBFlow",
            COALESCE(s."tokenABuy", 0) AS "tokenABuy",
            COALESCE(s."tokenASell", 0) AS "tokenASell",
            COALESCE(s."swapCount", 0) AS "swapCount",
            COALESCE(s.volume, 0) AS volume
          FROM swaps s
          FULL OUTER JOIN joinexits j
            ON s.timestamp = j.timestamp
          ORDER BY timestamp`;

        const results = (await prisma.$queryRaw(query)) as any[];

        return results
            .map((row) => ({
                timestamp: Number(row.timestamp),
                [tokenA]: Number(row.tokenAFlow || 0),
                [tokenB]: Number(row.tokenBFlow || 0),
                swapCount: Number(row.swapCount),
                volume: Number(row.volume),
                buyVolume: Number(row.tokenABuy),
                sellVolume: Number(row.tokenASell),
            }))
            .sort((a, b) => a.timestamp - b.timestamp);
    },
    getTopTrades: async (poolId: string, chain: Chain, take = 10) => {
        const events = await prisma.prismaPoolEvent.findMany({
            where: {
                poolId,
                chain,
                type: 'SWAP',
            },
            orderBy: { valueUSD: 'desc' },
            take,
        });

        return events;
    },
    storeEvents: async (events: (SwapEvent | JoinExitEvent)[]) => {
        await prisma.prismaPoolEvent.createMany({
            skipDuplicates: true,
            data: events,
        });

        return true;
    },
    upsertEvents: async (events: (SwapEvent | JoinExitEvent)[]) => {
        const operations = events.map((event) =>
            prisma.prismaPoolEvent.upsert({
                where: { id_chain: { id: event.id, chain: event.chain } },
                create: event,
                update: event,
            }),
        );

        await prisma.$transaction(operations);
        return true;
    },
};
