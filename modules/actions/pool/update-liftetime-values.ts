import { Chain, Prisma } from '@prisma/client';
import { prisma } from '../../../prisma/prisma-client';

type LifetimeValuesDbClient = Pick<Prisma.TransactionClient, 'prismaPoolSnapshot' | 'prismaPoolDynamicData'>;

export const updateLifetimeValues = async (chain: Chain, poolIds?: string[], db: LifetimeValuesDbClient = prisma) => {
    const normalizedPoolIds =
        poolIds !== undefined ? [...new Set(poolIds.filter(Boolean).map((id) => id.toLowerCase()))] : undefined;
    if (normalizedPoolIds && normalizedPoolIds.length === 0) {
        return [];
    }

    const [lifetime, existingDynamicData] = await Promise.all([
        getSwapLifetimeValues(chain, normalizedPoolIds, db),
        db.prismaPoolDynamicData.findMany({
            where: { chain, ...(normalizedPoolIds ? { poolId: { in: normalizedPoolIds } } : {}) },
            select: {
                poolId: true,
                lifetimeSwapFees: true,
                lifetimeVolume: true,
                swapsCount: true,
            },
        }),
    ]);

    const existingByPoolId = new Map((existingDynamicData ?? []).map((row) => [row.poolId, row]));
    const allPoolIds = Array.from(new Set([...existingByPoolId.keys(), ...Object.keys(lifetime)]));

    const updates = allPoolIds.flatMap((poolId) => {
        const lifetimeSwapFees = lifetime[poolId]?.lifetimeSwapFees || 0;
        const lifetimeVolume = lifetime[poolId]?.lifetimeVolume || 0;
        const swapsCount = lifetime[poolId]?.swapsCount || 0;

        const existing = existingByPoolId.get(poolId);
        if (
            existing &&
            existing.lifetimeSwapFees === lifetimeSwapFees &&
            existing.lifetimeVolume === lifetimeVolume &&
            existing.swapsCount === swapsCount
        ) {
            return [];
        }

        return [
            db.prismaPoolDynamicData.update({
                where: {
                    poolId_chain: {
                        poolId,
                        chain,
                    },
                },
                data: {
                    lifetimeSwapFees,
                    lifetimeVolume,
                    swapsCount,
                },
            }),
        ];
    });

    if (updates.length === 0) {
        return [];
    }

    if (db === prisma) {
        return prisma.$transaction(updates);
    }
    return Promise.all(updates);
};

const getSwapLifetimeValues = async (chain: Chain, poolIds?: string[], db: LifetimeValuesDbClient = prisma) => {
    // Get latest snapshots for each pool
    const swapLifetimeValues = await db.prismaPoolSnapshot.groupBy({
        by: ['poolId', 'chain'],
        _sum: {
            fees24h: true,
            volume24h: true,
            swapsCount: true,
        },
        where: {
            chain,
            ...(poolIds ? { poolId: { in: poolIds } } : {}),
        },
    });

    return swapLifetimeValues.reduce(
        (acc, { poolId, _sum }) => {
            if (!acc[poolId]) {
                acc[poolId] = { lifetimeSwapFees: 0, lifetimeVolume: 0, swapsCount: 0 };
            }
            acc[poolId].lifetimeSwapFees += _sum.fees24h || 0;
            acc[poolId].lifetimeVolume += _sum.volume24h || 0;
            acc[poolId].swapsCount += _sum.swapsCount || 0;
            return acc;
        },
        {} as Record<string, { lifetimeSwapFees: number; lifetimeVolume: number; swapsCount: number }>,
    );
};
