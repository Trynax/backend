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

function makeSwapEvent(id: string, tokenSenders?: string[]): SwapEvent {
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
            ...(tokenSenders !== undefined ? { tokenSenders } : {}),
        },
    };
}

describe('poolResolvers GqlPoolSwapEventV3.aggregator', () => {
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

    it('skips aggregator metadata lookup when the GraphQL query omits aggregator', async () => {
        const matchedSwap = makeSwapEvent('0xswap1', ['0x8f10b468b06c6fd214b65f87778827f7d113f996']);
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

    it('returns null and skips metadata lookup when aggregator is requested on swaps without tokenSenders', async () => {
        const emptySendersSwap = makeSwapEvent('0xswap_empty', []);
        const missingSendersSwap = makeSwapEvent('0xswap_missing');
        vi.spyOn(eventsRepository, 'getEvents').mockResolvedValue([emptySendersSwap, missingSendersSwap]);
        const getLookupSpy = vi.spyOn(aggregatorsModule, 'getAggregatorLookup');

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
                    }
                }
            }
        `);

        expect(result.errors).toBeUndefined();
        expect(result.data?.poolEvents).toEqual([
            { id: '0xswap_empty', aggregator: null },
            { id: '0xswap_missing', aggregator: null },
        ]);
        expect(getLookupSpy).not.toHaveBeenCalled();
    });

    it('resolves aggregator metadata lazily and coalesces concurrent fetches across swap events', async () => {
        const matchedSwap = makeSwapEvent('0xswap1', ['0x8f10b468b06c6fd214b65f87778827f7d113f996']);
        const unmatchedSwap = makeSwapEvent('0xswap2', ['0x9999999999999999999999999999999999999999']);
        vi.spyOn(eventsRepository, 'getEvents').mockResolvedValue([matchedSwap, unmatchedSwap]);

        const fetchMock = vi.fn().mockResolvedValue(
            new Response(
                JSON.stringify([
                    {
                        id: 'aggregator_kyberswap',
                        name: 'KyberSwap',
                        logo: 'kyberswap.png',
                        url: 'https://kyberswap.com',
                        addresses: {
                            '8453': ['0x8f10b468b06c6fd214b65f87778827f7d113f996'],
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
                    }
                }
            }
        `);

        expect(result.errors).toBeUndefined();
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(result.data?.poolEvents).toEqual([
            {
                id: '0xswap1',
                aggregator: {
                    id: 'aggregator_kyberswap',
                    name: 'KyberSwap',
                    logoUrl:
                        'https://raw.githubusercontent.com/frontier-fi/metadata/main/aggregators/images/kyberswap.png',
                    url: 'https://kyberswap.com',
                },
            },
            {
                id: '0xswap2',
                aggregator: null,
            },
        ]);
    });
});
