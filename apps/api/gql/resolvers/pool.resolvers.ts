import { Chain } from '@prisma/client';
import { poolService } from '../../../../modules/pool/pool.service';
import { PoolAggregatorLoader } from '../../../../modules/pool/lib/pool-aggregator-loader';
import {
    getAggregatorLookup,
    hasSwapAttribution,
    resolveSwapAggregators,
} from '../../../../modules/content/lib/aggregators';
import { GqlPoolSwapEventV3WithAttribution } from '../../../../modules/controllers/event-query-controller';
import { GqlChain, Resolvers } from '../generated-schema';
import { EventsQueryController } from '../../../../modules/controllers';
import graphqlFields from 'graphql-fields';

const balancerResolvers: Resolvers = {
    Query: {
        poolGetPool: async (_parent, { id, chain, userAddress }, context, info) => {
            const fields = graphqlFields(info);
            return poolService.getGqlPool(fields, id, chain, userAddress ? userAddress : undefined);
        },
        poolGetPools: async (_parent, args, context) => {
            return poolService.getGqlPools(args);
        },
        aggregatorPools: async (_parent, args, context) => {
            const loader = new PoolAggregatorLoader();
            const pools = loader.aggregatorPools(args);
            return pools;
        },
        poolGetAggregatorPools: async (_parent, args, context) => {
            const loader = new PoolAggregatorLoader();
            const pools = loader.aggregatorPools(args);
            return pools;
        },
        poolGetPoolsCount: async (_parent, args, context) => {
            return poolService.getPoolsCount(args);
        },
        poolEvents: async (_parent: any, { first, skip, where }) => {
            return EventsQueryController().getEvents({
                first,
                skip,
                where,
            });
        },
        poolGetFeaturedPools: async (_parent, { chains }, context) => {
            return poolService.getFeaturedPools(chains);
        },
        poolGetSnapshots: async (_parent, { id, chain, range }, context) => {
            const snapshots = await poolService.getSnapshotsForPool(id, chain, range);

            return snapshots.map((snapshot) => ({
                ...snapshot,
                chain: snapshot.chain as GqlChain,
                totalLiquidity: `${snapshot.totalLiquidity}`,
                sharePrice: `${snapshot.sharePrice}`,
                volume24h: `${snapshot.volume24h}`,
                fees24h: `${snapshot.fees24h}`,
                surplus24h: `${snapshot.surplus24h}`,
                swapsCount: `${snapshot.swapsCount}`,
                // fill deprecated fields with empty arrays/strings
                totalSwapVolume: `0`,
                totalSwapFee: `0`,
                totalSurplus: `0`,
                holdersCount: `0`,
            }));
        },
    },
    GqlPoolSwapEventV3: {
        aggregator: async (parent) => {
            const attribution = parent as GqlPoolSwapEventV3WithAttribution;
            const chain = parent.chain as Chain;
            if (!hasSwapAttribution(chain, attribution)) {
                return null;
            }
            const lookup = await getAggregatorLookup();
            return resolveSwapAggregators(chain, attribution, lookup)[0] ?? null;
        },
        aggregators: async (parent) => {
            const attribution = parent as GqlPoolSwapEventV3WithAttribution;
            const chain = parent.chain as Chain;
            if (!hasSwapAttribution(chain, attribution)) {
                return [];
            }
            const lookup = await getAggregatorLookup();
            return resolveSwapAggregators(chain, attribution, lookup);
        },
    },
};

export default balancerResolvers;
