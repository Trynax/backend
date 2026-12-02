import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Chain, PoolEventType } from '@prisma/client';
import { JoinExitEvent, SwapEvent } from '../../../prisma/prisma-types';

const {
    defaultMockTransaction,
    mockQueryRaw,
    mockTxQueryRaw,
    mockTxExecuteRaw,
    mockTransaction,
    mockTokenCurrentPriceFindMany,
    mockTokenPriceFindMany,
    mockTokenPriceFindFirst,
    mockPoolEventUpdate,
    mockSwapRefreshUpsert,
    mockSwapRefreshFindMany,
    mockSwapRefreshDeleteMany,
    mockPoolSnapshotUpdateMany,
    mockUpdateVolumeAndFees,
    mockUpdateLifetimeValues,
    mockGetDailySwapsStats,
} = vi.hoisted(() => {
    const mockTxQueryRaw = vi.fn();
    const mockTxExecuteRaw = vi.fn(async () => 0);
    const mockPoolEventUpdate = vi.fn(async (args: unknown) => ({ op: 'poolEventUpdate', args }));
    const mockSwapRefreshUpsert = vi.fn(async (args: unknown) => ({ op: 'swapRefreshUpsert', args }));
    const mockSwapRefreshFindMany = vi.fn();
    const mockSwapRefreshDeleteMany = vi.fn(async (args: unknown) => ({ count: 1, args }));
    const mockPoolSnapshotUpdateMany = vi.fn(async (args: unknown) => ({ count: 1, args }));
    const defaultMockTransaction = async (fnOrOps: unknown) => {
        if (typeof fnOrOps === 'function') {
            return fnOrOps({
                $queryRaw: mockTxQueryRaw,
                $executeRaw: mockTxExecuteRaw,
                prismaPoolEvent: { update: mockPoolEventUpdate },
                prismaPoolSwapAggregateRefresh: {
                    upsert: mockSwapRefreshUpsert,
                    findMany: mockSwapRefreshFindMany,
                    deleteMany: mockSwapRefreshDeleteMany,
                },
                prismaPoolSnapshot: { updateMany: mockPoolSnapshotUpdateMany },
            });
        }
        return Promise.all(fnOrOps as Promise<unknown>[]);
    };
    const mockTransaction = vi.fn(defaultMockTransaction);
    return {
        defaultMockTransaction,
        mockQueryRaw: vi.fn(),
        mockTxQueryRaw,
        mockTxExecuteRaw,
        mockTransaction,
        mockTokenCurrentPriceFindMany: vi.fn(),
        mockTokenPriceFindMany: vi.fn(),
        mockTokenPriceFindFirst: vi.fn(),
        mockPoolEventUpdate,
        mockSwapRefreshUpsert,
        mockSwapRefreshFindMany,
        mockSwapRefreshDeleteMany,
        mockPoolSnapshotUpdateMany,
        mockUpdateVolumeAndFees: vi.fn(async () => undefined),
        mockUpdateLifetimeValues: vi.fn(async () => []),
        mockGetDailySwapsStats: vi.fn(),
    };
});

vi.mock('../../../prisma/prisma-client', () => ({
    prisma: {
        $queryRaw: mockQueryRaw,
        $transaction: mockTransaction,
        prismaTokenCurrentPrice: { findMany: mockTokenCurrentPriceFindMany },
        prismaTokenPrice: {
            findMany: mockTokenPriceFindMany,
            findFirst: mockTokenPriceFindFirst,
        },
        prismaPoolEvent: { update: mockPoolEventUpdate },
        prismaPoolSwapAggregateRefresh: {
            upsert: mockSwapRefreshUpsert,
            findMany: mockSwapRefreshFindMany,
            deleteMany: mockSwapRefreshDeleteMany,
        },
        prismaPoolSnapshot: { updateMany: mockPoolSnapshotUpdateMany },
    },
}));

vi.mock('./update-volume-and-fees', () => ({
    updateVolumeAndFees: mockUpdateVolumeAndFees,
}));

vi.mock('./update-liftetime-values', () => ({
    updateLifetimeValues: mockUpdateLifetimeValues,
}));

vi.mock('../../repositories/events', () => ({
    eventsRepository: {
        getDailySwapsStats: mockGetDailySwapsStats,
    },
}));

import { backfillEventPrices, backfillEventPricesForChains } from './backfill-event-prices';
import { logger } from '../../common/logger';

const BAL_ADDRESS = '0xba100000625a3754423978a60c9317c58a424e3d';
const WA_USDC_ADDRESS = '0xd4fa2d31b7968e448877f69a96de69f5de8cd23e';
const TOKEN_C = '0xcccccccccccccccccccccccccccccccccccccccc';
const POOL_ID = '0xd346a639f1d432fd3d4f490f460a60140e115a3c';

function makeJoinExitEvent(overrides: Partial<JoinExitEvent> = {}): JoinExitEvent {
    return {
        id: 'join-1',
        tx: '0x82c8fbbaf34270bff58c2659e8fb06b6023a34a27037f1480bddc5ff265daa29',
        type: PoolEventType.JOIN,
        chain: Chain.MAINNET,
        poolId: POOL_ID,
        userAddress: '0xuser',
        blockNumber: 26455550,
        blockTimestamp: 1795168559, // 2026-11-20T09:55:59Z
        logIndex: 3,
        protocolVersion: 3,
        valueUSD: 329.9288145810297,
        payload: {
            tokens: [
                { address: BAL_ADDRESS, amount: '10000', valueUSD: 0 },
                { address: WA_USDC_ADDRESS, amount: '276.250922', valueUSD: 329.9288145810297 },
            ],
        },
        ...overrides,
    };
}

function makeSwapEvent(overrides: Partial<SwapEvent> = {}): SwapEvent {
    return {
        id: 'swap-1',
        tx: '0xswaptx',
        type: PoolEventType.SWAP,
        chain: Chain.MAINNET,
        poolId: POOL_ID,
        userAddress: '0xuser',
        blockNumber: 26458321,
        blockTimestamp: Math.floor(Date.now() / 1000) - 3600,
        logIndex: 4,
        protocolVersion: 3,
        valueUSD: 0,
        payload: {
            tokenIn: { address: BAL_ADDRESS, amount: '1000' },
            tokenOut: { address: WA_USDC_ADDRESS, amount: '95' },
            fee: { address: BAL_ADDRESS, amount: '3', valueUSD: '0' },
        },
        ...overrides,
    };
}

describe('backfillEventPrices', () => {
    let infoSpy: ReturnType<typeof vi.spyOn>;
    let errorSpy: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
        vi.clearAllMocks();
        infoSpy = vi.spyOn(logger, 'info').mockImplementation(() => undefined);
        errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
        mockQueryRaw.mockResolvedValue([]);
        mockTxQueryRaw.mockResolvedValue([]);
        mockTxExecuteRaw.mockResolvedValue(0);
        mockTransaction.mockImplementation(defaultMockTransaction);
        mockUpdateLifetimeValues.mockResolvedValue([]);
        mockTokenCurrentPriceFindMany.mockResolvedValue([]);
        mockTokenPriceFindMany.mockResolvedValue([]);
        mockTokenPriceFindFirst.mockResolvedValue(null);
        mockSwapRefreshFindMany.mockResolvedValue([]);
        mockGetDailySwapsStats.mockResolvedValue([]);
    });

    afterEach(() => {
        infoSpy.mockRestore();
        errorSpy.mockRestore();
        vi.restoreAllMocks();
    });

    it('backfills an unpriced ADD token using the nearest historical PrismaTokenPrice while preserving already-priced tokens', async () => {
        // Bouncing BAL incident: ADD at 09:55:59Z (bucket 09:00:00Z = 1795165200) had BAL unpriced,
        // while BAL's earliest PrismaTokenPrice arrived 4 minutes later at 10:00:00Z (1795168800, $0.113854),
        // and current price days later is $0.114585.
        const nowSec = 1796120000; // 11 days later
        vi.spyOn(Date, 'now').mockReturnValue(nowSec * 1000);

        const addEvent = makeJoinExitEvent();
        mockQueryRaw
            .mockResolvedValueOnce([addEvent]) // JOIN/EXIT batch
            .mockResolvedValueOnce([]); // SWAP batch
        mockTxQueryRaw.mockResolvedValueOnce([addEvent]);
        mockTokenCurrentPriceFindMany.mockResolvedValueOnce([{ tokenAddress: BAL_ADDRESS, price: 0.114585 }]);
        mockTokenPriceFindMany.mockResolvedValueOnce([]); // no 09:00 bucket for BAL
        mockTokenPriceFindFirst
            .mockResolvedValueOnce(null) // no price <= 1795168559
            .mockResolvedValueOnce({ timestamp: 1795168800, price: 0.113854 }); // earliest price >= 1795168559

        const result = await backfillEventPrices(Chain.MAINNET);

        expect(result).toEqual({
            updatedJoinExitCount: 1,
            updatedSwapCount: 0,
            updatedPoolIds: [POOL_ID],
        });
        expect(mockPoolEventUpdate).toHaveBeenCalledTimes(1);
        expect(mockPoolEventUpdate).toHaveBeenCalledWith({
            where: { id_chain: { id: addEvent.id, chain: Chain.MAINNET } },
            data: {
                valueUSD: 10000 * 0.113854 + 329.9288145810297,
                payload: {
                    tokens: [
                        { address: BAL_ADDRESS, amount: '10000', valueUSD: 10000 * 0.113854 },
                        { address: WA_USDC_ADDRESS, amount: '276.250922', valueUSD: 329.9288145810297 },
                    ],
                },
            },
        });
        expect(mockSwapRefreshUpsert).not.toHaveBeenCalled();
        expect(mockUpdateVolumeAndFees).not.toHaveBeenCalled();
        expect(mockGetDailySwapsStats).not.toHaveBeenCalled();
        expect(mockUpdateLifetimeValues).not.toHaveBeenCalled();
        expect(infoSpy).toHaveBeenCalledWith(
            'Backfilled pool event USD prices',
            expect.objectContaining({
                chain: Chain.MAINNET,
                updatedJoinExitCount: 1,
                updatedSwapCount: 0,
                poolCount: 1,
            }),
        );
    });

    it('uses exact hourly bucket price without findFirst queries when available, and midnight bucket for events older than 100 days', async () => {
        const nowSec = 1800000000;
        vi.spyOn(Date, 'now').mockReturnValue(nowSec * 1000);

        const recentTs = nowSec - 1800; // within 100 days
        const recentBucket = Math.floor(recentTs / 3600) * 3600;
        const oldTs = nowSec - 120 * 86400 + 7200; // 120 days ago, 02:00 UTC
        const oldMidnightBucket = Math.floor(oldTs / 86400) * 86400;

        const recentJoin = makeJoinExitEvent({
            id: 'recent-join',
            blockTimestamp: recentTs,
            valueUSD: 0,
            payload: { tokens: [{ address: BAL_ADDRESS, amount: '100', valueUSD: 0 }] },
        });
        const oldExit = makeJoinExitEvent({
            id: 'old-exit',
            type: PoolEventType.EXIT,
            blockTimestamp: oldTs,
            valueUSD: 0,
            payload: { tokens: [{ address: BAL_ADDRESS, amount: '50', valueUSD: 0 }] },
        });
        mockQueryRaw.mockResolvedValueOnce([recentJoin, oldExit]);
        mockTxQueryRaw.mockResolvedValueOnce([oldExit, recentJoin]);
        mockTokenCurrentPriceFindMany.mockResolvedValueOnce([{ tokenAddress: BAL_ADDRESS, price: 9.99 }]);
        mockTokenPriceFindMany.mockResolvedValueOnce([
            { tokenAddress: BAL_ADDRESS, timestamp: recentBucket, price: 2.0 },
            { tokenAddress: BAL_ADDRESS, timestamp: oldMidnightBucket, price: 4.5 },
        ]);

        const result = await backfillEventPrices(Chain.MAINNET, {
            types: [PoolEventType.JOIN, PoolEventType.EXIT],
        });

        expect(result.updatedJoinExitCount).toBe(2);
        expect(mockTokenPriceFindFirst).not.toHaveBeenCalled();
        expect(mockPoolEventUpdate).toHaveBeenCalledWith({
            where: { id_chain: { id: 'recent-join', chain: Chain.MAINNET } },
            data: {
                valueUSD: 200,
                payload: { tokens: [{ address: BAL_ADDRESS, amount: '100', valueUSD: 200 }] },
            },
        });
        expect(mockPoolEventUpdate).toHaveBeenCalledWith({
            where: { id_chain: { id: 'old-exit', chain: Chain.MAINNET } },
            data: {
                valueUSD: 225,
                payload: { tokens: [{ address: BAL_ADDRESS, amount: '50', valueUSD: 225 }] },
            },
        });
    });

    it('picks the closer of before/after historical prices and reuses cached price gaps across events and FOR UPDATE merge', async () => {
        const nowSec = 1796120000;
        vi.spyOn(Date, 'now').mockReturnValue(nowSec * 1000);

        const tsNearBefore = 1795163400; // 08:30
        const tsNearAfter = 1795171500; // 10:45
        const e1 = makeJoinExitEvent({
            id: 'e1',
            blockTimestamp: tsNearBefore,
            valueUSD: 0,
            payload: { tokens: [{ address: BAL_ADDRESS, amount: '10', valueUSD: 0 }] },
        });
        const e2 = makeJoinExitEvent({
            id: 'e2',
            blockTimestamp: tsNearAfter,
            valueUSD: 0,
            payload: { tokens: [{ address: BAL_ADDRESS, amount: '10', valueUSD: 0 }] },
        });
        mockQueryRaw.mockResolvedValueOnce([e1, e2]);
        mockTxQueryRaw.mockResolvedValueOnce([e1, e2]);
        mockTokenCurrentPriceFindMany.mockResolvedValueOnce([{ tokenAddress: BAL_ADDRESS, price: 9.0 }]);
        mockTokenPriceFindMany.mockResolvedValueOnce([]);
        mockTokenPriceFindFirst
            .mockResolvedValueOnce({ timestamp: 1795161600, price: 1.5 })
            .mockResolvedValueOnce({ timestamp: 1795172400, price: 2.5 });

        const result = await backfillEventPrices(Chain.MAINNET, { types: [PoolEventType.JOIN] });

        expect(result.updatedJoinExitCount).toBe(2);
        // Only one (before, after) lookup pair for both events AND zero extra lookups inside the FOR UPDATE transaction.
        expect(mockTokenPriceFindFirst).toHaveBeenCalledTimes(2);
        expect(mockPoolEventUpdate).toHaveBeenNthCalledWith(
            1,
            expect.objectContaining({
                where: { id_chain: { id: 'e1', chain: Chain.MAINNET } },
                data: expect.objectContaining({ valueUSD: 15 }),
            }),
        );
        expect(mockPoolEventUpdate).toHaveBeenNthCalledWith(
            2,
            expect.objectContaining({
                where: { id_chain: { id: 'e2', chain: Chain.MAINNET } },
                data: expect.objectContaining({ valueUSD: 25 }),
            }),
        );
    });

    it('falls back to PrismaTokenCurrentPrice when no PrismaTokenPrice rows exist, and skips zero-amount or still-unpriced tokens', async () => {
        const event = makeJoinExitEvent({
            id: 'multi-token',
            valueUSD: 100,
            payload: {
                tokens: [
                    { address: WA_USDC_ADDRESS, amount: '100', valueUSD: 100 }, // already priced -> preserved
                    { address: BAL_ADDRESS, amount: '20', valueUSD: 0 }, // priced via current price -> backfilled
                    { address: TOKEN_C, amount: '50', valueUSD: 0 }, // still unpriced -> remains 0
                    { address: '0xdddddddddddddddddddddddddddddddddddddddd', amount: '0', valueUSD: 0 }, // zero amount -> untouched
                ],
            },
        });
        mockQueryRaw.mockResolvedValueOnce([event]);
        mockTxQueryRaw.mockResolvedValueOnce([event]);
        mockTokenCurrentPriceFindMany.mockResolvedValueOnce([{ tokenAddress: BAL_ADDRESS, price: 3.0 }]);
        mockTokenPriceFindMany.mockResolvedValueOnce([]);
        mockTokenPriceFindFirst.mockResolvedValue(null);

        const result = await backfillEventPrices(Chain.MAINNET, { types: [PoolEventType.JOIN] });

        expect(result.updatedJoinExitCount).toBe(1);
        expect(mockPoolEventUpdate).toHaveBeenCalledWith({
            where: { id_chain: { id: 'multi-token', chain: Chain.MAINNET } },
            data: {
                valueUSD: 160,
                payload: {
                    tokens: [
                        { address: WA_USDC_ADDRESS, amount: '100', valueUSD: 100 },
                        { address: BAL_ADDRESS, amount: '20', valueUSD: 60 },
                        { address: TOKEN_C, amount: '50', valueUSD: 0 },
                        { address: '0xdddddddddddddddddddddddddddddddddddddddd', amount: '0', valueUSD: 0 },
                    ],
                },
            },
        });
    });

    it('records swap aggregate refreshes atomically, repairs "0.00" fees, updates snapshots & lifetime totals, and clears markers by revision', async () => {
        const nowSec = 1796120000;
        vi.spyOn(Date, 'now').mockReturnValue(nowSec * 1000);

        const recentTs = nowSec - 3600; // 1h ago (within 48h)
        const recentBucket = Math.floor(recentTs / 3600) * 3600;
        const recentDay = Math.floor(recentTs / 86400) * 86400;

        const oldTs = nowSec - 5 * 86400; // 5d ago (outside 48h)
        const oldBucket = Math.floor(oldTs / 3600) * 3600;
        const oldDay = Math.floor(oldTs / 86400) * 86400;

        const swap1 = makeSwapEvent({
            id: 'swap-recent',
            poolId: '0xpool-recent',
            blockTimestamp: recentTs,
            valueUSD: 0,
            payload: {
                tokenIn: { address: BAL_ADDRESS, amount: '100' },
                tokenOut: { address: WA_USDC_ADDRESS, amount: '10' },
                fee: { address: BAL_ADDRESS, amount: '0.3', valueUSD: '0' },
                dynamicFee: { address: BAL_ADDRESS, amount: '0.1', valueUSD: '0.00' },
                surplus: { address: BAL_ADDRESS, amount: '0.2', valueUSD: '0.000' },
            },
        });
        const swap2 = makeSwapEvent({
            id: 'swap-old-fee-only',
            poolId: '0xpool-old',
            blockTimestamp: oldTs,
            valueUSD: 120, // already priced via tokenOut -> preserved
            payload: {
                tokenIn: { address: BAL_ADDRESS, amount: '1000' },
                tokenOut: { address: WA_USDC_ADDRESS, amount: '100' },
                fee: { address: BAL_ADDRESS, amount: '3', valueUSD: '0.00' }, // zero-valued decimal fee string
            },
        });

        mockQueryRaw.mockResolvedValueOnce([swap1, swap2]);
        mockTxQueryRaw.mockResolvedValueOnce([swap2, swap1]); // sorted id order
        mockTokenCurrentPriceFindMany.mockResolvedValueOnce([{ tokenAddress: BAL_ADDRESS, price: 0.5 }]);
        mockTokenPriceFindMany.mockResolvedValueOnce([
            { tokenAddress: BAL_ADDRESS, timestamp: recentBucket, price: 2.0 },
            { tokenAddress: BAL_ADDRESS, timestamp: oldBucket, price: 0.12 },
        ]);
        mockSwapRefreshFindMany.mockResolvedValueOnce([
            { chain: Chain.MAINNET, poolId: '0xpool-old', dayTimestamp: oldDay, revision: 1 },
            { chain: Chain.MAINNET, poolId: '0xpool-recent', dayTimestamp: recentDay, revision: 2 },
        ]);
        mockGetDailySwapsStats.mockImplementation(async (_chain: Chain, since: number) => {
            if (since === recentDay) {
                return [
                    {
                        timestamp: recentDay,
                        poolId: '0xpool-recent',
                        volume24h: 200,
                        fees24h: 0.6,
                        surplus24h: 0.4,
                        swapsCount: 1n,
                        latestBlockNumber: 26458321,
                    },
                ];
            }
            if (since === oldDay) {
                return [
                    {
                        timestamp: oldDay,
                        poolId: '0xpool-old',
                        volume24h: 500,
                        fees24h: 1.5,
                        surplus24h: 0,
                        swapsCount: 4n,
                        latestBlockNumber: 26400000,
                    },
                ];
            }
            return [];
        });

        const result = await backfillEventPrices(Chain.MAINNET, { types: [PoolEventType.SWAP] });

        expect(result).toEqual({
            updatedJoinExitCount: 0,
            updatedSwapCount: 2,
            updatedPoolIds: ['0xpool-old', '0xpool-recent'],
        });
        expect(mockPoolEventUpdate).toHaveBeenCalledWith({
            where: { id_chain: { id: 'swap-old-fee-only', chain: Chain.MAINNET } },
            data: {
                valueUSD: 120,
                payload: {
                    tokenIn: { address: BAL_ADDRESS, amount: '1000' },
                    tokenOut: { address: WA_USDC_ADDRESS, amount: '100' },
                    fee: { address: BAL_ADDRESS, amount: '3', valueUSD: '0.36' },
                },
            },
        });
        // Durable refresh markers recorded inside the swap update transaction
        expect(mockSwapRefreshUpsert).toHaveBeenCalledWith({
            where: { chain_poolId_dayTimestamp: { chain: Chain.MAINNET, poolId: '0xpool-old', dayTimestamp: oldDay } },
            create: { chain: Chain.MAINNET, poolId: '0xpool-old', dayTimestamp: oldDay, revision: 1 },
            update: { revision: { increment: 1 } },
        });
        expect(mockSwapRefreshUpsert).toHaveBeenCalledWith({
            where: {
                chain_poolId_dayTimestamp: { chain: Chain.MAINNET, poolId: '0xpool-recent', dayTimestamp: recentDay },
            },
            create: { chain: Chain.MAINNET, poolId: '0xpool-recent', dayTimestamp: recentDay, revision: 1 },
            update: { revision: { increment: 1 } },
        });

        // Rolling 24h/48h volume & fees refreshed only for recent swap pool on the locked transaction client
        expect(mockTxExecuteRaw).toHaveBeenCalledTimes(1);
        expect(mockUpdateVolumeAndFees).toHaveBeenCalledTimes(1);
        expect(mockUpdateVolumeAndFees).toHaveBeenCalledWith(
            Chain.MAINNET,
            ['0xpool-recent'],
            expect.anything(),
            expect.objectContaining({ $executeRaw: mockTxExecuteRaw }),
        );

        // Affected daily snapshots recomputed for BOTH recent and older (>48h) swap days on tx
        expect(mockGetDailySwapsStats).toHaveBeenCalledWith(
            Chain.MAINNET,
            recentDay,
            recentDay + 86399,
            ['0xpool-recent'],
            expect.objectContaining({ $executeRaw: mockTxExecuteRaw }),
        );
        expect(mockGetDailySwapsStats).toHaveBeenCalledWith(
            Chain.MAINNET,
            oldDay,
            oldDay + 86399,
            ['0xpool-old'],
            expect.objectContaining({ $executeRaw: mockTxExecuteRaw }),
        );
        expect(mockPoolSnapshotUpdateMany).toHaveBeenCalledWith({
            where: { id: `0xpool-recent-${recentDay}`, chain: Chain.MAINNET },
            data: { volume24h: 200, fees24h: 0.6, surplus24h: 0.4, swapsCount: 1 },
        });
        expect(mockPoolSnapshotUpdateMany).toHaveBeenCalledWith({
            where: { id: `0xpool-old-${oldDay}`, chain: Chain.MAINNET },
            data: { volume24h: 500, fees24h: 1.5, surplus24h: 0, swapsCount: 4 },
        });

        // Lifetime totals refreshed for BOTH pools on tx
        expect(mockUpdateLifetimeValues).toHaveBeenCalledTimes(1);
        expect(mockUpdateLifetimeValues).toHaveBeenCalledWith(
            Chain.MAINNET,
            expect.arrayContaining(['0xpool-recent', '0xpool-old']),
            expect.objectContaining({ $executeRaw: mockTxExecuteRaw }),
        );

        // Markers deleted guarded by their exact revision
        expect(mockSwapRefreshDeleteMany).toHaveBeenCalledWith({
            where: { chain: Chain.MAINNET, poolId: '0xpool-old', dayTimestamp: oldDay, revision: 1 },
        });
        expect(mockSwapRefreshDeleteMany).toHaveBeenCalledWith({
            where: { chain: Chain.MAINNET, poolId: '0xpool-recent', dayTimestamp: recentDay, revision: 2 },
        });
    });

    it('serializes per-chain aggregate refreshes via pg_advisory_xact_lock so an older $40 refresh cannot overwrite a newer $80 refresh', async () => {
        const nowSec = 1796120000;
        vi.spyOn(Date, 'now').mockReturnValue(nowSec * 1000);
        const day = Math.floor((nowSec - 5 * 86400) / 86400) * 86400;

        // Simulated database state for (MAINNET, POOL_ID, day)
        let dbVolume = 40;
        let dbSnapshotVolume = 0;
        let dbLifetimeVolume = 0;
        let pendingMarker: { chain: Chain; poolId: string; dayTimestamp: number; revision: number } | null = {
            chain: Chain.MAINNET,
            poolId: POOL_ID,
            dayTimestamp: day,
            revision: 1,
        };

        // Simulated PostgreSQL pg_advisory_xact_lock mutex (held until transaction callback resolves)
        let lockHeld = false;
        const lockWaiters: (() => void)[] = [];
        const acquireLock = async () => {
            if (!lockHeld) {
                lockHeld = true;
                return;
            }
            await new Promise<void>((resolve) => lockWaiters.push(resolve));
        };
        const releaseLock = () => {
            const next = lockWaiters.shift();
            if (next) {
                next();
            } else {
                lockHeld = false;
            }
        };

        let releaseRun1Pause!: () => void;
        let run1ReadVolume!: () => void;
        const run1AtPause = new Promise<void>((resolve) => {
            run1ReadVolume = resolve;
        });
        const run1Continue = new Promise<void>((resolve) => {
            releaseRun1Pause = resolve;
        });

        let statsCallCount = 0;
        mockTransaction.mockImplementation(async (fnOrOps: unknown) => {
            if (typeof fnOrOps !== 'function') {
                return Promise.all(fnOrOps as Promise<unknown>[]);
            }
            let acquiredInTx = false;
            try {
                return await fnOrOps({
                    $queryRaw: mockTxQueryRaw,
                    $executeRaw: async (sql: TemplateStringsArray | { strings: readonly string[] }) => {
                        const text = Array.isArray(sql) ? sql.join('') : 'strings' in sql ? sql.strings.join('') : '';
                        if (text.includes('pg_advisory_xact_lock')) {
                            await acquireLock();
                            acquiredInTx = true;
                        }
                        return 0;
                    },
                    prismaPoolEvent: { update: mockPoolEventUpdate },
                    prismaPoolSwapAggregateRefresh: {
                        upsert: mockSwapRefreshUpsert,
                        findMany: async () => (pendingMarker ? [{ ...pendingMarker }] : []),
                        deleteMany: async ({ where }: { where: { revision: number } }) => {
                            if (pendingMarker && pendingMarker.revision === where.revision) {
                                pendingMarker = null;
                                return { count: 1 };
                            }
                            return { count: 0 };
                        },
                    },
                    prismaPoolSnapshot: {
                        updateMany: async ({ data }: { data: { volume24h: number } }) => {
                            dbSnapshotVolume = data.volume24h;
                            return { count: 1 };
                        },
                    },
                });
            } finally {
                if (acquiredInTx) {
                    releaseLock();
                }
            }
        });

        mockGetDailySwapsStats.mockImplementation(async () => {
            statsCallCount += 1;
            const snapshot = dbVolume;
            if (statsCallCount === 1) {
                // Pause Run 1 right after reading $40 in daily volume
                run1ReadVolume();
                await run1Continue;
            }
            return [
                {
                    timestamp: day,
                    poolId: POOL_ID,
                    volume24h: snapshot,
                    fees24h: 0,
                    surplus24h: 0,
                    swapsCount: BigInt(statsCallCount),
                    latestBlockNumber: 26400000,
                },
            ];
        });
        mockUpdateLifetimeValues.mockImplementation(async () => {
            dbLifetimeVolume = dbSnapshotVolume;
            return [];
        });

        // Start Run 1 (drains revision 1 at $40, pauses right after reading stats)
        const run1 = backfillEventPrices(Chain.MAINNET, { types: [PoolEventType.SWAP] });
        await run1AtPause;

        // While Run 1 is paused, Run 2 repairs a second $40 swap (total $80) and bumps revision to 2
        dbVolume = 80;
        pendingMarker = { chain: Chain.MAINNET, poolId: POOL_ID, dayTimestamp: day, revision: 2 };
        const run2 = backfillEventPrices(Chain.MAINNET, { types: [PoolEventType.SWAP] });

        // Let Run 1 finish: it writes $40, sees revision mismatch (leaves revision 2 intact), and releases the lock.
        // Run 2 then acquires the lock, reads $80, writes $80 to snapshot & lifetime, and clears revision 2.
        releaseRun1Pause();
        await Promise.all([run1, run2]);

        expect(dbSnapshotVolume).toBe(80);
        expect(dbLifetimeVolume).toBe(80);
        expect(pendingMarker).toBeNull();
    });

    it('retries pending snapshot and lifetime aggregate refreshes on the next run even when no unpriced swaps remain', async () => {
        const nowSec = 1796120000;
        vi.spyOn(Date, 'now').mockReturnValue(nowSec * 1000);

        const oldTs = nowSec - 5 * 86400;
        const oldBucket = Math.floor(oldTs / 3600) * 3600;
        const oldDay = Math.floor(oldTs / 86400) * 86400;

        const swap = makeSwapEvent({
            id: 'swap-retry-1',
            poolId: '0xpool-retry',
            blockTimestamp: oldTs,
            valueUSD: 0,
            payload: {
                tokenIn: { address: BAL_ADDRESS, amount: '100' },
                tokenOut: { address: WA_USDC_ADDRESS, amount: '10' },
                fee: { address: BAL_ADDRESS, amount: '0.3', valueUSD: '0.00' },
            },
        });

        // Run 1: swap update & pending refresh marker commit, then snapshot refresh fails.
        mockQueryRaw.mockResolvedValueOnce([swap]);
        mockTxQueryRaw.mockResolvedValueOnce([swap]);
        mockTokenCurrentPriceFindMany.mockResolvedValueOnce([{ tokenAddress: BAL_ADDRESS, price: 2.0 }]);
        mockTokenPriceFindMany.mockResolvedValueOnce([{ tokenAddress: BAL_ADDRESS, timestamp: oldBucket, price: 2.0 }]);
        mockSwapRefreshFindMany.mockResolvedValueOnce([
            { chain: Chain.MAINNET, poolId: '0xpool-retry', dayTimestamp: oldDay, revision: 1 },
        ]);
        mockGetDailySwapsStats.mockRejectedValueOnce(new Error('snapshot stats DB timeout'));

        await expect(backfillEventPrices(Chain.MAINNET, { types: [PoolEventType.SWAP] })).rejects.toThrow(
            'snapshot stats DB timeout',
        );
        expect(mockPoolEventUpdate).toHaveBeenCalledTimes(1);
        expect(mockSwapRefreshUpsert).toHaveBeenCalledTimes(1);
        expect(mockSwapRefreshDeleteMany).not.toHaveBeenCalled();

        // Run 2 (retry): 0 unpriced swaps remain, but durable pending marker still triggers snapshot + lifetime refresh.
        mockQueryRaw.mockResolvedValueOnce([]);
        mockSwapRefreshFindMany.mockResolvedValueOnce([
            { chain: Chain.MAINNET, poolId: '0xpool-retry', dayTimestamp: oldDay, revision: 1 },
        ]);
        mockGetDailySwapsStats.mockResolvedValueOnce([
            {
                timestamp: oldDay,
                poolId: '0xpool-retry',
                volume24h: 200,
                fees24h: 0.6,
                surplus24h: 0,
                swapsCount: 1n,
                latestBlockNumber: 26400000,
            },
        ]);

        const retryResult = await backfillEventPrices(Chain.MAINNET, { types: [PoolEventType.SWAP] });
        expect(retryResult).toEqual({ updatedJoinExitCount: 0, updatedSwapCount: 0, updatedPoolIds: [] });
        expect(mockPoolSnapshotUpdateMany).toHaveBeenCalledWith({
            where: { id: `0xpool-retry-${oldDay}`, chain: Chain.MAINNET },
            data: { volume24h: 200, fees24h: 0.6, surplus24h: 0, swapsCount: 1 },
        });
        expect(mockUpdateLifetimeValues).toHaveBeenCalledWith(
            Chain.MAINNET,
            ['0xpool-retry'],
            expect.objectContaining({ $executeRaw: mockTxExecuteRaw }),
        );
        expect(mockSwapRefreshDeleteMany).toHaveBeenCalledWith({
            where: { chain: Chain.MAINNET, poolId: '0xpool-retry', dayTimestamp: oldDay, revision: 1 },
        });
    });

    it('keeps the swap query positive-number regex predicate aligned byte-for-byte with the partial index migration', async () => {
        const migrationSql = readFileSync(
            join(
                process.cwd(),
                'prisma/schema/migrations/20261201184500_add_event_price_backfill_support/migration.sql',
            ),
            'utf8',
        );
        const migrationRegexMatches = [...migrationSql.matchAll(/~ '([^']+)'/g)].map((m) => m[1]);
        expect(migrationRegexMatches.length).toBeGreaterThanOrEqual(6);
        const indexRegex = migrationRegexMatches[0];
        for (const match of migrationRegexMatches) {
            expect(match).toBe(indexRegex);
        }

        // Verify query SQL embeds the exact same Const regex literal
        await backfillEventPrices(Chain.MAINNET, { types: [PoolEventType.SWAP] });
        const sqlArg = mockQueryRaw.mock.calls[0][0] as { strings: readonly string[] };
        const renderedSql = sqlArg.strings.join('?');
        expect(renderedSql).toContain(`'${indexRegex}'`);

        // Verify the numeric-positive regex matches every positive value and rejects all zero/invalid forms
        const jsRegex = new RegExp(indexRegex.replaceAll('[[:space:]]', '\\s'));
        for (const zeroOrInvalid of [
            '',
            ' ',
            '0',
            '0.0',
            '0.00',
            '0.000000',
            '-0',
            '-0.00',
            '+0.00',
            '0e0',
            '0.00e-5',
            '-1',
            'NaN',
            'Infinity',
        ]) {
            expect(jsRegex.test(zeroOrInvalid), `expected "${zeroOrInvalid}" to be treated as non-positive`).toBe(
                false,
            );
        }
        for (const positive of [
            '1',
            '0.01',
            '0.000000000000000001',
            '.5',
            '1.',
            '+3.14',
            '100.00',
            '1e-18',
            '2.5E+3',
            ' 0.36 ',
        ]) {
            expect(jsRegex.test(positive), `expected "${positive}" to be treated as positive`).toBe(true);
        }
    });

    it('prevents overlapping backfills from clobbering concurrent valuations by merging against FOR UPDATE locked rows', async () => {
        const ts = 1795165200;

        // Case 1: Slower SWAP run only priced trade (tokenIn = WA_USDC), not fee (BAL).
        // Meanwhile a faster run already wrote BOTH trade (200) and fee ("0.6") before our FOR UPDATE lock.
        const staleSwap = makeSwapEvent({
            id: 'swap-race-1',
            blockTimestamp: ts,
            valueUSD: 0,
            payload: {
                tokenIn: { address: WA_USDC_ADDRESS, amount: '200' },
                tokenOut: { address: BAL_ADDRESS, amount: '1000' },
                fee: { address: BAL_ADDRESS, amount: '3', valueUSD: '0' },
            },
        });
        const alreadyRepairedSwap = makeSwapEvent({
            id: 'swap-race-1',
            blockTimestamp: ts,
            valueUSD: 200,
            payload: {
                tokenIn: { address: WA_USDC_ADDRESS, amount: '200' },
                tokenOut: { address: BAL_ADDRESS, amount: '1000' },
                fee: { address: BAL_ADDRESS, amount: '3', valueUSD: '0.6' },
            },
        });

        mockQueryRaw.mockResolvedValueOnce([staleSwap]);
        mockTxQueryRaw.mockResolvedValueOnce([alreadyRepairedSwap]);
        mockTokenCurrentPriceFindMany.mockResolvedValueOnce([{ tokenAddress: WA_USDC_ADDRESS, price: 1 }]);
        mockTokenPriceFindMany.mockResolvedValueOnce([{ tokenAddress: WA_USDC_ADDRESS, timestamp: ts, price: 1 }]);

        const swapResult = await backfillEventPrices(Chain.MAINNET, { types: [PoolEventType.SWAP] });
        expect(swapResult).toEqual({ updatedJoinExitCount: 0, updatedSwapCount: 0, updatedPoolIds: [] });
        expect(mockPoolEventUpdate).not.toHaveBeenCalled();
        expect(mockSwapRefreshUpsert).not.toHaveBeenCalled();

        // Case 2: Disjoint concurrent merge on JOIN event:
        // Outer read had both tokens at 0; this run only knows BAL ($2 -> $200).
        // Before our FOR UPDATE lock, another run already filled WA_USDC ($100).
        // Merging against the locked live row must preserve WA_USDC ($100) and add BAL ($200) -> total $300.
        vi.clearAllMocks();
        mockSwapRefreshFindMany.mockResolvedValue([]);
        const staleJoin = makeJoinExitEvent({
            id: 'join-race-2',
            blockTimestamp: ts,
            valueUSD: 0,
            payload: {
                tokens: [
                    { address: BAL_ADDRESS, amount: '100', valueUSD: 0 },
                    { address: WA_USDC_ADDRESS, amount: '100', valueUSD: 0 },
                ],
            },
        });
        const partiallyUpdatedLiveJoin = makeJoinExitEvent({
            id: 'join-race-2',
            blockTimestamp: ts,
            valueUSD: 100,
            payload: {
                tokens: [
                    { address: BAL_ADDRESS, amount: '100', valueUSD: 0 },
                    { address: WA_USDC_ADDRESS, amount: '100', valueUSD: 100 },
                ],
            },
        });

        mockQueryRaw.mockResolvedValueOnce([staleJoin]);
        mockTxQueryRaw.mockResolvedValueOnce([partiallyUpdatedLiveJoin]);
        mockTokenCurrentPriceFindMany.mockResolvedValueOnce([{ tokenAddress: BAL_ADDRESS, price: 2 }]);
        mockTokenPriceFindMany.mockResolvedValueOnce([{ tokenAddress: BAL_ADDRESS, timestamp: ts, price: 2 }]);

        const joinResult = await backfillEventPrices(Chain.MAINNET, { types: [PoolEventType.JOIN] });
        expect(joinResult).toEqual({ updatedJoinExitCount: 1, updatedSwapCount: 0, updatedPoolIds: [POOL_ID] });
        expect(mockPoolEventUpdate).toHaveBeenCalledWith({
            where: { id_chain: { id: 'join-race-2', chain: Chain.MAINNET } },
            data: {
                valueUSD: 300,
                payload: {
                    tokens: [
                        { address: BAL_ADDRESS, amount: '100', valueUSD: 200 },
                        { address: WA_USDC_ADDRESS, amount: '100', valueUSD: 100 },
                    ],
                },
            },
        });
    });

    it('paginates with keyset cursor across multiple batches and returns early on empty poolIds', async () => {
        const emptyResult = await backfillEventPrices(Chain.MAINNET, { poolIds: [] });
        expect(emptyResult).toEqual({ updatedJoinExitCount: 0, updatedSwapCount: 0, updatedPoolIds: [] });
        expect(mockQueryRaw).not.toHaveBeenCalled();

        const ts = 1795165200;
        const j1 = makeJoinExitEvent({
            id: 'j1',
            blockTimestamp: ts,
            blockNumber: 100,
            logIndex: 1,
            valueUSD: 0,
            payload: { tokens: [{ address: BAL_ADDRESS, amount: '10', valueUSD: 0 }] },
        });
        const j2 = makeJoinExitEvent({
            id: 'j2',
            blockTimestamp: ts,
            blockNumber: 100,
            logIndex: 2,
            valueUSD: 0,
            payload: { tokens: [{ address: BAL_ADDRESS, amount: '20', valueUSD: 0 }] },
        });
        const j3 = makeJoinExitEvent({
            id: 'j3',
            blockTimestamp: ts,
            blockNumber: 101,
            logIndex: 0,
            valueUSD: 0,
            payload: { tokens: [{ address: BAL_ADDRESS, amount: '30', valueUSD: 0 }] },
        });
        mockQueryRaw.mockResolvedValueOnce([j1, j2]).mockResolvedValueOnce([j3]);
        mockTxQueryRaw.mockResolvedValueOnce([j1, j2]).mockResolvedValueOnce([j3]);
        mockTokenCurrentPriceFindMany.mockResolvedValue([{ tokenAddress: BAL_ADDRESS, price: 2 }]);
        mockTokenPriceFindMany.mockResolvedValue([{ tokenAddress: BAL_ADDRESS, timestamp: ts, price: 2 }]);

        const result = await backfillEventPrices(Chain.MAINNET, {
            types: [PoolEventType.JOIN],
            batchSize: 2,
        });

        expect(result.updatedJoinExitCount).toBe(3);
        expect(mockQueryRaw).toHaveBeenCalledTimes(2);
    });

    it('does not lock, write, or log when dust amounts underflow to 0', async () => {
        mockQueryRaw.mockResolvedValueOnce([
            makeJoinExitEvent({
                id: 'dust-1',
                valueUSD: 0,
                payload: { tokens: [{ address: BAL_ADDRESS, amount: '1e-320', valueUSD: 0 }] },
            }),
        ]);
        mockTokenCurrentPriceFindMany.mockResolvedValueOnce([{ tokenAddress: BAL_ADDRESS, price: 1e-10 }]);
        mockTokenPriceFindMany.mockResolvedValueOnce([]);
        mockTokenPriceFindFirst.mockResolvedValue(null);

        const result = await backfillEventPrices(Chain.MAINNET, {
            types: [PoolEventType.JOIN],
            batchSize: 10,
        });

        expect(result).toEqual({ updatedJoinExitCount: 0, updatedSwapCount: 0, updatedPoolIds: [] });
        expect(mockTransaction).not.toHaveBeenCalled();
        expect(mockPoolEventUpdate).not.toHaveBeenCalled();
        expect(infoSpy).not.toHaveBeenCalled();
    });
});

describe('backfillEventPricesForChains', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.spyOn(logger, 'info').mockImplementation(() => undefined);
        vi.spyOn(logger, 'error').mockImplementation(() => undefined);
        mockQueryRaw.mockResolvedValue([]);
        mockTxQueryRaw.mockResolvedValue([]);
        mockTxExecuteRaw.mockResolvedValue(0);
        mockTransaction.mockImplementation(defaultMockTransaction);
        mockSwapRefreshFindMany.mockResolvedValue([]);
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('scans all-time JOIN/EXIT and SWAP events per chain and isolates per-chain errors', async () => {
        // MAINNET fails on JOIN/EXIT query; BASE still runs both JOIN/EXIT and SWAP queries
        mockQueryRaw
            .mockRejectedValueOnce(new Error('mainnet query failed'))
            .mockResolvedValueOnce([]) // BASE JOIN/EXIT
            .mockResolvedValueOnce([]); // BASE SWAP

        await expect(backfillEventPricesForChains([Chain.MAINNET, Chain.BASE])).rejects.toThrow('mainnet query failed');

        // 1 failed call for MAINNET + 2 calls (JOIN/EXIT + all-time SWAP) for BASE
        expect(mockQueryRaw).toHaveBeenCalledTimes(3);
    });
});
