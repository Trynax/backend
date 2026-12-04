import { Chain, PoolEventType, PrismaPoolType } from '@prisma/client';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { acquirePostgresAdvisoryLock } from '../../apps/worker/job-handlers';
import { backfillEventPrices } from '../../modules/actions/pool/backfill-event-prices';
import { backfillSwapAttribution } from '../../modules/actions/pool/v3/backfill-swap-attribution';
import { SwapFeeAprHandler } from '../../modules/aprs/handlers/swap-fee-apr/swap-fee-apr-handler';
import { now, roundToMidnight } from '../../modules/common/time';
import { eventsRepository } from '../../modules/repositories/events';
import { prisma } from '../../prisma/prisma-client';
import { createIsolatedPrismaClient, resetTestDatabase } from './database';

describe('PartitionedPoolEvent raw SQL, backfills, and PostgreSQL advisory locks', () => {
    const poolId = '0x0000000000000000000000000000000000000500';
    const tokenIn = '0x0000000000000000000000000000000000000501';
    const tokenOut = '0x0000000000000000000000000000000000000502';
    const userAddress = '0x0000000000000000000000000000000000000503';

    beforeEach(async () => {
        await resetTestDatabase();

        await prisma.prismaToken.createMany({
            data: [
                { address: tokenIn, chain: Chain.SEPOLIA, symbol: 'TKA', name: 'Token A', decimals: 18 },
                { address: tokenOut, chain: Chain.SEPOLIA, symbol: 'TKB', name: 'Token B', decimals: 18 },
            ],
        });

        await prisma.prismaPool.create({
            data: {
                id: poolId,
                address: poolId,
                chain: Chain.SEPOLIA,
                createTime: 1_700_000_000,
                symbol: 'TKA-TKB',
                name: 'Token A / Token B',
                type: PrismaPoolType.WEIGHTED,
                protocolVersion: 3,
                swapFeeManager: '0x0000000000000000000000000000000000000000',
            },
        });

        await prisma.prismaPoolDynamicData.create({
            data: {
                id: poolId,
                poolId,
                chain: Chain.SEPOLIA,
                blockNumber: 1000,
                totalShares: '100',
                totalSharesNum: 100,
                totalLiquidity: 10_000,
                aggregateSwapFee: '0.5',
                protocolSwapFee: '0.5',
            },
        });
    });

    afterAll(async () => {
        await prisma.$disconnect();
    });

    it('aggregates swap stats, daily blocks, and 24h swap fee APR from PartitionedPoolEvent JSONB', async () => {
        const current = now();
        const swapTs = current - 3600;
        const swapDay = roundToMidnight(swapTs);

        await prisma.prismaPoolEvent.createMany({
            data: [
                {
                    id: 'swap-1',
                    tx: '0x0000000000000000000000000000000000000000000000000000000000000011',
                    type: PoolEventType.SWAP,
                    chain: Chain.SEPOLIA,
                    poolId,
                    userAddress,
                    blockNumber: 1010,
                    blockTimestamp: swapTs,
                    logIndex: 1,
                    protocolVersion: 3,
                    valueUSD: 1000,
                    payload: {
                        tokenIn: { address: tokenIn, amount: '10', valueUSD: '1000' },
                        tokenOut: { address: tokenOut, amount: '500', valueUSD: '1000' },
                        fee: { address: tokenIn, amount: '0.1', valueUSD: '10' },
                        dynamicFee: { address: tokenIn, amount: '0.02', valueUSD: '2' },
                        surplus: { address: tokenOut, amount: '0', valueUSD: '0' },
                    },
                },
                {
                    id: 'swap-2',
                    tx: '0x0000000000000000000000000000000000000000000000000000000000000012',
                    type: PoolEventType.SWAP,
                    chain: Chain.SEPOLIA,
                    poolId,
                    userAddress,
                    blockNumber: 1020,
                    blockTimestamp: swapTs + 60,
                    logIndex: 2,
                    protocolVersion: 3,
                    valueUSD: 500,
                    payload: {
                        tokenIn: { address: tokenIn, amount: '5', valueUSD: '500' },
                        tokenOut: { address: tokenOut, amount: '250', valueUSD: '500' },
                        fee: { address: tokenIn, amount: '0.05', valueUSD: '5' },
                        dynamicFee: { address: tokenIn, amount: '0.01', valueUSD: '1' },
                        surplus: { address: tokenOut, amount: '0', valueUSD: '0' },
                    },
                },
            ],
        });

        const stats = await eventsRepository.getSwapStats({
            chain: Chain.SEPOLIA,
            poolIds: [poolId],
            since: current - 86400,
        });
        expect(stats).toHaveLength(1);
        expect(Number(stats[0].volume)).toBe(1500);
        expect(Number(stats[0].fees)).toBe(15);
        expect(Number(stats[0].dynamicFees)).toBe(3);
        expect(Number(stats[0].swapsCount)).toBe(2);

        const daily = await eventsRepository.getDailySwapsStats(Chain.SEPOLIA, current - 86400, undefined, [poolId]);
        expect(daily).toHaveLength(1);
        expect(daily[0].timestamp).toBe(swapDay);
        expect(Number(daily[0].volume24h)).toBe(1500);

        const blocks = await eventsRepository.getDailyBlockNumbers(Chain.SEPOLIA, 2);
        expect(blocks).toEqual([{ timestamp: swapDay, number: 1010 }]);

        const aprHandler = new SwapFeeAprHandler();
        const aprItems = await aprHandler.calculateAprForPools([
            {
                id: poolId,
                chain: Chain.SEPOLIA,
                type: PrismaPoolType.WEIGHTED,
                protocolVersion: 3,
                dynamicData: {
                    totalLiquidity: 10_000,
                    protocolSwapFee: '0.5',
                    protocolYieldFee: null,
                    aggregateSwapFee: '0.5',
                    isInRecoveryMode: false,
                },
            } as any,
        ]);

        const swapApr = aprItems.find((item) => item.type === 'SWAP_FEE_24H');
        const dynApr = aprItems.find((item) => item.type === 'DYNAMIC_SWAP_FEE_24H');
        // ((15 * 365) / 10000) * (1 - 0.5) = 0.27375
        expect(swapApr?.apr).toBeCloseTo(0.27375, 8);
        // ((3 * 365) / 10000) * (1 - 0.5) = 0.05475
        expect(dynApr?.apr).toBeCloseTo(0.05475, 8);
    });

    it('patches SWAP payload attribution in-place via backfillSwapAttribution and stays idempotent', async () => {
        const swapId = 'swap-attr-1';
        const routerAddress = '0x0000000000000000000000000000000000000999';

        await prisma.prismaPoolEvent.create({
            data: {
                id: swapId,
                tx: '0x0000000000000000000000000000000000000000000000000000000000000021',
                type: PoolEventType.SWAP,
                chain: Chain.SEPOLIA,
                poolId,
                userAddress,
                blockNumber: 1100,
                blockTimestamp: now() - 600,
                logIndex: 0,
                protocolVersion: 3,
                valueUSD: 420,
                payload: {
                    tokenIn: { address: tokenIn, amount: '4.2', valueUSD: '420' },
                    tokenOut: { address: tokenOut, amount: '210', valueUSD: '420' },
                    fee: { address: tokenIn, amount: '0.01', valueUSD: '1' },
                },
            },
        });

        const fakeSubgraph = {
            getAllSwaps: async () => [
                {
                    id: swapId,
                    tokenSenders: [routerAddress],
                    txTo: routerAddress,
                } as any,
            ],
        };

        const first = await backfillSwapAttribution(fakeSubgraph, Chain.SEPOLIA);
        expect(first.updatedRows).toBe(1);

        const second = await backfillSwapAttribution(fakeSubgraph, Chain.SEPOLIA);
        expect(second.updatedRows).toBe(0);

        const stored = await prisma.prismaPoolEvent.findUniqueOrThrow({
            where: { id_chain: { id: swapId, chain: Chain.SEPOLIA } },
        });
        expect(stored.valueUSD).toBe(420);
        expect(stored.payload).toMatchObject({
            tokenSenders: [routerAddress],
            txTo: routerAddress,
        });
    });

    it('backfills unpriced JOIN and SWAP events with FOR UPDATE locking and refreshes aggregates', async () => {
        const swapTs = now() - 1800;
        const swapDay = roundToMidnight(swapTs);
        const priceTs = Math.floor(swapTs / 3600) * 3600;

        await prisma.prismaTokenCurrentPrice.createMany({
            data: [
                { tokenAddress: tokenIn, chain: Chain.SEPOLIA, timestamp: priceTs, price: 100 },
                { tokenAddress: tokenOut, chain: Chain.SEPOLIA, timestamp: priceTs, price: 2 },
            ],
        });
        await prisma.prismaTokenPrice.createMany({
            data: [
                {
                    tokenAddress: tokenIn,
                    chain: Chain.SEPOLIA,
                    timestamp: priceTs,
                    price: 100,
                    open: 100,
                    high: 100,
                    low: 100,
                    close: 100,
                },
                {
                    tokenAddress: tokenOut,
                    chain: Chain.SEPOLIA,
                    timestamp: priceTs,
                    price: 2,
                    open: 2,
                    high: 2,
                    low: 2,
                    close: 2,
                },
            ],
        });

        await prisma.prismaPoolSnapshot.create({
            data: {
                id: `${poolId}-${swapDay}`,
                poolId,
                chain: Chain.SEPOLIA,
                timestamp: swapDay,
                protocolVersion: 3,
                totalLiquidity: 10_000,
                sharePrice: 100,
                volume24h: 0,
                fees24h: 0,
                surplus24h: 0,
                totalShares: '100',
                totalSharesNum: 100,
                swapsCount: 0,
                amounts: ['50', '2500'],
            },
        });

        await prisma.prismaPoolEvent.createMany({
            data: [
                {
                    id: 'unpriced-join',
                    tx: '0x0000000000000000000000000000000000000000000000000000000000000031',
                    type: PoolEventType.JOIN,
                    chain: Chain.SEPOLIA,
                    poolId,
                    userAddress,
                    blockNumber: 1200,
                    blockTimestamp: swapTs,
                    logIndex: 0,
                    protocolVersion: 3,
                    valueUSD: 0,
                    payload: {
                        tokens: [
                            { address: tokenIn, amount: '3', valueUSD: 0 },
                            { address: tokenOut, amount: '50', valueUSD: 0 },
                        ],
                    },
                },
                {
                    id: 'unpriced-swap',
                    tx: '0x0000000000000000000000000000000000000000000000000000000000000032',
                    type: PoolEventType.SWAP,
                    chain: Chain.SEPOLIA,
                    poolId,
                    userAddress,
                    blockNumber: 1201,
                    blockTimestamp: swapTs,
                    logIndex: 1,
                    protocolVersion: 3,
                    valueUSD: 0,
                    payload: {
                        tokenIn: { address: tokenIn, amount: '2', valueUSD: '0' },
                        tokenOut: { address: tokenOut, amount: '100', valueUSD: '0' },
                        fee: { address: tokenIn, amount: '0.05', valueUSD: '0' },
                    },
                },
            ],
        });

        const result = await backfillEventPrices(Chain.SEPOLIA, { poolIds: [poolId] });
        expect(result.updatedJoinExitCount).toBe(1);
        expect(result.updatedSwapCount).toBe(1);
        expect(result.updatedPoolIds).toEqual([poolId]);

        const join = await prisma.prismaPoolEvent.findUniqueOrThrow({
            where: { id_chain: { id: 'unpriced-join', chain: Chain.SEPOLIA } },
        });
        expect(join.valueUSD).toBe(400); // 3 * 100 + 50 * 2

        const swap = await prisma.prismaPoolEvent.findUniqueOrThrow({
            where: { id_chain: { id: 'unpriced-swap', chain: Chain.SEPOLIA } },
        });
        expect(swap.valueUSD).toBe(200); // 2 * 100

        // Pending refresh marker should be drained and snapshot/dynamic data refreshed
        expect(await prisma.prismaPoolSwapAggregateRefresh.count()).toBe(0);

        const snapshot = await prisma.prismaPoolSnapshot.findUniqueOrThrow({
            where: { id_chain: { id: `${poolId}-${swapDay}`, chain: Chain.SEPOLIA } },
        });
        expect(snapshot.volume24h).toBe(200);
        expect(snapshot.fees24h).toBe(5);
        expect(snapshot.swapsCount).toBe(1);

        const dyn = await prisma.prismaPoolDynamicData.findUniqueOrThrow({
            where: { poolId_chain: { poolId, chain: Chain.SEPOLIA } },
        });
        expect(dyn.volume24h).toBe(200);
        expect(dyn.fees24h).toBe(5);
        expect(dyn.lifetimeVolume).toBe(200);
    });

    it('enforces cross-session mutual exclusion via acquirePostgresAdvisoryLock', async () => {
        const clientA = createIsolatedPrismaClient(1);
        const clientB = createIsolatedPrismaClient(1);

        try {
            const releaseA = await acquirePostgresAdvisoryLock('ci-lock-test-job', clientA);
            expect(releaseA).not.toBeNull();

            // Second independent PostgreSQL session must not acquire the held lock
            const contestedB = await acquirePostgresAdvisoryLock('ci-lock-test-job', clientB);
            expect(contestedB).toBeNull();

            await releaseA!();

            const releaseB = await acquirePostgresAdvisoryLock('ci-lock-test-job', clientB);
            expect(releaseB).not.toBeNull();
            await releaseB!();
        } finally {
            await clientA.$disconnect();
            await clientB.$disconnect();
        }
    });
});
