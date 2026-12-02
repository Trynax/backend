import config from '../../config';
import { addPools as addPoolsV3 } from '../actions/pool/v3/add-pools';
import { getViemClient } from '../sources/viem-client';
import {
    getPoolsSubgraphClient,
    getV3JoinedSubgraphClient,
    getVaultSubgraphClient,
    V3JoinedSubgraphPool,
} from '../sources/subgraphs';
import { prisma } from '../../prisma/prisma-client';
import { updateLiquidity24hAgo, updateLiquidityValuesForPools } from '../actions/pool/update-liquidity';
import { backfillEventPrices } from '../actions/pool/backfill-event-prices';
import { Chain, PrismaLastBlockSyncedCategory } from '@prisma/client';
import { syncPools as syncPoolsV3 } from '../actions/pool/v3/sync-pools';
import { syncTokenPairs } from '../actions/pool/v3/sync-tokenpairs';
import { syncHookData } from '../actions/pool/v3/sync-hook-data';
import { getLastSyncedBlock, upsertLastSyncedBlock } from '../actions/last-synced-block';
import { getChangedPoolsV3 } from '../sources/logs';
import { syncBptBalancesFromSubgraph } from '../user/lib/bpt-balances/helpers/sync-bpt-balances-from-subgraph';
import { syncBptBalancesFromRpc } from '../user/lib/bpt-balances/helpers/sync-bpt-balances-from-rpc';
import { syncErc4626Tokens } from '../actions/token/sync-erc4626-tokens';
import { syncErc4626OnchainData } from '../actions/token/sync-erc4626-onchain-data';
import { syncBlockedBuffers } from '../content/lib/sync-erc4626-blocked-buffers';
import { syncErc4626Reviews } from '../content/lib/sync-erc4626-reviews';
import { syncRateProviderReviews } from '../content/lib/sync-rate-provider-reviews';
import { syncTags } from '../content/lib/sync-tags';
import { syncTokenContentData } from '../content/lib/sync-token-data';
import { coingeckoDataService } from '../token/lib/coingecko-data.service';
import { PricingService } from '../pricing/pricing-service';
import { AprService } from '../aprs';
import { PoolWithMappedJsonFields } from '../../prisma/prisma-types';
import { updateLifetimeValues } from '../actions/pool/update-liftetime-values';
import { logger } from '../common/logger';

const poolSyncSources = new Map<Chain, 'subgraph' | 'rpc'>();
export const SUBGRAPH_SYNC_LOG_INTERVAL_MS = 120_000;
const subgraphSyncLastLoggedAt = new Map<Chain, number>();
export const PENDING_RESYNC_REMINDER_MS = 3 * 60_000;

interface PendingResyncLogState {
    key: string;
    lastLoggedAt: number;
}

const pendingResyncByChain = new Map<Chain, PendingResyncLogState>();
const MAX_LOGGED_POOL_IDS = 5;
// Matches the 5-block overlap used by syncBptBalancesFromRpc when falling back from a lagging subgraph.
const INIT_BPT_RPC_CATCHUP_LAG_THRESHOLD = 5;

/**
 * Emits a throttled per-chain snapshot of RPC head vs. Ormi vault/pools subgraph block heights and
 * lag (once every 2 minutes per chain) to feed Better Stack block-lag/height metrics and status charts.
 */
export function logSubgraphSyncStatus(
    chain: Chain,
    details: { rpcBlock: number; vaultBlock: number; poolsBlock: number },
    nowMs: number = Date.now(),
): void {
    const lastLoggedAt = subgraphSyncLastLoggedAt.get(chain);
    if (lastLoggedAt !== undefined && nowMs - lastLoggedAt < SUBGRAPH_SYNC_LOG_INTERVAL_MS) {
        return;
    }
    subgraphSyncLastLoggedAt.set(chain, nowMs);
    const vaultLag = Math.max(0, details.rpcBlock - details.vaultBlock);
    const poolsLag = Math.max(0, details.rpcBlock - details.poolsBlock);
    logger.info('Subgraph sync status', {
        event: 'subgraph-sync-status',
        chain,
        rpcBlock: details.rpcBlock,
        vaultBlock: details.vaultBlock,
        poolsBlock: details.poolsBlock,
        vaultLag,
        poolsLag,
        lag: Math.max(vaultLag, poolsLag),
    });
}

/**
 * syncPoolsV3 reads changed pools from the subgraphs, or from RPC logs while they lag. Logs at
 * debug level only when the source changes for a chain, so transitions can be inspected without
 * production noise when lag hovers near acceptableSGLag.
 */
export function logPoolSyncSourceChange(
    chain: Chain,
    source: 'subgraph' | 'rpc',
    details: { lag: number; acceptableSGLag: number },
) {
    if (poolSyncSources.get(chain) === source) {
        return;
    }
    poolSyncSources.set(chain, source);
    logger.debug('Pool sync source changed', { event: 'pool-sync-source', chain, source, ...details });
}

/**
 * Pending pool resyncs retry on every run by design (every 30s).
 * Logs when the failing set changes, every 3m while non-empty (feeding Better Stack's
 * stuck-pool metric/alert), and once on recovery back to empty; silent while healthy.
 */
export function logPoolPendingResyncChange(chain: Chain, failedPoolIds: readonly string[], nowMs: number = Date.now()) {
    const sortedIds = [...new Set(failedPoolIds.map((id) => id.toLowerCase()))].sort();
    const key = sortedIds.join(',');
    const previous = pendingResyncByChain.get(chain);
    const previousKey = previous?.key ?? '';

    if (sortedIds.length === 0) {
        if (previousKey === '') {
            return;
        }
        pendingResyncByChain.set(chain, { key: '', lastLoggedAt: nowMs });
        logger.info('Recovered all pools pending resync', { event: 'pool-sync-retry', chain, failedPools: 0 });
        return;
    }

    if (previousKey === key && previous !== undefined && nowMs - previous.lastLoggedAt < PENDING_RESYNC_REMINDER_MS) {
        return;
    }

    pendingResyncByChain.set(chain, { key, lastLoggedAt: nowMs });
    const failedPools = sortedIds.length;
    const poolIds = sortedIds.slice(0, MAX_LOGGED_POOL_IDS);
    const omittedPools = failedPools - poolIds.length;
    logger.warn('Pools pending resync on next run', {
        event: 'pool-sync-retry',
        chain,
        failedPools,
        poolIds,
        ...(omittedPools > 0 ? { omittedPools } : {}),
    });
}

export function PoolController(tracer?: any) {
    return {
        async updateLiquidityValuesForInactivePools(chain: Chain) {
            const poolTokens = await prisma.prismaPoolToken.findMany({
                where: {
                    chain,
                    updatedAt: {
                        // Do the update only when the pool wasn't synced in the last 10 minutes
                        lt: new Date(Date.now() - 60 * 10 * 1000),
                    },
                },
            });

            const ids = [...new Set(poolTokens.map((pt) => pt.poolId))];

            await updateLiquidityValuesForPools(chain, ids);

            return ids;
        },
        async updateLiquidityValuesForAllPools(chain: Chain) {
            await updateLiquidityValuesForPools(chain);
            return 'success';
        },
        async updateLifeTimeValues(chain: Chain) {
            const updates = await updateLifetimeValues(chain);
            return updates;
        },
        async addPoolsV3(chain: Chain, syncNewPoolsOnly = true) {
            const network = config[chain];
            if (!network?.subgraphs?.vault || !network.subgraphs.pools) {
                throw new Error(`Chain not configured: ${chain}`);
            }

            const {
                subgraphs: { vault, pools: poolsUrl },
                contracts: { Vault: vaultAddress },
            } = network;

            const viemClient = getViemClient(chain);

            const vaultSubgraphClient = getVaultSubgraphClient(vault, chain);
            const poolsSubgraphClient = getPoolsSubgraphClient(poolsUrl, chain);
            const subgraphClient = getV3JoinedSubgraphClient(vaultSubgraphClient, poolsSubgraphClient);

            const latestBlock = Number(await viemClient.getBlockNumber());
            const pools = await subgraphClient.getAllInitializedPools();

            if (pools.length === 0) {
                return [];
            }

            const dbIds = (
                await prisma.prismaPool.findMany({
                    where: { chain, protocolVersion: 3 },
                    select: { id: true },
                })
            ).map(({ id }) => id);

            const lastSyncedBlock = await getLastSyncedBlock(chain, PrismaLastBlockSyncedCategory.ADD_POOLS_V3);

            let poolsToSync: V3JoinedSubgraphPool[] = [];
            if (syncNewPoolsOnly && lastSyncedBlock > 1) {
                poolsToSync = pools.filter((pool) => !dbIds.includes(pool.id));
            } else {
                poolsToSync = pools;
            }

            if (poolsToSync.length === 0) {
                return [];
            }

            const inserts = await addPoolsV3(poolsToSync, viemClient, vaultAddress, chain, latestBlock);
            const newPoolIds = [...new Set(poolsToSync.map((pool) => pool.id.toLowerCase()))];
            const newTokenAddresses = [
                ...new Set(inserts.flatMap(({ tokens }) => tokens.map((token) => token.address.toLowerCase()))),
            ];
            const runInitStep = async <T>(step: string, fn: () => Promise<T>): Promise<T | undefined> => {
                try {
                    return await fn();
                } catch (err) {
                    logger.error('Pool init enrichment step failed', { chain, step, poolIds: newPoolIds, err });
                    return undefined;
                }
            };

            await runInitStep('sync-bpt-balances', async () => {
                const maxRpcBackfillRange = network.maxRpcBackfillRange ?? 5 * network.rpcMaxBlockRange;
                let subgraphEndBlock: number;
                try {
                    subgraphEndBlock = await syncBptBalancesFromSubgraph(newPoolIds, vaultSubgraphClient, chain);
                } catch (subgraphErr) {
                    const minCreationBlock = Math.min(
                        ...poolsToSync.map((pool) => Math.max(1, (Number(pool.blockNumber) || latestBlock) - 1)),
                    );
                    if (latestBlock - minCreationBlock > maxRpcBackfillRange) {
                        throw subgraphErr;
                    }
                    logger.warn('Pool init BPT balance subgraph sync failed; falling back to RPC', {
                        chain,
                        poolIds: newPoolIds,
                        fromBlock: minCreationBlock,
                        toBlock: latestBlock,
                        err: subgraphErr,
                    });
                    await syncBptBalancesFromRpc(newPoolIds, viemClient, chain, undefined, minCreationBlock);
                    return;
                }

                // Cover any transfer gap between the subgraph's indexed block and chain head so early LPs
                // aren't missed if the regular BPT balance sync is running on its RPC fallback near head.
                const currentBlock = Number(await viemClient.getBlockNumber());
                const lag = currentBlock - subgraphEndBlock;
                if (subgraphEndBlock > 0 && lag > INIT_BPT_RPC_CATCHUP_LAG_THRESHOLD) {
                    if (lag > maxRpcBackfillRange) {
                        throw new Error(
                            `Pool init BPT balance subgraph lag (${lag} blocks) exceeds RPC catch-up limit (${maxRpcBackfillRange})`,
                        );
                    }
                    logger.warn('Pool init BPT balance subgraph lagged behind head; catching up via RPC', {
                        chain,
                        poolIds: newPoolIds,
                        fromBlock: subgraphEndBlock,
                        toBlock: currentBlock,
                        lag,
                    });
                    await syncBptBalancesFromRpc(newPoolIds, viemClient, chain, undefined, subgraphEndBlock);
                }
            });

            // Skip the 7-call ERC4626 RPC probe only for tokens already classified as non-ERC4626 by the vault subgraph;
            // tokens with isErc4626: true (or unclassified) still run syncErc4626Tokens to verify the 7-method interface.
            const nonErc4626Addresses = new Set<string>();
            for (const pool of poolsToSync) {
                nonErc4626Addresses.add(pool.id.toLowerCase());
                for (const pt of pool.tokens) {
                    if (pt.token?.isErc4626 === false) {
                        nonErc4626Addresses.add(pt.address.toLowerCase());
                    }
                    if (pt.token?.underlyingToken?.address) {
                        nonErc4626Addresses.add(pt.token.underlyingToken.address.toLowerCase());
                    }
                }
            }
            const candidateErc4626Tokens = inserts
                .flatMap(({ tokens }) => tokens)
                .filter((t) => !nonErc4626Addresses.has(t.address.toLowerCase()));

            const enrichedErc4626 =
                candidateErc4626Tokens.length > 0
                    ? await runInitStep('sync-erc4626-tokens', () =>
                          syncErc4626Tokens(viemClient, chain, candidateErc4626Tokens),
                      )
                    : [];

            const hasErc4626 =
                inserts.some(({ tokens }) => tokens.some((token) => Boolean(token.underlyingTokenAddress))) ||
                Boolean(enrichedErc4626?.some((token) => Boolean(token.underlyingTokenAddress)));

            if (hasErc4626) {
                await runInitStep('sync-erc4626-data', async () => {
                    await syncBlockedBuffers();
                    await syncErc4626Reviews();
                });

                if (vaultAddress) {
                    await runInitStep('sync-erc4626-onchain-data', () =>
                        syncErc4626OnchainData(vaultAddress, viemClient, chain),
                    );
                }
            }

            const discoveredUnderlyingAddresses = (enrichedErc4626 ?? [])
                .map((token) => token.underlyingTokenAddress?.toLowerCase())
                .filter((address): address is string => Boolean(address));
            const allNewTokenAddresses = [...new Set([...newTokenAddresses, ...discoveredUnderlyingAddresses])];

            await runInitStep('sync-token-content', () => syncTokenContentData([chain], allNewTokenAddresses));
            await runInitStep('sync-coingecko-ids', () =>
                coingeckoDataService.syncCoingeckoIds(Date.now(), {
                    chains: [chain],
                    filterAddresses: allNewTokenAddresses,
                }),
            );
            await runInitStep('sync-rate-provider-reviews', () => syncRateProviderReviews());
            await runInitStep('update-prices-and-liquidity', async () => {
                const pricingService = new PricingService([chain]);
                const updated = await pricingService.bootstrapTokenPrices(chain, allNewTokenAddresses);
                if (updated.length > 0) {
                    await updateLiquidityValuesForPools(chain, newPoolIds);
                    const newPoolIdSet = new Set(newPoolIds);
                    if (updated.some((address) => !newPoolIdSet.has(address.toLowerCase()))) {
                        await pricingService.updateDerivedPrices(chain, newPoolIds);
                    }
                }
            });
            await runInitStep('backfill-event-prices', () => backfillEventPrices(chain, { poolIds: newPoolIds }));
            await runInitStep('update-pool-aprs', () => new AprService().updateAprs(chain, newPoolIds));
            await runInitStep('sync-tags', () => syncTags());

            await upsertLastSyncedBlock(chain, PrismaLastBlockSyncedCategory.ADD_POOLS_V3, latestBlock);

            return poolsToSync.map((pool) => pool.id);
        },
        /**
         * Syncs database pools state with the onchain state
         *
         * @param chainId
         */
        async syncPoolsV3(chain: Chain) {
            const network = config[chain];
            if (
                !network?.contracts?.Vault ||
                !network.contracts.Router ||
                !network.subgraphs?.vault ||
                !network.subgraphs.pools
            ) {
                throw new Error(`Chain not configured: ${chain}`);
            }

            const {
                subgraphs: { vault, pools },
                contracts: { Vault: vaultAddress, Router: routerAddress },
                acceptableSGLag,
            } = network;

            const viemClient = getViemClient(chain);
            const subgraphClient = getVaultSubgraphClient(vault, chain);
            const poolsSubgraphClient = getPoolsSubgraphClient(pools, chain);

            const fromBlock = await getLastSyncedBlock(chain, PrismaLastBlockSyncedCategory.POOLS_V3);
            const rpcLatestBlock = await viemClient.getBlockNumber().then(Number);
            const [vaultLastSyncedBlock, poolsLastSyncedBlock] = await Promise.all([
                subgraphClient.lastSyncedBlock(),
                poolsSubgraphClient.lastSyncedBlock(),
            ]);
            logSubgraphSyncStatus(chain, {
                rpcBlock: rpcLatestBlock,
                vaultBlock: vaultLastSyncedBlock,
                poolsBlock: poolsLastSyncedBlock,
            });
            const sgLastSyncedBlock = Math.min(vaultLastSyncedBlock, poolsLastSyncedBlock);

            // Guard against subgraph lag
            let useSubgraph = true;
            if (rpcLatestBlock - sgLastSyncedBlock > acceptableSGLag) {
                useSubgraph = false;
            }
            logPoolSyncSourceChange(chain, useSubgraph ? 'subgraph' : 'rpc', {
                lag: rpcLatestBlock - sgLastSyncedBlock,
                acceptableSGLag,
            });

            const latestBlock = useSubgraph ? sgLastSyncedBlock : rpcLatestBlock;

            if (fromBlock === undefined || fromBlock > latestBlock) {
                return [];
            }

            // Sepolia vault deployment block (2026-10-18), uncomment to test from the beginning
            // const fromBlock = 11940608n;

            let changedIds: string[] = [];
            let hasBufferUpdates = false;
            if (useSubgraph) {
                const [vaultChangedIds, poolsChangedIds, bufferEvents] = await Promise.all([
                    subgraphClient.getChangedPools(fromBlock),
                    poolsSubgraphClient.getChangedPools(fromBlock),
                    subgraphClient.getBufferWrapUnwrapsFromBlock(fromBlock),
                ]);
                changedIds = Array.from(new Set([...vaultChangedIds, ...poolsChangedIds])).map((id) =>
                    id.toLowerCase(),
                );

                if (bufferEvents.length > 0) {
                    const latestByToken = new Map<
                        string,
                        { blockNumber: number; logIndex: number; wrappedBalance: string; underlyingBalance: string }
                    >();
                    for (const event of bufferEvents) {
                        const tokenAddress = event.wrappedToken.toLowerCase();
                        const blockNumber = Number(event.blockNumber);
                        const logIndex = Number(event.logIndex);
                        const existing = latestByToken.get(tokenAddress);
                        if (
                            !existing ||
                            blockNumber > existing.blockNumber ||
                            (blockNumber === existing.blockNumber && logIndex > existing.logIndex)
                        ) {
                            latestByToken.set(tokenAddress, {
                                blockNumber,
                                logIndex,
                                wrappedBalance: event.wrappedBalance,
                                underlyingBalance: event.underlyingBalance,
                            });
                        }
                    }
                    await Promise.all(
                        Array.from(latestByToken.entries()).map(([address, { wrappedBalance, underlyingBalance }]) =>
                            prisma.prismaToken.updateMany({
                                where: { address, chain },
                                data: {
                                    bufferBalanceWrapped: wrappedBalance,
                                    bufferBalanceUnderlying: underlyingBalance,
                                },
                            }),
                        ),
                    );
                    hasBufferUpdates = true;
                }
            } else if (fromBlock <= 1) {
                // No POOLS_V3 checkpoint: a fresh database or an admin reset. Resync every known pool
                // at latestBlock instead of scanning RPC logs from genesis.
                changedIds = (
                    await prisma.prismaPool.findMany({
                        where: { chain, protocolVersion: 3 },
                        select: { id: true },
                    })
                ).map(({ id }) => id.toLowerCase());
            } else {
                const rpcMaxBlockRange = config[chain].rpcMaxBlockRange;
                const toBlock = Number(latestBlock);
                const allChangedPools = new Set<string>();

                if (fromBlock < toBlock) {
                    for (let from = fromBlock; from <= toBlock;) {
                        const to = Math.min(from + rpcMaxBlockRange - 1, toBlock);
                        const changedPools = await getChangedPoolsV3(
                            vaultAddress,
                            viemClient,
                            BigInt(from),
                            BigInt(to),
                        );
                        changedPools.forEach((pool) => allChangedPools.add(pool));
                        from = to + 1;
                    }
                }

                changedIds = Array.from(allChangedPools).map((pool) => pool.toLowerCase());
            }

            // Include any V3 STABLE pool currently in the middle of an amp ramp so amp & tokenPair
            // data stay synced without requiring a subgraph polling blockHandler.
            const rampingStablePools = await prisma.prismaPool.findMany({
                where: {
                    chain,
                    protocolVersion: 3,
                    type: 'STABLE',
                    typeData: { path: ['ampIsUpdating'], equals: true },
                },
                select: { id: true },
            });
            if (rampingStablePools.length > 0) {
                changedIds = Array.from(new Set([...changedIds, ...rampingStablePools.map((p) => p.id.toLowerCase())]));
            }

            // Pools an earlier run could not update. The checkpoint moved past them, so retry them here.
            const pendingResync = await prisma.prismaPoolDynamicData.findMany({
                where: { chain, pendingResync: true },
                select: { poolId: true },
            });
            changedIds = Array.from(
                new Set([...changedIds, ...pendingResync.map(({ poolId }) => poolId.toLowerCase())]),
            );

            if (changedIds.length === 0) {
                logPoolPendingResyncChange(chain, []);
                if (hasBufferUpdates) {
                    await upsertLastSyncedBlock(chain, PrismaLastBlockSyncedCategory.POOLS_V3, latestBlock);
                }
                return [];
            }

            const dbPools = (await prisma.prismaPool.findMany({
                where: { chain, protocolVersion: 3, id: { in: changedIds } },
                select: { id: true, type: true, version: true, hook: true, typeData: true },
            })) as PoolWithMappedJsonFields[];

            const ids = await syncPoolsV3(dbPools, chain, vaultAddress, viemClient, latestBlock);
            const updated = new Set(ids);
            const failed = dbPools.map(({ id }) => id).filter((id) => !updated.has(id));
            // Flag failures before the checkpoint moves past them, so a restart still retries them.
            // A pool that keeps failing is retried every run without holding up the checkpoint.
            await prisma.$transaction([
                prisma.prismaPoolDynamicData.updateMany({
                    where: { chain, poolId: { in: failed } },
                    data: { pendingResync: true },
                }),
                prisma.prismaPoolDynamicData.updateMany({
                    where: { chain, poolId: { in: ids }, pendingResync: true },
                    data: { pendingResync: false },
                }),
            ]);
            logPoolPendingResyncChange(chain, failed);

            await syncTokenPairs(ids, viemClient, routerAddress, chain);
            await upsertLastSyncedBlock(chain, PrismaLastBlockSyncedCategory.POOLS_V3, latestBlock);

            return ids;
        },
        async updateLiquidity24hAgoV3(chain: Chain) {
            const client = getViemClient(chain);

            const poolIds = await prisma.prismaPool
                .findMany({
                    where: { chain, protocolVersion: 3 },
                    select: { id: true },
                })
                .then((results) => results.map((r) => r.id));

            const updates = await updateLiquidity24hAgo(poolIds, chain, client);

            return updates;
        },
        async syncHookData(chain: Chain) {
            const { hooks } = config[chain];

            // Guard against unconfigured chains
            if (!hooks) {
                // Chain doesn't have hooks
                return;
            }

            // Get hook addresses from the database
            const poolsWithHooks = await prisma.prismaPool.findMany({
                where: { chain, hook: { path: ['address'], string_starts_with: '0x' } },
            });

            const viemClient = getViemClient(chain);

            const ids = await syncHookData(poolsWithHooks, viemClient);

            return ids;
        },
    };
}
