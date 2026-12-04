import { Chain, PoolEventType, PrismaPoolType } from '@prisma/client';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import config from '../../config';
import { prisma } from '../../prisma/prisma-client';
import { resetTestDatabase } from './database';

describe('PostgreSQL schema, enums, triggers, and custom indexes', () => {
    beforeEach(async () => {
        await resetTestDatabase();
    });

    afterAll(async () => {
        await prisma.$disconnect();
    });

    it('includes every configured chain in the PostgreSQL Chain enum and accepts PartitionedPoolEvent writes', async () => {
        const configuredChains = Object.keys(config) as Chain[];
        expect(configuredChains.length).toBeGreaterThan(0);

        const enumRows = await prisma.$queryRaw<{ enumlabel: string }[]>`
            SELECT e.enumlabel
            FROM pg_enum e
            JOIN pg_type t ON t.oid = e.enumtypid
            WHERE t.typname = 'Chain'
        `;
        const dbChains = new Set(enumRows.map((row) => row.enumlabel));

        for (const chain of configuredChains) {
            expect(dbChains.has(chain), `Missing PostgreSQL Chain enum value for ${chain}`).toBe(true);

            await prisma.prismaPoolEvent.create({
                data: {
                    id: `chain-smoke-${chain}`,
                    tx: '0x0000000000000000000000000000000000000000000000000000000000000001',
                    type: PoolEventType.SWAP,
                    chain,
                    poolId: '0x0000000000000000000000000000000000000010',
                    userAddress: '0x0000000000000000000000000000000000000020',
                    blockNumber: 1,
                    blockTimestamp: 1_700_000_000,
                    logIndex: 0,
                    protocolVersion: 3,
                    valueUSD: 100,
                    payload: {},
                },
            });
        }

        expect(await prisma.prismaPoolEvent.count()).toBe(configuredChains.length);
    });

    it('installs the partial index used by unpriced swap backfill', async () => {
        const indexes = await prisma.$queryRaw<{ indexname: string; indexdef: string }[]>`
            SELECT indexname, indexdef
            FROM pg_indexes
            WHERE schemaname = 'public'
              AND tablename = 'PartitionedPoolEvent'
              AND indexname = 'PartitionedPoolEvent_unpriced_swap_idx'
        `;

        expect(indexes).toHaveLength(1);
        expect(indexes[0].indexdef).toContain(`type = 'SWAP'::"PoolEventType"`);
        expect(indexes[0].indexdef).toContain(`"valueUSD" <= (0)::double precision`);
    });

    it('populates and updates PrismaPool.search_vector via triggers when pool and token metadata change', async () => {
        const poolId = '0x0000000000000000000000000000000000000100';
        const wrappedAddr = '0x0000000000000000000000000000000000000101';
        const underlyingAddr = '0x0000000000000000000000000000000000000102';

        await prisma.prismaToken.createMany({
            data: [
                { address: underlyingAddr, chain: Chain.SEPOLIA, symbol: 'USDC', name: 'USD Coin', decimals: 6 },
                {
                    address: wrappedAddr,
                    chain: Chain.SEPOLIA,
                    symbol: 'waUSDC',
                    name: 'Wrapped Aave USDC',
                    decimals: 6,
                },
            ],
        });

        await prisma.prismaPool.create({
            data: {
                id: poolId,
                address: poolId,
                chain: Chain.SEPOLIA,
                createTime: 1_700_000_000,
                symbol: 'FRNT-STABLE',
                name: 'Frontier Stable Pool',
                type: PrismaPoolType.STABLE,
                protocolVersion: 3,
                swapFeeManager: '0x0000000000000000000000000000000000000000',
            },
        });

        await prisma.prismaPoolToken.create({
            data: {
                id: `${poolId}-${wrappedAddr}`,
                poolId,
                chain: Chain.SEPOLIA,
                address: wrappedAddr,
                index: 0,
                balance: '1000',
                balanceUSD: 1000,
            },
        });

        const initialVector = await prisma.$queryRaw<{ vec: string | null }[]>`
            SELECT search_vector::text AS vec
            FROM "PrismaPool"
            WHERE id = ${poolId} AND chain = ${Chain.SEPOLIA}::"Chain"
        `;
        expect(initialVector[0]?.vec).toBeTruthy();
        expect(initialVector[0]?.vec).toContain('frontier');
        expect(initialVector[0]?.vec).toContain('wausdc');

        // Updating underlyingTokenAddress must fire trig_update_pool_search_vector_on_prismatoken_change
        await prisma.prismaToken.update({
            where: { address_chain: { address: wrappedAddr, chain: Chain.SEPOLIA } },
            data: { underlyingTokenAddress: underlyingAddr, symbol: 'waUSDCv2' },
        });

        const updatedVector = await prisma.$queryRaw<{ vec: string | null }[]>`
            SELECT search_vector::text AS vec
            FROM "PrismaPool"
            WHERE id = ${poolId} AND chain = ${Chain.SEPOLIA}::"Chain"
        `;
        expect(updatedVector[0]?.vec).toContain('wausdcv2');
        expect(updatedVector[0]?.vec).toContain('usdc');
    });
});
