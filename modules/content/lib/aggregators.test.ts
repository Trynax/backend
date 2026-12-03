import { afterEach, describe, expect, it, vi } from 'vitest';
import { Chain } from '@prisma/client';
import {
    AggregatorMetadataEntry,
    buildAggregatorLookup,
    getAggregatorLookup,
    resetAggregatorCacheForTests,
    resolveSwapAggregator,
} from './aggregators';

const SAMPLE_ENTRIES: AggregatorMetadataEntry[] = [
    {
        id: 'aggregator_1inch',
        name: '1inch',
        logo: '1inch.png',
        url: 'https://1inch.io',
        addresses: {
            '1': ['0x111116056aD60f0f4Fb52d60852F9acD2fAFCA11'],
            '8453': ['0x111116056aD60f0f4Fb52d60852F9acD2fAFCA11'],
        },
    },
    {
        id: 'aggregator_kyberswap',
        name: 'KyberSwap',
        logo: 'kyberswap.png',
        addresses: {
            '1': ['0x8F10B468b06c6FD214B65F87778827F7D113f996'],
            '143': ['0x8F10B468b06c6FD214B65F87778827F7D113f996'],
        },
    },
];

describe('aggregators metadata resolver', () => {
    afterEach(() => {
        resetAggregatorCacheForTests();
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    it('matches chain-scoped addresses case-insensitively and picks first match in order', () => {
        const lookup = buildAggregatorLookup(SAMPLE_ENTRIES);

        const match = resolveSwapAggregator(
            Chain.MAINNET,
            [
                '0x0000000000000000000000000000000000000000',
                '0x8F10B468B06C6FD214B65F87778827F7D113F996',
                '0x111116056ad60f0f4fb52d60852f9acd2fafca11',
            ],
            lookup,
        );
        expect(match).toEqual({
            id: 'aggregator_kyberswap',
            name: 'KyberSwap',
            logoUrl: 'https://raw.githubusercontent.com/frontier-fi/metadata/main/aggregators/images/kyberswap.png',
            url: null,
        });

        expect(resolveSwapAggregator(Chain.BASE, ['0x8f10b468b06c6fd214b65f87778827f7d113f996'], lookup)).toBeNull();
        expect(resolveSwapAggregator(Chain.MONAD, ['0x8f10b468b06c6fd214b65f87778827f7d113f996'], lookup)?.id).toBe(
            'aggregator_kyberswap',
        );
    });

    it('caches results for TTL and coalesces concurrent in-flight fetches', async () => {
        let resolveFetch!: (value: Response) => void;
        const fetchMock = vi.fn().mockImplementation(
            () =>
                new Promise<Response>((resolve) => {
                    resolveFetch = resolve;
                }),
        );

        const p1 = getAggregatorLookup(fetchMock as unknown as typeof fetch);
        const p2 = getAggregatorLookup(fetchMock as unknown as typeof fetch);
        expect(fetchMock).toHaveBeenCalledTimes(1);

        resolveFetch(new Response(JSON.stringify(SAMPLE_ENTRIES), { status: 200 }));
        const [r1, r2] = await Promise.all([p1, p2]);
        expect(r1.size).toBe(4);
        expect(r2).toBe(r1);

        const r3 = await getAggregatorLookup(fetchMock as unknown as typeof fetch);
        expect(r3).toBe(r1);
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('serves stale cache on refresh error and returns empty map on cold failure', async () => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-12-03T10:00:00Z'));

        const coldFetch = vi.fn().mockRejectedValue(new Error('network down'));
        const cold = await getAggregatorLookup(coldFetch as unknown as typeof fetch);
        expect(cold.size).toBe(0);

        // Within 30s failure cooldown, does not hammer GitHub
        await getAggregatorLookup(coldFetch as unknown as typeof fetch);
        expect(coldFetch).toHaveBeenCalledTimes(1);

        // Advance past cooldown and succeed
        vi.advanceTimersByTime(31_000);
        const warmFetch = vi.fn().mockResolvedValue(new Response(JSON.stringify(SAMPLE_ENTRIES), { status: 200 }));
        const warm = await getAggregatorLookup(warmFetch as unknown as typeof fetch);
        expect(warm.size).toBe(4);

        // Expire 5m TTL and fail refresh -> stale cache preserved
        vi.advanceTimersByTime(5 * 60 * 1000 + 1);
        const failRefresh = vi.fn().mockResolvedValue(new Response('oops', { status: 503 }));
        const stale = await getAggregatorLookup(failRefresh as unknown as typeof fetch);
        expect(stale.size).toBe(4);
    });
});
