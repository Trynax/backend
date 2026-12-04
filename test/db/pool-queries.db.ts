import { Chain, PrismaLastBlockSyncedCategory, PrismaPoolAprType, PrismaPoolType } from '@prisma/client';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { syncIncentivizedCategory } from '../../modules/actions/pool/sync-incentivized-category';
import { syncTvl } from '../../modules/actions/token/sync-tvl';
import { AprRepository } from '../../modules/aprs/apr-repository';
import { PoolGqlLoaderService } from '../../modules/pool/lib/pool-gql-loader.service';
import { balancesToDb } from '../../modules/user/lib/bpt-balances/helpers/balances-to-db';
import { prisma } from '../../prisma/prisma-client';
import { resetTestDatabase } from './database';

describe('Pool search, TVL, category, APR, and holder-count raw SQL against PostgreSQL', () => {
    const tokenA = '0x0000000000000000000000000000000000000201';
    const tokenB = '0x0000000000000000000000000000000000000202';
    const poolA = '0x0000000000000000000000000000000000000301';
    const poolB = '0x0000000000000000000000000000000000000302';
    const blacklistedPool = '0x0000000000000000000000000000000000000303';

    beforeEach(async () => {
        await resetTestDatabase();

        await prisma.prismaToken.createMany({
            data: [
                { address: tokenA, chain: Chain.SEPOLIA, symbol: 'WETH', name: 'Wrapped Ether', decimals: 18 },
                { address: tokenB, chain: Chain.SEPOLIA, symbol: 'USDC', name: 'USD Coin', decimals: 6 },
                { address: poolA, chain: Chain.SEPOLIA, symbol: 'BPT-A', name: 'Pool A BPT', decimals: 18 },
                { address: poolB, chain: Chain.SEPOLIA, symbol: 'BPT-B', name: 'Pool B BPT', decimals: 18 },
                {
                    address: blacklistedPool,
                    chain: Chain.SEPOLIA,
                    symbol: 'BPT-BLK',
                    name: 'Blocked Pool BPT',
                    decimals: 18,
                },
            ],
        });

        await prisma.prismaPool.createMany({
            data: [
                {
                    id: poolA,
                    address: poolA,
                    chain: Chain.SEPOLIA,
                    createTime: 1_700_000_000,
                    symbol: '50WETH-50USDC',
                    name: 'Frontier Alpha Weighted',
                    type: PrismaPoolType.WEIGHTED,
                    protocolVersion: 3,
                    swapFeeManager: '0x0000000000000000000000000000000000000000',
                    categories: [],
                },
                {
                    id: poolB,
                    address: poolB,
                    chain: Chain.SEPOLIA,
                    createTime: 1_700_000_000,
                    symbol: 'STABLE-USD',
                    name: 'Frontier Beta Stable',
                    type: PrismaPoolType.STABLE,
                    protocolVersion: 3,
                    swapFeeManager: '0x0000000000000000000000000000000000000000',
                    categories: ['INCENTIVIZED'],
                },
                {
                    id: blacklistedPool,
                    address: blacklistedPool,
                    chain: Chain.SEPOLIA,
                    createTime: 1_700_000_000,
                    symbol: 'BLACKLISTED-ALPHA',
                    name: 'Frontier Alpha Blacklisted',
                    type: PrismaPoolType.WEIGHTED,
                    protocolVersion: 3,
                    swapFeeManager: '0x0000000000000000000000000000000000000000',
                    categories: ['BLACK_LISTED'],
                },
            ],
        });

        await prisma.prismaPoolDynamicData.createMany({
            data: [
                {
                    id: poolA,
                    poolId: poolA,
                    chain: Chain.SEPOLIA,
                    blockNumber: 100,
                    totalShares: '100',
                    totalSharesNum: 100,
                    totalLiquidity: 5000,
                },
                {
                    id: poolB,
                    poolId: poolB,
                    chain: Chain.SEPOLIA,
                    blockNumber: 100,
                    totalShares: '50',
                    totalSharesNum: 50,
                    totalLiquidity: 2000,
                },
                {
                    id: blacklistedPool,
                    poolId: blacklistedPool,
                    chain: Chain.SEPOLIA,
                    blockNumber: 100,
                    totalShares: '100',
                    totalSharesNum: 100,
                    totalLiquidity: 9999,
                },
            ],
        });

        await prisma.prismaPoolToken.createMany({
            data: [
                {
                    id: `${poolA}-${tokenA}`,
                    poolId: poolA,
                    chain: Chain.SEPOLIA,
                    address: tokenA,
                    index: 0,
                    balance: '1',
                    balanceUSD: 3000,
                },
                {
                    id: `${poolA}-${tokenB}`,
                    poolId: poolA,
                    chain: Chain.SEPOLIA,
                    address: tokenB,
                    index: 1,
                    balance: '2000',
                    balanceUSD: 2000,
                },
                {
                    id: `${poolB}-${tokenB}`,
                    poolId: poolB,
                    chain: Chain.SEPOLIA,
                    address: tokenB,
                    index: 0,
                    balance: '2000',
                    balanceUSD: 2000,
                },
            ],
        });

        await prisma.prismaPoolExpandedTokens.createMany({
            data: [
                { poolId: poolA, chain: Chain.SEPOLIA, tokenAddress: tokenA },
                { poolId: poolA, chain: Chain.SEPOLIA, tokenAddress: tokenB },
                { poolId: poolB, chain: Chain.SEPOLIA, tokenAddress: tokenB },
            ],
        });
    });

    afterAll(async () => {
        await prisma.$disconnect();
    });

    it('executes full-text search via PoolGqlLoaderService and excludes BLACK_LISTED pools', async () => {
        const loader = new PoolGqlLoaderService();

        const alphaPools = await loader.getPools({
            textSearch: 'Alpha',
            where: { chainIn: ['SEPOLIA'] },
        });
        expect(alphaPools.map((p) => p.id)).toEqual([poolA]);

        const alphaCount = await loader.getPoolsCount({
            textSearch: 'Alpha',
            where: { chainIn: ['SEPOLIA'] },
        });
        expect(alphaCount).toBe(1);

        const usdcPools = await loader.getPools({
            textSearch: 'USDC',
            where: { chainIn: ['SEPOLIA'] },
            orderBy: 'totalLiquidity',
            orderDirection: 'desc',
        });
        expect(usdcPools.map((p) => p.id)).toEqual([poolA, poolB]);
    });

    it('rolls up token TVL from PrismaPoolToken balances via syncTvl', async () => {
        expect(await syncTvl()).toBe('OK');

        const tokens = await prisma.prismaToken.findMany({
            where: { chain: Chain.SEPOLIA, address: { in: [tokenA, tokenB] } },
            orderBy: { address: 'asc' },
        });
        expect(tokens.map((t) => ({ address: t.address, tvl: t.tvl }))).toEqual([
            { address: tokenA, tvl: 3000 },
            { address: tokenB, tvl: 4000 },
        ]);
    });

    it('appends and removes INCENTIVIZED categories and rolls up total APR excluding summary types', async () => {
        await prisma.prismaPoolAprItem.createMany({
            data: [
                {
                    id: `${poolA}-merkl`,
                    poolId: poolA,
                    chain: Chain.SEPOLIA,
                    title: 'Merkl',
                    apr: 0.12,
                    type: PrismaPoolAprType.MERKL,
                },
                {
                    id: `${poolA}-swap-24h`,
                    poolId: poolA,
                    chain: Chain.SEPOLIA,
                    title: 'Swap 24h',
                    apr: 0.05,
                    type: PrismaPoolAprType.SWAP_FEE_24H,
                },
                {
                    id: `${poolA}-swap-7d`,
                    poolId: poolA,
                    chain: Chain.SEPOLIA,
                    title: 'Swap 7d (excluded)',
                    apr: 0.99,
                    type: PrismaPoolAprType.SWAP_FEE_7D,
                },
                {
                    id: `${poolA}-dyn-24h`,
                    poolId: poolA,
                    chain: Chain.SEPOLIA,
                    title: 'Dynamic 24h (excluded)',
                    apr: 0.88,
                    type: PrismaPoolAprType.DYNAMIC_SWAP_FEE_24H,
                },
            ],
        });

        await syncIncentivizedCategory(Chain.SEPOLIA);

        const pools = await prisma.prismaPool.findMany({
            where: { chain: Chain.SEPOLIA, id: { in: [poolA, poolB] } },
            orderBy: { id: 'asc' },
            select: { id: true, categories: true },
        });
        expect(pools).toEqual([
            { id: poolA, categories: ['INCENTIVIZED'] },
            { id: poolB, categories: [] },
        ]);

        const aprRepo = new AprRepository();
        await aprRepo.updatePoolTotalApr(Chain.SEPOLIA, [poolA, poolB]);

        const dyn = await prisma.prismaPoolDynamicData.findMany({
            where: { chain: Chain.SEPOLIA, poolId: { in: [poolA, poolB] } },
            orderBy: { poolId: 'asc' },
            select: { poolId: true, apr: true },
        });
        expect(dyn[0].apr).toBeCloseTo(0.17, 10);
        expect(dyn[1].apr).toBe(0);
    });

    it('recomputes holdersCount atomically inside balancesToDb transactions', async () => {
        const user1 = '0x0000000000000000000000000000000000000401';
        const user2 = '0x0000000000000000000000000000000000000402';

        await prisma.$transaction(
            balancesToDb(
                [
                    {
                        id: `${poolA}-${user1}`,
                        chain: Chain.SEPOLIA,
                        userAddress: user1,
                        poolId: poolA,
                        tokenAddress: poolA,
                        balance: '10',
                        balanceNum: 10,
                    },
                    {
                        id: `${poolA}-${user2}`,
                        chain: Chain.SEPOLIA,
                        userAddress: user2,
                        poolId: poolA,
                        tokenAddress: poolA,
                        balance: '5',
                        balanceNum: 5,
                    },
                ],
                Chain.SEPOLIA,
                250,
                PrismaLastBlockSyncedCategory.BPT_BALANCES_V3,
            ),
        );

        let dyn = await prisma.prismaPoolDynamicData.findUniqueOrThrow({
            where: { poolId_chain: { poolId: poolA, chain: Chain.SEPOLIA } },
        });
        expect(dyn.holdersCount).toBe(2);

        // Zeroing user2 deletes their balance row and decrements holdersCount in the same transaction
        await prisma.$transaction(
            balancesToDb(
                [
                    {
                        id: `${poolA}-${user2}`,
                        chain: Chain.SEPOLIA,
                        userAddress: user2,
                        poolId: poolA,
                        tokenAddress: poolA,
                        balance: '0',
                        balanceNum: 0,
                    },
                ],
                Chain.SEPOLIA,
                260,
                PrismaLastBlockSyncedCategory.BPT_BALANCES_V3,
            ),
        );

        dyn = await prisma.prismaPoolDynamicData.findUniqueOrThrow({
            where: { poolId_chain: { poolId: poolA, chain: Chain.SEPOLIA } },
        });
        expect(dyn.holdersCount).toBe(1);

        const cursor = await prisma.prismaLastBlockSynced.findUnique({
            where: {
                category_chain: { category: PrismaLastBlockSyncedCategory.BPT_BALANCES_V3, chain: Chain.SEPOLIA },
            },
        });
        expect(cursor?.blockNumber).toBe(260);
    });
});
