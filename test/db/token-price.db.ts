import { Chain } from '@prisma/client';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { TokenPriceService } from '../../modules/token/lib/token-price.service';
import { prisma } from '../../prisma/prisma-client';
import { resetTestDatabase } from './database';

describe('TokenPriceService raw SQL against PostgreSQL', () => {
    const tokenIn = '0x00000000000000000000000000000000000000aa';
    const tokenOut = '0x00000000000000000000000000000000000000bb';
    const service = new TokenPriceService();

    const priceRow = (tokenAddress: string, timestamp: number, price: number) => ({
        tokenAddress,
        chain: Chain.SEPOLIA,
        timestamp,
        price,
        open: price,
        high: price,
        low: price,
        close: price,
    });

    beforeEach(async () => {
        await resetTestDatabase();
        await prisma.prismaToken.createMany({
            data: [
                { address: tokenIn, chain: Chain.SEPOLIA, symbol: 'TKA', name: 'Token A', decimals: 18 },
                { address: tokenOut, chain: Chain.SEPOLIA, symbol: 'TKB', name: 'Token B', decimals: 18 },
            ],
        });
    });

    afterAll(async () => {
        await prisma.$disconnect();
    });

    it('aggregates daily buckets for getTokenPricesForRange(ALL) and applies cutoff for SEVEN_DAY', async () => {
        const todayMidnight = Math.floor(Date.now() / 1000 / 86400) * 86400;
        const oldDay = todayMidnight - 20 * 86400;
        const recentDay = todayMidnight - 2 * 86400;

        await prisma.prismaTokenPrice.createMany({
            data: [
                priceRow(tokenIn, oldDay, 10),
                priceRow(tokenIn, oldDay + 12 * 3600, 20),
                priceRow(tokenIn, recentDay, 30),
            ],
        });

        const all = await service.getTokenPricesForRange([tokenIn], 'ALL', Chain.SEPOLIA);
        expect(all).toHaveLength(2);
        expect(all.map((r) => Number(r.timestamp))).toEqual([recentDay, oldDay]);
        expect(Number(all[0].price)).toBe(30);
        expect(Number(all[1].price)).toBe(15);

        const sevenDay = await service.getTokenPricesForRange([tokenIn], 'SEVEN_DAY', Chain.SEPOLIA);
        expect(sevenDay.map((r) => r.timestamp)).toEqual([recentDay]);
    });

    it('computes matched-timestamp relative prices for SEVEN_DAY and THIRTY_DAY', async () => {
        const todayMidnight = Math.floor(Date.now() / 1000 / 86400) * 86400;
        const oldDay = todayMidnight - 15 * 86400;
        const unmatchedDay = todayMidnight - 5 * 86400;
        const recentDay = todayMidnight - 2 * 86400;

        await prisma.prismaTokenPrice.createMany({
            data: [
                priceRow(tokenIn, oldDay, 10),
                priceRow(tokenOut, oldDay, 5),
                priceRow(tokenIn, unmatchedDay, 100),
                priceRow(tokenIn, recentDay, 12),
                priceRow(tokenOut, recentDay, 3),
            ],
        });

        const thirtyDay = await service.getRelativeDataForRange(tokenIn, tokenOut, 'THIRTY_DAY', Chain.SEPOLIA);
        expect(thirtyDay).toEqual([
            { id: `${tokenIn}-${tokenOut}-${oldDay}`, timestamp: oldDay, price: 2 },
            { id: `${tokenIn}-${tokenOut}-${recentDay}`, timestamp: recentDay, price: 4 },
        ]);

        const sevenDay = await service.getRelativeDataForRange(tokenIn, tokenOut, 'SEVEN_DAY', Chain.SEPOLIA);
        expect(sevenDay).toEqual([{ id: `${tokenIn}-${tokenOut}-${recentDay}`, timestamp: recentDay, price: 4 }]);
    });

    it('purges only non-midnight prices older than 100 days', async () => {
        const todayMidnight = Math.floor(Date.now() / 1000 / 86400) * 86400;
        const oldMidnight = todayMidnight - 120 * 86400;
        const oldMidday = oldMidnight + 12 * 3600;
        const recentMidday = todayMidnight - 10 * 86400 + 6 * 3600;

        await prisma.prismaTokenPrice.createMany({
            data: [
                priceRow(tokenIn, oldMidnight, 1),
                priceRow(tokenIn, oldMidday, 2),
                priceRow(tokenIn, recentMidday, 3),
            ],
        });

        const deleted = await service.purgeOldTokenPricesForAllChains();
        expect(deleted).toBe(1);

        const remaining = await prisma.prismaTokenPrice.findMany({
            where: { tokenAddress: tokenIn, chain: Chain.SEPOLIA },
            orderBy: { timestamp: 'asc' },
        });
        expect(remaining.map((r) => r.timestamp)).toEqual([oldMidnight, recentMidday]);
    });
});
