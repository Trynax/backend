import { afterEach, describe, expect, it, vi } from 'vitest';
import { Chain } from '@prisma/client';
import {
    AggregatorMetadataEntry,
    buildAggregatorLookup,
    getAggregatorLookup,
    hasSwapAttribution,
    resetAggregatorCacheForTests,
    resolveSwapAggregators,
} from './aggregators';

const SAMPLE_ENTRIES: AggregatorMetadataEntry[] = [
    {
        id: 'aggregator_1inch',
        name: '1inch',
        logo: '1inch.png',
        url: 'https://1inch.io',
        addresses: {
            '1': ['0x111116056aD60f0f4Fb52d60852F9acD2fAFCA11', '0x111111125421cA6dc452d289314280a0f8842A65'],
            '8453': ['0x111116056aD60f0f4Fb52d60852F9acD2fAFCA11', '0x111111125421cA6dc452d289314280a0f8842A65'],
        },
    },
    {
        id: 'aggregator_kyberswap',
        name: 'KyberSwap',
        logo: 'kyberswap.png',
        addresses: {
            '1': ['0x8F10B468b06c6FD214B65F87778827F7D113f996', '0x6131B5fae19EA4f9D964eAc0408E4408b66337b5'],
            '143': ['0x8F10B468b06c6FD214B65F87778827F7D113f996', '0x6131B5fae19EA4f9D964eAc0408E4408b66337b5'],
        },
    },
    {
        id: 'aggregator_cowswap',
        name: 'CoW Swap',
        logo: 'cowswap.png',
        url: 'https://swap.cow.fi',
        addresses: {
            '1': ['0x9008D19f58AAbD9eD0D60971565AA8510560ab41'],
        },
    },
    {
        id: 'aggregator_lifi',
        name: 'LI.FI',
        logo: 'lifi.png',
        url: 'https://li.fi',
        addresses: {
            '1': ['0x1231DEB6f5749EF6cE6943a275A1D3E7486F4EaE'],
        },
    },
];

describe('aggregators metadata resolver', () => {
    afterEach(() => {
        resetAggregatorCacheForTests();
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    it('matches chain-scoped addresses case-insensitively', () => {
        const lookup = buildAggregatorLookup(SAMPLE_ENTRIES);

        const match = resolveSwapAggregators(
            Chain.MAINNET,
            {
                tokenSenders: [
                    '0x0000000000000000000000000000000000000000',
                    '0x8F10B468B06C6FD214B65F87778827F7D113F996',
                ],
            },
            lookup,
        );
        expect(match).toEqual([
            {
                id: 'aggregator_kyberswap',
                name: 'KyberSwap',
                logoUrl: 'https://raw.githubusercontent.com/frontier-fi/metadata/main/aggregators/images/kyberswap.png',
                url: null,
            },
        ]);

        expect(
            resolveSwapAggregators(
                Chain.BASE,
                { tokenSenders: ['0x8f10b468b06c6fd214b65f87778827f7d113f996'] },
                lookup,
            ),
        ).toEqual([]);
        expect(
            resolveSwapAggregators(
                Chain.MONAD,
                { tokenSenders: ['0x8f10b468b06c6fd214b65f87778827f7d113f996'] },
                lookup,
            ).map((entry) => entry.id),
        ).toEqual(['aggregator_kyberswap']);
    });

    it('resolves ordered outer -> inner aggregators from callPath and deduplicates by id', () => {
        const lookup = buildAggregatorLookup(SAMPLE_ENTRIES);

        const resolved = resolveSwapAggregators(
            Chain.MAINNET,
            {
                callPath: [
                    '0x9008d19f58aabd9ed0d60971565aa8510560ab41', // CoW Swap
                    '0x1231deb6f5749ef6ce6943a275a1d3e7486f4eae', // LI.FI
                    '0x111111125421ca6dc452d289314280a0f8842a65', // 1inch Router
                    '0x111116056ad60f0f4fb52d60852f9acd2fafca11', // 1inch Executor (same id -> deduped)
                ],
                // Sibling branch tokenSenders must be ignored when callPath is present
                tokenSenders: ['0x8f10b468b06c6fd214b65f87778827f7d113f996'],
            },
            lookup,
        );

        expect(resolved.map((entry) => entry.id)).toEqual([
            'aggregator_cowswap',
            'aggregator_lifi',
            'aggregator_1inch',
        ]);
    });

    it('falls back safely when callPath is absent without merging ambiguous multi-branch tokenSenders', () => {
        const lookup = buildAggregatorLookup(SAMPLE_ENTRIES);

        // Unambiguous 2-hop fallback (txTo + single distinct sender match)
        const metaResolved = resolveSwapAggregators(
            Chain.MAINNET,
            {
                txTo: '0x1231deb6f5749ef6ce6943a275a1d3e7486f4eae',
                tokenSenders: ['0x111116056ad60f0f4fb52d60852f9acd2fafca11'],
            },
            lookup,
        );
        expect(metaResolved.map((entry) => entry.id)).toEqual(['aggregator_lifi', 'aggregator_1inch']);

        // Direct swap with router in txTo and executor in tokenSenders deduplicates cleanly
        const directResolved = resolveSwapAggregators(
            Chain.MAINNET,
            {
                txTo: '0x111111125421ca6dc452d289314280a0f8842a65',
                tokenSenders: ['0x111116056ad60f0f4fb52d60852f9acd2fafca11'],
            },
            lookup,
        );
        expect(directResolved.map((entry) => entry.id)).toEqual(['aggregator_1inch']);

        // Untraced CoW batch with two sibling aggregators in receipt-wide tokenSenders:
        // returns only CoW Swap rather than fabricating CoW -> KyberSwap -> 1inch
        const ambiguousBatch = resolveSwapAggregators(
            Chain.MAINNET,
            {
                txTo: '0x9008d19f58aabd9ed0d60971565aa8510560ab41',
                tokenSenders: [
                    '0x8f10b468b06c6fd214b65f87778827f7d113f996',
                    '0x111116056ad60f0f4fb52d60852f9acd2fafca11',
                ],
            },
            lookup,
        );
        expect(ambiguousBatch.map((entry) => entry.id)).toEqual(['aggregator_cowswap']);

        // Untraced multi-swap transaction (e.g. CoW + KyberSwap branch alongside CoW direct or
        // unregistered private solver branch): returns only txTo match even if only 1 sender matches
        const multiSwapCoWDirectAndKyber = resolveSwapAggregators(
            Chain.MAINNET,
            {
                txTo: '0x9008d19f58aabd9ed0d60971565aa8510560ab41',
                tokenSenders: [
                    '0x9008d19f58aabd9ed0d60971565aa8510560ab41',
                    '0x8f10b468b06c6fd214b65f87778827f7d113f996',
                ],
                txSwapCount: 2,
            },
            lookup,
        );
        expect(multiSwapCoWDirectAndKyber.map((entry) => entry.id)).toEqual(['aggregator_cowswap']);

        const multiSwapSingleSender = resolveSwapAggregators(
            Chain.MAINNET,
            {
                txTo: '0x9008d19f58aabd9ed0d60971565aa8510560ab41',
                tokenSenders: ['0x8f10b468b06c6fd214b65f87778827f7d113f996'],
                txSwapCount: 2,
            },
            lookup,
        );
        expect(multiSwapSingleSender.map((entry) => entry.id)).toEqual(['aggregator_cowswap']);

        // Legacy row without txSwapCount where CoW funds one leg and KyberSwap funds another
        const legacyCoWDirectAndKyber = resolveSwapAggregators(
            Chain.MAINNET,
            {
                txTo: '0x9008d19f58aabd9ed0d60971565aa8510560ab41',
                tokenSenders: [
                    '0x9008d19f58aabd9ed0d60971565aa8510560ab41',
                    '0x8f10b468b06c6fd214b65f87778827f7d113f996',
                ],
            },
            lookup,
        );
        expect(legacyCoWDirectAndKyber.map((entry) => entry.id)).toEqual(['aggregator_cowswap']);

        // Legacy row without txSwapCount where KyberSwap and an unregistered private solver both transfer
        const legacyKyberAndPrivateSolver = resolveSwapAggregators(
            Chain.MAINNET,
            {
                txTo: '0x9008d19f58aabd9ed0d60971565aa8510560ab41',
                tokenSenders: [
                    '0x8f10b468b06c6fd214b65f87778827f7d113f996',
                    '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
                ],
            },
            lookup,
        );
        expect(legacyKyberAndPrivateSolver.map((entry) => entry.id)).toEqual(['aggregator_cowswap']);

        // Untraced multi-swap transaction with unknown txTo returns empty rather than leaking sibling
        const multiSwapUnknownTxTo = resolveSwapAggregators(
            Chain.MAINNET,
            {
                txTo: '0x000000000000000000000000000000000000dead',
                tokenSenders: ['0x8f10b468b06c6fd214b65f87778827f7d113f996'],
                txSwapCount: 2,
            },
            lookup,
        );
        expect(multiSwapUnknownTxTo).toEqual([]);

        // Untraced batch with unknown txTo and multiple sibling aggregators omits ambiguous senders
        const ambiguousNoTxTo = resolveSwapAggregators(
            Chain.MAINNET,
            {
                txTo: '0x000000000000000000000000000000000000dead',
                tokenSenders: [
                    '0x8f10b468b06c6fd214b65f87778827f7d113f996',
                    '0x111116056ad60f0f4fb52d60852f9acd2fafca11',
                ],
            },
            lookup,
        );
        expect(ambiguousNoTxTo).toEqual([]);
    });

    it('checks whether swap attribution inputs are present', () => {
        expect(hasSwapAttribution({})).toBe(false);
        expect(hasSwapAttribution({ callPath: [], txTo: null, tokenSenders: [] })).toBe(false);
        expect(hasSwapAttribution({ txTo: '0x1234' })).toBe(true);
        expect(hasSwapAttribution({ tokenSenders: ['0x1234'] })).toBe(true);
        expect(hasSwapAttribution({ callPath: ['0x1234'] })).toBe(true);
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
        expect(r1.size).toBe(10);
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
        expect(warm.size).toBe(10);

        // Expire 5m TTL and fail refresh -> stale cache preserved
        vi.advanceTimersByTime(5 * 60 * 1000 + 1);
        const failRefresh = vi.fn().mockResolvedValue(new Response('oops', { status: 503 }));
        const stale = await getAggregatorLookup(failRefresh as unknown as typeof fetch);
        expect(stale.size).toBe(10);
    });
});
