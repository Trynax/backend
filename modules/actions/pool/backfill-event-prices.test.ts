import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Chain, PoolEventType } from '@prisma/client';
import { JoinExitEvent, SwapEvent } from '../../../prisma/prisma-types';

const {
    mockQueryRaw,
    mockTokenCurrentPriceFindMany,
    mockTokenPriceFindMany,
    mockTokenPriceFindFirst,
    mockPoolTokenFindMany,
    mockPoolEventUpdate,
    mockBulkExecute,
    mockUpdateVolumeAndFees,
} = vi.hoisted(() => ({
    mockQueryRaw: vi.fn(),
    mockTokenCurrentPriceFindMany: vi.fn(),
    mockTokenPriceFindMany: vi.fn(),
    mockTokenPriceFindFirst: vi.fn(),
    mockPoolTokenFindMany: vi.fn(),
    mockPoolEventUpdate: vi.fn((args: unknown) => ({ op: 'poolEventUpdate', args })),
    mockBulkExecute: vi.fn(async (ops: unknown[]) => ops),
    mockUpdateVolumeAndFees: vi.fn(async () => undefined),
}));

vi.mock('../../../prisma/prisma-client', () => ({
    prisma: {
        $queryRaw: mockQueryRaw,
        prismaTokenCurrentPrice: { findMany: mockTokenCurrentPriceFindMany },
        prismaTokenPrice: {
            findMany: mockTokenPriceFindMany,
            findFirst: mockTokenPriceFindFirst,
        },
        prismaPoolToken: { findMany: mockPoolTokenFindMany },
        prismaPoolEvent: { update: mockPoolEventUpdate },
    },
}));

vi.mock('../../../prisma/prisma-util', () => ({
    prismaBulkExecuteOperations: mockBulkExecute,
}));

vi.mock('./update-volume-and-fees', () => ({
    updateVolumeAndFees: mockUpdateVolumeAndFees,
}));

import {
    backfillEventPrices,
    backfillEventPricesAfterPriceUpdate,
    backfillEventPricesForPriceUpdate,
    snapshotPricedTokens,
} from './backfill-event-prices';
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
        mockTokenCurrentPriceFindMany.mockResolvedValue([]);
        mockTokenPriceFindMany.mockResolvedValue([]);
        mockTokenPriceFindFirst.mockResolvedValue(null);
        mockPoolTokenFindMany.mockResolvedValue([]);
    });

    afterEach(() => {
        infoSpy.mockRestore();
        errorSpy.mockRestore();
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
        expect(mockBulkExecute).toHaveBeenCalledWith(expect.any(Array), true, 100);
        expect(mockUpdateVolumeAndFees).not.toHaveBeenCalled();
        expect(infoSpy).toHaveBeenCalledWith(
            'Backfilled pool event USD prices',
            expect.objectContaining({
                chain: Chain.MAINNET,
                updatedJoinExitCount: 1,
                updatedSwapCount: 0,
                poolCount: 1,
            }),
        );

        vi.restoreAllMocks();
    });

    it('uses exact hourly bucket price without findFirst queries when available, and midnight bucket for events older than 100 days', async () => {
        const nowSec = 1800000000;
        vi.spyOn(Date, 'now').mockReturnValue(nowSec * 1000);

        const recentTs = nowSec - 1800; // within 100 days
        const recentBucket = Math.floor(recentTs / 3600) * 3600;
        const oldTs = nowSec - 120 * 86400 + 7200; // 120 days ago, 02:00 UTC
        const oldMidnightBucket = Math.floor(oldTs / 86400) * 86400;

        mockQueryRaw.mockResolvedValueOnce([
            makeJoinExitEvent({
                id: 'recent-join',
                blockTimestamp: recentTs,
                valueUSD: 0,
                payload: { tokens: [{ address: BAL_ADDRESS, amount: '100', valueUSD: 0 }] },
            }),
            makeJoinExitEvent({
                id: 'old-exit',
                type: PoolEventType.EXIT,
                blockTimestamp: oldTs,
                valueUSD: 0,
                payload: { tokens: [{ address: BAL_ADDRESS, amount: '50', valueUSD: 0 }] },
            }),
        ]);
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
        expect(mockPoolEventUpdate).toHaveBeenNthCalledWith(1, {
            where: { id_chain: { id: 'recent-join', chain: Chain.MAINNET } },
            data: {
                valueUSD: 200,
                payload: { tokens: [{ address: BAL_ADDRESS, amount: '100', valueUSD: 200 }] },
            },
        });
        expect(mockPoolEventUpdate).toHaveBeenNthCalledWith(2, {
            where: { id_chain: { id: 'old-exit', chain: Chain.MAINNET } },
            data: {
                valueUSD: 225,
                payload: { tokens: [{ address: BAL_ADDRESS, amount: '50', valueUSD: 225 }] },
            },
        });

        vi.restoreAllMocks();
    });

    it('picks the closer of before/after historical prices and reuses cached price gaps across events', async () => {
        const nowSec = 1796120000;
        vi.spyOn(Date, 'now').mockReturnValue(nowSec * 1000);

        // Two events inside the same gap between 08:00 (1795161600) and 11:00 (1795172400):
        // Event 1 at 08:30 (closer to 08:00 -> $1.50), Event 2 at 10:45 (closer to 11:00 -> $2.50).
        const tsNearBefore = 1795163400; // 08:30
        const tsNearAfter = 1795171500; // 10:45
        mockQueryRaw.mockResolvedValueOnce([
            makeJoinExitEvent({
                id: 'e1',
                blockTimestamp: tsNearBefore,
                valueUSD: 0,
                payload: { tokens: [{ address: BAL_ADDRESS, amount: '10', valueUSD: 0 }] },
            }),
            makeJoinExitEvent({
                id: 'e2',
                blockTimestamp: tsNearAfter,
                valueUSD: 0,
                payload: { tokens: [{ address: BAL_ADDRESS, amount: '10', valueUSD: 0 }] },
            }),
        ]);
        mockTokenCurrentPriceFindMany.mockResolvedValueOnce([{ tokenAddress: BAL_ADDRESS, price: 9.0 }]);
        mockTokenPriceFindMany.mockResolvedValueOnce([]);
        mockTokenPriceFindFirst
            .mockResolvedValueOnce({ timestamp: 1795161600, price: 1.5 })
            .mockResolvedValueOnce({ timestamp: 1795172400, price: 2.5 });

        const result = await backfillEventPrices(Chain.MAINNET, { types: [PoolEventType.JOIN] });

        expect(result.updatedJoinExitCount).toBe(2);
        // Only one (before, after) lookup pair for both events because e2 falls inside the cached (08:00, 11:00) gap.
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

        vi.restoreAllMocks();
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

    it('backfills SWAP valueUSD, fee, dynamicFee, and surplus while preserving existing positive fields and refreshing volume/fees for recent swaps only', async () => {
        const nowSec = 1796120000;
        vi.spyOn(Date, 'now').mockReturnValue(nowSec * 1000);

        const recentTs = nowSec - 3600; // 1h ago (within 48h)
        const recentBucket = Math.floor(recentTs / 3600) * 3600;
        const oldTs = nowSec - 5 * 86400; // 5d ago (outside 48h)
        const oldBucket = Math.floor(oldTs / 3600) * 3600;

        const swap1 = makeSwapEvent({
            id: 'swap-recent',
            poolId: '0xpool-recent',
            blockTimestamp: recentTs,
            valueUSD: 0,
            payload: {
                tokenIn: { address: BAL_ADDRESS, amount: '100' },
                tokenOut: { address: WA_USDC_ADDRESS, amount: '10' },
                fee: { address: BAL_ADDRESS, amount: '0.3', valueUSD: '0' },
                dynamicFee: { address: BAL_ADDRESS, amount: '0.1', valueUSD: '0' },
                surplus: { address: BAL_ADDRESS, amount: '0.2', valueUSD: '0' },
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
                fee: { address: BAL_ADDRESS, amount: '3', valueUSD: '0' },
            },
        });

        mockQueryRaw.mockResolvedValueOnce([swap1, swap2]);
        mockTokenCurrentPriceFindMany.mockResolvedValueOnce([{ tokenAddress: BAL_ADDRESS, price: 0.5 }]);
        mockTokenPriceFindMany.mockResolvedValueOnce([
            { tokenAddress: BAL_ADDRESS, timestamp: recentBucket, price: 2.0 },
            { tokenAddress: BAL_ADDRESS, timestamp: oldBucket, price: 0.12 },
        ]);

        const result = await backfillEventPrices(Chain.MAINNET, { types: [PoolEventType.SWAP] });

        expect(result).toEqual({
            updatedJoinExitCount: 0,
            updatedSwapCount: 2,
            updatedPoolIds: ['0xpool-recent', '0xpool-old'],
        });
        expect(mockPoolEventUpdate).toHaveBeenNthCalledWith(1, {
            where: { id_chain: { id: 'swap-recent', chain: Chain.MAINNET } },
            data: {
                valueUSD: 200,
                payload: {
                    tokenIn: { address: BAL_ADDRESS, amount: '100' },
                    tokenOut: { address: WA_USDC_ADDRESS, amount: '10' },
                    fee: { address: BAL_ADDRESS, amount: '0.3', valueUSD: '0.6' },
                    dynamicFee: { address: BAL_ADDRESS, amount: '0.1', valueUSD: '0.2' },
                    surplus: { address: BAL_ADDRESS, amount: '0.2', valueUSD: '0.4' },
                },
            },
        });
        expect(mockPoolEventUpdate).toHaveBeenNthCalledWith(2, {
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
        expect(mockUpdateVolumeAndFees).toHaveBeenCalledTimes(1);
        expect(mockUpdateVolumeAndFees).toHaveBeenCalledWith(Chain.MAINNET, ['0xpool-recent']);

        vi.restoreAllMocks();
    });

    it('paginates with keyset cursor across multiple batches and returns early on empty poolIds', async () => {
        const emptyResult = await backfillEventPrices(Chain.MAINNET, { poolIds: [] });
        expect(emptyResult).toEqual({ updatedJoinExitCount: 0, updatedSwapCount: 0, updatedPoolIds: [] });
        expect(mockQueryRaw).not.toHaveBeenCalled();

        const ts = 1795165200;
        mockQueryRaw
            .mockResolvedValueOnce([
                makeJoinExitEvent({
                    id: 'j1',
                    blockTimestamp: ts,
                    blockNumber: 100,
                    logIndex: 1,
                    valueUSD: 0,
                    payload: { tokens: [{ address: BAL_ADDRESS, amount: '10', valueUSD: 0 }] },
                }),
                makeJoinExitEvent({
                    id: 'j2',
                    blockTimestamp: ts,
                    blockNumber: 100,
                    logIndex: 2,
                    valueUSD: 0,
                    payload: { tokens: [{ address: BAL_ADDRESS, amount: '20', valueUSD: 0 }] },
                }),
            ])
            .mockResolvedValueOnce([
                makeJoinExitEvent({
                    id: 'j3',
                    blockTimestamp: ts,
                    blockNumber: 101,
                    logIndex: 0,
                    valueUSD: 0,
                    payload: { tokens: [{ address: BAL_ADDRESS, amount: '30', valueUSD: 0 }] },
                }),
            ]);
        mockTokenCurrentPriceFindMany.mockResolvedValue([{ tokenAddress: BAL_ADDRESS, price: 2 }]);
        mockTokenPriceFindMany.mockResolvedValue([{ tokenAddress: BAL_ADDRESS, timestamp: ts, price: 2 }]);

        const result = await backfillEventPrices(Chain.MAINNET, {
            types: [PoolEventType.JOIN],
            batchSize: 2,
        });

        expect(result.updatedJoinExitCount).toBe(3);
        expect(mockQueryRaw).toHaveBeenCalledTimes(2);
    });

    it('does not loop or log when dust amounts underflow to 0', async () => {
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
        expect(mockPoolEventUpdate).not.toHaveBeenCalled();
        expect(infoSpy).not.toHaveBeenCalled();
    });
});

describe('backfillEventPricesAfterPriceUpdate and snapshotPricedTokens', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.spyOn(logger, 'info').mockImplementation(() => undefined);
        vi.spyOn(logger, 'error').mockImplementation(() => undefined);
        mockQueryRaw.mockResolvedValue([]);
        mockTokenCurrentPriceFindMany.mockResolvedValue([]);
        mockTokenPriceFindMany.mockResolvedValue([]);
        mockTokenPriceFindFirst.mockResolvedValue(null);
        mockPoolTokenFindMany.mockResolvedValue([]);
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('snapshots priced tokens per chain with normalized addresses', async () => {
        mockTokenCurrentPriceFindMany.mockResolvedValueOnce([
            { chain: Chain.MAINNET, tokenAddress: '0xBA100000625a3754423978a60c9317c58a424e3d' },
            { chain: Chain.BASE, tokenAddress: '0x4200000000000000000000000000000000000006' },
        ]);

        const snapshot = await snapshotPricedTokens([Chain.MAINNET, Chain.BASE]);

        expect(snapshot.get(Chain.MAINNET)).toEqual(new Set([BAL_ADDRESS]));
        expect(snapshot.get(Chain.BASE)).toEqual(new Set(['0x4200000000000000000000000000000000000006']));
    });

    it('backfills all-time JOIN/EXIT, 48h SWAP, and all-time SWAP for pools containing newly priced tokens', async () => {
        mockPoolTokenFindMany.mockResolvedValueOnce([{ poolId: POOL_ID }]);
        mockQueryRaw
            .mockResolvedValueOnce([]) // JOIN/EXIT all-time
            .mockResolvedValueOnce([]) // SWAP 48h
            .mockResolvedValueOnce([]); // SWAP all-time for affected pool

        await backfillEventPricesForPriceUpdate(Chain.MAINNET, [BAL_ADDRESS]);

        expect(mockPoolTokenFindMany).toHaveBeenCalledWith({
            where: { chain: Chain.MAINNET, address: { in: [BAL_ADDRESS] } },
            select: { poolId: true },
            distinct: ['poolId'],
        });
        expect(mockQueryRaw).toHaveBeenCalledTimes(3);
    });

    it('diffs before/after priced tokens across chains and isolates per-chain errors', async () => {
        const pricedBefore = new Map<Chain, Set<string>>([
            [Chain.MAINNET, new Set([WA_USDC_ADDRESS])],
            [Chain.BASE, new Set()],
        ]);
        mockTokenCurrentPriceFindMany.mockResolvedValueOnce([
            { chain: Chain.MAINNET, tokenAddress: WA_USDC_ADDRESS },
            { chain: Chain.MAINNET, tokenAddress: BAL_ADDRESS }, // newly priced!
            { chain: Chain.BASE, tokenAddress: '0x4200000000000000000000000000000000000006' },
        ]);
        mockPoolTokenFindMany.mockResolvedValueOnce([{ poolId: POOL_ID }]);

        // Fail MAINNET first query, succeed BASE queries
        mockQueryRaw
            .mockRejectedValueOnce(new Error('mainnet query failed'))
            .mockResolvedValueOnce([]) // BASE JOIN/EXIT
            .mockResolvedValueOnce([]) // BASE SWAP 48h
            .mockResolvedValueOnce([]); // BASE SWAP newly priced pool

        await expect(backfillEventPricesAfterPriceUpdate([Chain.MAINNET, Chain.BASE], pricedBefore)).rejects.toThrow(
            'mainnet query failed',
        );

        // BASE still ran despite MAINNET failing
        expect(mockPoolTokenFindMany).toHaveBeenCalledWith({
            where: {
                chain: Chain.BASE,
                address: { in: ['0x4200000000000000000000000000000000000006'] },
            },
            select: { poolId: true },
            distinct: ['poolId'],
        });
    });
});
