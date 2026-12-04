import { ApolloServer } from '@apollo/server';
import { Chain } from '@prisma/client';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { resetAggregatorCacheForTests } from '../../../../modules/content/lib/aggregators';
import * as aggregatorsModule from '../../../../modules/content/lib/aggregators';
import { eventsRepository } from '../../../../modules/repositories/events';
import { SwapEvent } from '../../../../prisma/prisma-types';
import { schema } from '../generated-schema-ast';
import { ResolverContext } from '../resolver-context';
import { resolvers } from '../resolvers';

function makeSwapEvent(
    id: string,
    attribution: { tokenSenders?: string[]; txTo?: string | null; txSwapCount?: number; callPath?: string[] } = {},
): SwapEvent {
    return {
        id,
        tx: `0xtx_${id}`,
        type: 'SWAP',
        chain: Chain.BASE,
        poolId: '0xpool1',
        userAddress: '0xuser1',
        blockNumber: 100,
        blockTimestamp: 1700000000,
        logIndex: 1,
        protocolVersion: 3,
        valueUSD: 42,
        payload: {
            fee: { address: '0xtokena', amount: '0.1', valueUSD: '0.1' },
            tokenIn: { address: '0xtokena', amount: '10' },
            tokenOut: { address: '0xtokenb', amount: '10' },
            ...(attribution.tokenSenders !== undefined ? { tokenSenders: attribution.tokenSenders } : {}),
            ...(attribution.txTo !== undefined ? { txTo: attribution.txTo } : {}),
            ...(attribution.txSwapCount !== undefined ? { txSwapCount: attribution.txSwapCount } : {}),
            ...(attribution.callPath !== undefined ? { callPath: attribution.callPath } : {}),
        },
    };
}

describe('poolResolvers GqlPoolSwapEventV3 aggregator attribution', () => {
    let server: ApolloServer<ResolverContext>;
    const originalFetch = globalThis.fetch;

    beforeAll(async () => {
        server = new ApolloServer<ResolverContext>({
            typeDefs: schema,
            resolvers,
        });
        await server.start();
    });

    afterEach(() => {
        globalThis.fetch = originalFetch;
        resetAggregatorCacheForTests();
        vi.restoreAllMocks();
    });

    afterAll(async () => {
        await server.stop();
    });

    async function execute(query: string) {
        const response = await server.executeOperation({ query }, { contextValue: {} as ResolverContext });
        if (response.body.kind !== 'single') throw new Error('Expected a single result');
        return response.body.singleResult;
    }

    it('skips aggregator metadata lookup when the GraphQL query omits aggregator and aggregators', async () => {
        const matchedSwap = makeSwapEvent('0xswap1', {
            tokenSenders: ['0x8f10b468b06c6fd214b65f87778827f7d113f996'],
        });
        vi.spyOn(eventsRepository, 'getEvents').mockResolvedValue([matchedSwap]);
        const getLookupSpy = vi.spyOn(aggregatorsModule, 'getAggregatorLookup');

        const result = await execute(`
            query {
                poolEvents(where: { chainIn: [BASE] }) {
                    ... on GqlPoolSwapEventV3 {
                        id
                        tx
                    }
                }
            }
        `);

        expect(result.errors).toBeUndefined();
        expect(result.data?.poolEvents).toEqual([
            {
                id: '0xswap1',
                tx: '0xtx_0xswap1',
            },
        ]);
        expect(getLookupSpy).not.toHaveBeenCalled();
    });

    it('returns empty aggregators and null aggregator without fetching metadata when swaps lack attribution or use a direct Frontier router', async () => {
        const emptySwap = makeSwapEvent('0xswap_empty', { tokenSenders: [], txTo: null, callPath: [] });
        const missingSwap = makeSwapEvent('0xswap_missing');
        const directFrontierSwap = makeSwapEvent('0xswap_direct', {
            txTo: '0xB3C45499aa0ad2fF5d586E7d473C75d5781c557B',
            tokenSenders: ['0x8f10b468b06c6fd214b65f87778827f7d113f996'],
            txSwapCount: 1,
        });
        vi.spyOn(eventsRepository, 'getEvents').mockResolvedValue([emptySwap, missingSwap, directFrontierSwap]);
        const getLookupSpy = vi.spyOn(aggregatorsModule, 'getAggregatorLookup');

        const result = await execute(`
            query {
                poolEvents(where: { chainIn: [BASE] }) {
                    ... on GqlPoolSwapEventV3 {
                        id
                        aggregator {
                            id
                        }
                        aggregators {
                            id
                        }
                    }
                }
            }
        `);

        expect(result.errors).toBeUndefined();
        expect(result.data?.poolEvents).toEqual([
            { id: '0xswap_empty', aggregator: null, aggregators: [] },
            { id: '0xswap_missing', aggregator: null, aggregators: [] },
            { id: '0xswap_direct', aggregator: null, aggregators: [] },
        ]);
        expect(getLookupSpy).not.toHaveBeenCalled();
    });

    it('resolves ordered multi-aggregator chains from callPath and [txTo, ...tokenSenders] fallback', async () => {
        const callPathSwap = makeSwapEvent('0xswap_meta', {
            callPath: [
                '0x1231deb6f5749ef6ce6943a275a1d3e7486f4eae',
                '0x111111125421ca6dc452d289314280a0f8842a65',
                '0x111116056ad60f0f4fb52d60852f9acd2fafca11',
            ],
            tokenSenders: ['0x8f10b468b06c6fd214b65f87778827f7d113f996'],
        });
        const fallbackSwap = makeSwapEvent('0xswap_fallback', {
            txTo: '0x9008d19f58aabd9ed0d60971565aa8510560ab41',
            tokenSenders: ['0x8f10b468b06c6fd214b65f87778827f7d113f996'],
            txSwapCount: 1,
        });
        const unmatchedSwap = makeSwapEvent('0xswap_unmatched', {
            tokenSenders: ['0x9999999999999999999999999999999999999999'],
            txSwapCount: 1,
        });
        vi.spyOn(eventsRepository, 'getEvents').mockResolvedValue([callPathSwap, fallbackSwap, unmatchedSwap]);

        const fetchMock = vi.fn().mockResolvedValue(
            new Response(
                JSON.stringify([
                    {
                        id: 'aggregator_1inch',
                        name: '1inch',
                        logo: '1inch.png',
                        url: 'https://1inch.io',
                        addresses: {
                            '8453': [
                                '0x111116056aD60f0f4Fb52d60852F9acD2fAFCA11',
                                '0x111111125421cA6dc452d289314280a0f8842A65',
                            ],
                        },
                    },
                    {
                        id: 'aggregator_kyberswap',
                        name: 'KyberSwap',
                        logo: 'kyberswap.png',
                        url: 'https://kyberswap.com',
                        addresses: {
                            '8453': ['0x8f10b468b06c6fd214b65f87778827f7d113f996'],
                        },
                    },
                    {
                        id: 'aggregator_lifi',
                        name: 'LI.FI',
                        logo: 'lifi.png',
                        url: 'https://li.fi',
                        addresses: {
                            '8453': ['0x1231DEB6f5749EF6cE6943a275A1D3E7486F4EaE'],
                        },
                    },
                    {
                        id: 'aggregator_cowswap',
                        name: 'CoW Swap',
                        logo: 'cowswap.png',
                        url: 'https://swap.cow.fi',
                        addresses: {
                            '8453': ['0x9008D19f58AAbD9eD0D60971565AA8510560ab41'],
                        },
                    },
                ]),
                { status: 200, headers: { 'content-type': 'application/json' } },
            ),
        );
        globalThis.fetch = fetchMock as unknown as typeof fetch;

        const result = await execute(`
            query {
                poolEvents(where: { chainIn: [BASE] }) {
                    ... on GqlPoolSwapEventV3 {
                        id
                        aggregator {
                            id
                            name
                            logoUrl
                            url
                        }
                        aggregators {
                            id
                            name
                            logoUrl
                            url
                        }
                    }
                }
            }
        `);

        expect(result.errors).toBeUndefined();
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(result.data?.poolEvents).toEqual([
            {
                id: '0xswap_meta',
                aggregator: {
                    id: 'aggregator_lifi',
                    name: 'LI.FI',
                    logoUrl: 'https://raw.githubusercontent.com/frontier-fi/metadata/main/aggregators/images/lifi.png',
                    url: 'https://li.fi',
                },
                aggregators: [
                    {
                        id: 'aggregator_lifi',
                        name: 'LI.FI',
                        logoUrl:
                            'https://raw.githubusercontent.com/frontier-fi/metadata/main/aggregators/images/lifi.png',
                        url: 'https://li.fi',
                    },
                    {
                        id: 'aggregator_1inch',
                        name: '1inch',
                        logoUrl:
                            'https://raw.githubusercontent.com/frontier-fi/metadata/main/aggregators/images/1inch.png',
                        url: 'https://1inch.io',
                    },
                ],
            },
            {
                id: '0xswap_fallback',
                aggregator: {
                    id: 'aggregator_cowswap',
                    name: 'CoW Swap',
                    logoUrl:
                        'https://raw.githubusercontent.com/frontier-fi/metadata/main/aggregators/images/cowswap.png',
                    url: 'https://swap.cow.fi',
                },
                aggregators: [
                    {
                        id: 'aggregator_cowswap',
                        name: 'CoW Swap',
                        logoUrl:
                            'https://raw.githubusercontent.com/frontier-fi/metadata/main/aggregators/images/cowswap.png',
                        url: 'https://swap.cow.fi',
                    },
                    {
                        id: 'aggregator_kyberswap',
                        name: 'KyberSwap',
                        logoUrl:
                            'https://raw.githubusercontent.com/frontier-fi/metadata/main/aggregators/images/kyberswap.png',
                        url: 'https://kyberswap.com',
                    },
                ],
            },
            {
                id: '0xswap_unmatched',
                aggregator: null,
                aggregators: [],
            },
        ]);
    });
});
