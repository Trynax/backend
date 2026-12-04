import { afterEach, describe, expect, it, vi } from 'vitest';
import { Chain } from '@prisma/client';
import {
    AggregatorMetadataEntry,
    buildAggregatorLookup,
    getAggregatorLookup,
    hasSwapAttribution,
    isDirectSingleAggregatorTx,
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

    it('matches chain-scoped addresses case-insensitively on known single-swap transactions', () => {
        const lookup = buildAggregatorLookup(SAMPLE_ENTRIES);

        const match = resolveSwapAggregators(
            Chain.MAINNET,
            {
                txSwapCount: 1,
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
                { txSwapCount: 1, tokenSenders: ['0x8f10b468b06c6fd214b65f87778827f7d113f996'] },
                lookup,
            ),
        ).toEqual([]);
        expect(
            resolveSwapAggregators(
                Chain.MONAD,
                { txSwapCount: 1, tokenSenders: ['0x8f10b468b06c6fd214b65f87778827f7d113f996'] },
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

    it('uses tokenSenders fallback only when txSwapCount === 1 and returns only txTo when multi-swap or unknown', () => {
        const lookup = buildAggregatorLookup(SAMPLE_ENTRIES);

        // Single-swap untraced 2-hop fallback (txTo + single distinct aggregator match)
        const metaResolved = resolveSwapAggregators(
            Chain.MAINNET,
            {
                txSwapCount: 1,
                txTo: '0x1231deb6f5749ef6ce6943a275a1d3e7486f4eae',
                tokenSenders: ['0x111116056ad60f0f4fb52d60852f9acd2fafca11'],
            },
            lookup,
        );
        expect(metaResolved.map((entry) => entry.id)).toEqual(['aggregator_lifi', 'aggregator_1inch']);

        // Single-swap untraced CoW swap with KyberSwap + unregistered address in tokenSenders
        const singleSwapExtraUnregistered = resolveSwapAggregators(
            Chain.MAINNET,
            {
                txSwapCount: 1,
                txTo: '0x9008d19f58aabd9ed0d60971565aa8510560ab41',
                tokenSenders: [
                    '0x8f10b468b06c6fd214b65f87778827f7d113f996',
                    '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
                ],
            },
            lookup,
        );
        expect(singleSwapExtraUnregistered.map((entry) => entry.id)).toEqual([
            'aggregator_cowswap',
            'aggregator_kyberswap',
        ]);

        // Direct single-swap with router in txTo and executor in tokenSenders deduplicates cleanly
        const directResolved = resolveSwapAggregators(
            Chain.MAINNET,
            {
                txSwapCount: 1,
                txTo: '0x111111125421ca6dc452d289314280a0f8842a65',
                tokenSenders: ['0x111116056ad60f0f4fb52d60852f9acd2fafca11'],
            },
            lookup,
        );
        expect(directResolved.map((entry) => entry.id)).toEqual(['aggregator_1inch']);

        // Even on a single swap, 2+ distinct recognized sender aggregators stay ambiguous -> txTo only
        const ambiguousSingleSwap = resolveSwapAggregators(
            Chain.MAINNET,
            {
                txSwapCount: 1,
                txTo: '0x9008d19f58aabd9ed0d60971565aa8510560ab41',
                tokenSenders: [
                    '0x8f10b468b06c6fd214b65f87778827f7d113f996',
                    '0x111116056ad60f0f4fb52d60852f9acd2fafca11',
                ],
            },
            lookup,
        );
        expect(ambiguousSingleSwap.map((entry) => entry.id)).toEqual(['aggregator_cowswap']);

        // Multi-swap untraced transaction returns only txTo match
        const multiSwapCoW = resolveSwapAggregators(
            Chain.MAINNET,
            {
                txSwapCount: 2,
                txTo: '0x9008d19f58aabd9ed0d60971565aa8510560ab41',
                tokenSenders: ['0x8f10b468b06c6fd214b65f87778827f7d113f996'],
            },
            lookup,
        );
        expect(multiSwapCoW.map((entry) => entry.id)).toEqual(['aggregator_cowswap']);

        // Unknown txSwapCount (legacy un-backfilled row) returns only txTo match so older
        // multi-swap rows cannot leak receipt-wide inner routers across branches
        const unknownCountWithTxTo = resolveSwapAggregators(
            Chain.MAINNET,
            {
                txTo: '0x9008d19f58aabd9ed0d60971565aa8510560ab41',
                tokenSenders: ['0x8f10b468b06c6fd214b65f87778827f7d113f996'],
            },
            lookup,
        );
        expect(unknownCountWithTxTo.map((entry) => entry.id)).toEqual(['aggregator_cowswap']);

        const unknownCountWithoutTxTo = resolveSwapAggregators(
            Chain.MAINNET,
            {
                tokenSenders: ['0x8f10b468b06c6fd214b65f87778827f7d113f996'],
            },
            lookup,
        );
        expect(unknownCountWithoutTxTo).toEqual([]);
    });

    it('checks whether swap attribution inputs are present', () => {
        expect(hasSwapAttribution({})).toBe(false);
        expect(hasSwapAttribution({ callPath: [], txTo: null, tokenSenders: [] })).toBe(false);
        expect(hasSwapAttribution({ tokenSenders: ['0x1234'] })).toBe(false);
        expect(hasSwapAttribution({ tokenSenders: ['0x1234'], txSwapCount: 2 })).toBe(false);
        expect(hasSwapAttribution({ tokenSenders: ['0x1234'], txSwapCount: 1 })).toBe(true);
        expect(hasSwapAttribution({ txTo: '0x1234' })).toBe(true);
        expect(hasSwapAttribution({ callPath: ['0x1234'] })).toBe(true);
    });

    it('identifies direct single-aggregator txs only when txTo and every tokenSender map to the same aggregator id', () => {
        const lookup = buildAggregatorLookup(SAMPLE_ENTRIES);

        // 1inch Router + 1inch Executor -> same aggregator id
        expect(
            isDirectSingleAggregatorTx(
                Chain.MAINNET,
                '0x111111125421cA6dc452d289314280a0f8842A65',
                ['0x111116056aD60f0f4Fb52d60852F9acD2fAFCA11'],
                lookup,
            ),
        ).toBe(true);

        // 1inch Router + unknown sender -> false (could be unlisted inner executor)
        expect(
            isDirectSingleAggregatorTx(
                Chain.MAINNET,
                '0x111111125421cA6dc452d289314280a0f8842A65',
                ['0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'],
                lookup,
            ),
        ).toBe(false);

        // 1inch Router + mix of 1inch Executor and unknown sender -> false
        expect(
            isDirectSingleAggregatorTx(
                Chain.MAINNET,
                '0x111111125421cA6dc452d289314280a0f8842A65',
                ['0x111116056aD60f0f4Fb52d60852F9acD2fAFCA11', '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'],
                lookup,
            ),
        ).toBe(false);

        // LI.FI + 1inch Executor -> different aggregator ids -> false
        expect(
            isDirectSingleAggregatorTx(
                Chain.MAINNET,
                '0x1231DEB6f5749EF6cE6943a275A1D3E7486F4EaE',
                ['0x111116056aD60f0f4Fb52d60852F9acD2fAFCA11'],
                lookup,
            ),
        ).toBe(false);

        // Empty tokenSenders or empty lookup -> false
        expect(
            isDirectSingleAggregatorTx(Chain.MAINNET, '0x111111125421cA6dc452d289314280a0f8842A65', [], lookup),
        ).toBe(false);
        expect(
            isDirectSingleAggregatorTx(
                Chain.MAINNET,
                '0x111111125421cA6dc452d289314280a0f8842A65',
                ['0x111116056aD60f0f4Fb52d60852F9acD2fAFCA11'],
                new Map(),
            ),
        ).toBe(false);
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
