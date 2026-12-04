import { Chain, PrismaTokenPrice } from '@prisma/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { prisma } from '../../../prisma/prisma-client';
import { TokenPriceService } from './token-price.service';

describe('TokenPriceService.getRelativeDataForRange', () => {
    afterEach(() => {
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    it('includes older daily ratios for ALL while SEVEN_DAY keeps its cutoff', async () => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-12-04T12:00:00Z'));

        const tokenIn = '0x00000000000000000000000000000000000000aa';
        const tokenOut = '0x00000000000000000000000000000000000000bb';
        const oldDay = Date.parse('2026-11-14T00:00:00Z') / 1000;
        const recentDay = Date.parse('2026-12-03T00:00:00Z') / 1000;
        const row = (tokenAddress: string, timestamp: number, close: number): PrismaTokenPrice => ({
            tokenAddress,
            timestamp,
            chain: Chain.SEPOLIA,
            updatedAt: new Date(timestamp * 1000),
            updatedBy: null,
            price: close,
            high: close,
            low: close,
            open: close,
            close,
        });
        const rows = [
            row(tokenIn, oldDay, 4),
            row(tokenOut, oldDay, 4),
            row(tokenIn, oldDay + 12 * 3600, 8),
            row(tokenOut, oldDay + 12 * 3600, 2),
            row(tokenIn, recentDay, 12),
            row(tokenOut, recentDay, 3),
        ];

        const findMany = vi
            .spyOn(prisma.prismaTokenPrice, 'findMany')
            .mockImplementation((async (args: any) =>
                rows.filter(
                    (item) =>
                        item.chain === args.where.chain &&
                        args.where.tokenAddress.in.includes(item.tokenAddress) &&
                        item.timestamp > args.where.timestamp.gt,
                )) as any);
        const queryRaw = vi.spyOn(prisma, '$queryRaw').mockResolvedValue([
            { tokenAddress: tokenIn, timestamp: oldDay, close: 6 },
            { tokenAddress: tokenOut, timestamp: oldDay, close: 3 },
            { tokenAddress: tokenIn, timestamp: recentDay, close: 12 },
            { tokenAddress: tokenOut, timestamp: recentDay, close: 3 },
        ]);

        const service = new TokenPriceService();
        expect(await service.getRelativeDataForRange(tokenIn, tokenOut, 'ALL', Chain.SEPOLIA)).toEqual([
            { id: `${tokenIn}-${tokenOut}-${oldDay}`, timestamp: oldDay, price: 2 },
            { id: `${tokenIn}-${tokenOut}-${recentDay}`, timestamp: recentDay, price: 4 },
        ]);

        expect(findMany).not.toHaveBeenCalled();
        expect(queryRaw).toHaveBeenCalledTimes(1);
        const sql = queryRaw.mock.calls[0][0] as TemplateStringsArray;
        expect(sql.join(' ')).toMatch(/FLOOR\("timestamp" \/ 86400\) \* 86400/);
        expect(sql.join(' ')).toContain('AVG("close")');
        expect(sql.join(' ')).toContain('GROUP BY');
        expect(queryRaw.mock.calls[0].slice(1)).toEqual([[tokenIn, tokenOut], Chain.SEPOLIA]);

        expect(await service.getRelativeDataForRange(tokenIn, tokenOut, 'SEVEN_DAY', Chain.SEPOLIA)).toEqual([
            { id: `${tokenIn}-${tokenOut}-${recentDay}`, timestamp: recentDay, price: 4 },
        ]);
        expect(findMany).toHaveBeenCalledWith(
            expect.objectContaining({
                where: expect.objectContaining({ timestamp: { gt: Date.parse('2026-11-27T12:00:00Z') / 1000 } }),
            }),
        );
    });
});
