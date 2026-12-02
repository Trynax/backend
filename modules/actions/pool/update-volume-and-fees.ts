import { Chain, Prisma } from '@prisma/client';
import { prisma } from '../../../prisma/prisma-client';
import _ from 'lodash';
import moment from 'moment';
import { prismaBulkExecuteOperations } from '../../../prisma/prisma-util';
import { capturesYield } from '../../pool/lib/pool-utils';
import { SwapStatsRepository, eventsRepository } from '../../repositories/events';

type VolumeAndFeesDbClient = Pick<
    Prisma.TransactionClient,
    'prismaPool' | 'prismaPoolDynamicData' | 'prismaPoolAprItem' | '$queryRaw'
>;

const emptyStats = {
    volume: 0,
    fees: 0,
    surplus: 0,
};

const hasMetricChanged = (previous: number, next: number, threshold = 0.01) =>
    (previous === 0 && next > 0) || (previous > 0 && next === 0) || Math.abs(previous - next) > threshold;

/**
 * Updates 24h and 48h volume and fees for the pools provided based on swaps in the DB. Updates it for all pools if no poolIds provided.
 * Also updates yieldCapture for 24h and 48h based on the current total yield APR and the average totalLiquidity from now and 24 hours ago.
 *
 * @param poolIds
 * @param chain
 */
export async function updateVolumeAndFees(
    chain: Chain,
    poolIds?: string[],
    eventRepo: SwapStatsRepository = eventsRepository,
    db: VolumeAndFeesDbClient = prisma,
) {
    if (poolIds && poolIds.length === 0) {
        return;
    }

    const yesterday = moment().subtract(1, 'day').unix();
    const twoDaysAgo = moment().subtract(2, 'day').unix();

    const [dbPools, dynamicData, aprItems] = await Promise.all([
        db.prismaPool.findMany({
            where: { chain, ...(poolIds ? { id: { in: poolIds } } : {}) },
        }),
        db.prismaPoolDynamicData
            .findMany({ where: { chain, ...(poolIds ? { id: { in: poolIds } } : {}) } })
            .then((records) => _.keyBy(records, 'id') as Record<string, (typeof records)[0]>),
        db.prismaPoolAprItem
            .findMany({
                where: {
                    chain,
                    ...(poolIds ? { poolId: { in: poolIds } } : {}),
                    type: 'IB_YIELD',
                },
            })
            .then((records) => _.groupBy(records, 'poolId') as Record<string, typeof records>),
    ]);

    const pools = dbPools
        .map((pool) => ({
            ...pool,
            dynamicData: dynamicData[pool.id],
            aprItems: aprItems[pool.id],
        }))
        // Filter needed for test pools on Sepolia
        .filter((pool) => pool.dynamicData);

    // Fetch the stats
    const dbParam = db !== prisma ? { db } : {};
    const stats24h = await eventRepo.getSwapStats({ chain, poolIds, since: yesterday, ...dbParam });
    const stats48h = await eventRepo.getSwapStats({ chain, poolIds, since: twoDaysAgo, ...dbParam });

    // Prepare maps
    const stats24hMap = _.keyBy(stats24h, 'poolId');
    const stats48hMap = _.keyBy(stats48h, 'poolId');

    const operations: any[] = [];

    for (const pool of pools) {
        const protocolYieldFeePercentage = parseFloat(pool.dynamicData?.protocolYieldFee || '0');
        const protocolSwapFeePercentage = parseFloat(pool.dynamicData?.protocolSwapFee || '0');
        const poolStats24h = stats24hMap[pool.id] || emptyStats;
        const poolStats48h = stats48hMap[pool.id] || emptyStats;

        const volume24h = poolStats24h.volume;
        const fees24h = poolStats24h.fees;
        const surplus24h = poolStats24h.surplus || 0;

        const volume48h = poolStats48h.volume;
        const fees48h = poolStats48h.fees;
        const surplus48h = poolStats48h.surplus || 0;

        let protocolFees24h = poolStats24h.fees * protocolSwapFeePercentage;
        let protocolFees48h = poolStats48h.fees * protocolSwapFeePercentage;

        if (pool.dynamicData?.isInRecoveryMode) {
            protocolFees24h = 0;
            protocolFees48h = 0;
        }

        let yieldCapture24h = 0;
        let yieldCapture48h = 0;
        let protocolYieldCapture24h = 0;
        let protocolYieldCapture48h = 0;

        // Update the yield params
        if (pool.dynamicData && pool.dynamicData.totalLiquidity && capturesYield(pool)) {
            const totalLiquidity = pool.dynamicData.totalLiquidity;
            const totalLiquidity24hAgo = pool.dynamicData.totalLiquidity24hAgo;
            let userYieldApr = 0;

            if (pool.aprItems && pool.aprItems.length > 0) {
                pool.aprItems.forEach((aprItem) => {
                    if (aprItem.type === 'IB_YIELD') {
                        userYieldApr += aprItem.apr;
                    }
                });
            }

            const liquidityAverage24h = (totalLiquidity + totalLiquidity24hAgo) / 2;
            const yieldForUser48h = ((totalLiquidity24hAgo * userYieldApr) / 365) * 2;
            const yieldForUser24h = (liquidityAverage24h * userYieldApr) / 365;

            const protocolYieldFeePercentage = parseFloat(pool.dynamicData.protocolYieldFee || '0');
            const protocolSwapFeePercentage = parseFloat(pool.dynamicData.protocolSwapFee || '0');

            yieldCapture24h = yieldForUser24h / (1 - protocolYieldFeePercentage);

            yieldCapture48h = yieldForUser48h / (1 - protocolYieldFeePercentage);

            // if the pool is in recovery mode, the protocol does not take any fee and therefore the user takes all yield captured
            // since this is already reflected in the aprItems of the pool, we need to set that as the totalYieldCapture
            if (pool.dynamicData.isInRecoveryMode) {
                yieldCapture24h = yieldForUser24h;
                yieldCapture48h = yieldForUser48h;
            }

            protocolYieldCapture24h = yieldCapture24h - yieldForUser24h;
            protocolYieldCapture48h = yieldCapture48h - yieldForUser48h;

            if (protocolYieldCapture24h < 0) {
                protocolYieldCapture24h = 0;
                protocolYieldCapture48h = 0;
            }
        }

        if (
            pool.dynamicData &&
            (hasMetricChanged(pool.dynamicData.volume24h, volume24h) ||
                hasMetricChanged(pool.dynamicData.fees24h, fees24h) ||
                hasMetricChanged(pool.dynamicData.surplus24h, surplus24h) ||
                hasMetricChanged(pool.dynamicData.volume48h, volume48h) ||
                hasMetricChanged(pool.dynamicData.fees48h, fees48h) ||
                hasMetricChanged(pool.dynamicData.surplus48h, surplus48h) ||
                hasMetricChanged(pool.dynamicData.protocolFees24h, protocolFees24h) ||
                hasMetricChanged(pool.dynamicData.protocolFees48h, protocolFees48h) ||
                hasMetricChanged(pool.dynamicData.yieldCapture24h, yieldCapture24h) ||
                hasMetricChanged(pool.dynamicData.yieldCapture48h, yieldCapture48h) ||
                hasMetricChanged(pool.dynamicData.protocolYieldCapture24h, protocolYieldCapture24h) ||
                hasMetricChanged(pool.dynamicData.protocolYieldCapture48h, protocolYieldCapture48h))
        ) {
            operations.push(
                db.prismaPoolDynamicData.update({
                    where: { id_chain: { id: pool.id, chain: pool.chain } },
                    data: {
                        volume24h,
                        fees24h,
                        volume48h,
                        fees48h,
                        surplus24h,
                        surplus48h,
                        protocolFees24h,
                        protocolFees48h,
                        yieldCapture24h,
                        yieldCapture48h,
                        protocolYieldCapture24h,
                        protocolYieldCapture48h,
                    },
                }),
            );
        }
    }

    await prismaBulkExecuteOperations(operations);
}
