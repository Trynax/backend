import { Resolvers } from '../generated-schema';
import { protocolService } from '../../../../modules/protocol/protocol.service';

const protocolResolvers: Resolvers = {
    Query: {
        protocolMetricsChain: async (parent, { chain }, context) => {
            const metrics = await protocolService.getMetrics(chain);
            if (Number(metrics.poolCount) === 0) {
                context.skipResponseCache = true;
            }
            return metrics;
        },
        protocolMetricsAggregated: async (parent, { chains }, context) => {
            const metrics = await protocolService.getAggregatedMetrics(chains);
            if (
                Number(metrics.poolCount) === 0 ||
                metrics.chains.some((chainMetrics) => Number(chainMetrics.poolCount) === 0)
            ) {
                context.skipResponseCache = true;
            }
            return metrics;
        },
    },
};

export default protocolResolvers;
