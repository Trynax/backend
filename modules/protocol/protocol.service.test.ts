import { Chain } from '@prisma/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { prisma } from '../../prisma/prisma-client';
import { ProtocolService } from './protocol.service';

describe('ProtocolService', () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('does not cache empty metrics and caches non-empty metrics', async () => {
        const service = new ProtocolService();
        const findPools = vi
            .spyOn(prisma.prismaPool, 'findMany')
            .mockResolvedValueOnce([] as any)
            .mockResolvedValueOnce([{ id: '0xpool' }] as any);
        vi.spyOn(prisma.prismaPoolDynamicData, 'findMany')
            .mockResolvedValueOnce([] as any)
            .mockResolvedValueOnce([
                {
                    id: '0xpool',
                    totalLiquidity: 100,
                    lifetimeSwapFees: 1,
                    lifetimeVolume: 10,
                    volume24h: 2,
                    fees24h: 0.2,
                    yieldCapture24h: 0.1,
                    surplus24h: 0.05,
                    protocolFees24h: 0.02,
                    protocolYieldCapture24h: 0.01,
                },
            ] as any);
        vi.spyOn(prisma.prismaPoolDynamicData, 'aggregate').mockResolvedValue({
            _sum: { holdersCount: 3 },
        } as any);

        const empty = await service.getMetrics(Chain.SEPOLIA);
        expect(empty.poolCount).toBe('0');

        // Because empty metrics are not cached, the second read queries Postgres again and caches the result.
        const populated = await service.getMetrics(Chain.SEPOLIA);
        expect(populated.poolCount).toBe('1');
        expect(populated.totalLiquidity).toBe('100');
        expect(findPools).toHaveBeenCalledTimes(2);

        // Subsequent reads hit the in-memory cache.
        const cached = await service.getMetrics(Chain.SEPOLIA);
        expect(cached.poolCount).toBe('1');
        expect(findPools).toHaveBeenCalledTimes(2);
    });
});
