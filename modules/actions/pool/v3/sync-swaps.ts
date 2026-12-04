import { Chain } from '@prisma/client';
import { V3VaultSubgraphClient } from '../../../sources/subgraphs';
import _ from 'lodash';
import { swapV3Transformer } from '../../../sources/transformers/swap-v3-transformer';
import { enrichSwapsWithCallPaths } from '../../../sources/enrichers/swap-call-paths';
import { swapsUsd } from '../../../sources/enrichers/swaps-usd';
import { eventsRepository, EventStoreRepository, LatestEventRepository } from '../../../repositories/events';
import { getLastSyncedBlock, upsertLastSyncedBlock } from '../../last-synced-block';

const LIVE_TRACE_MAX_DURATION_MS = 15_000;
const LIVE_TRACE_TIMEOUT_MS = 5_000;

/**
 * Adds all swaps since daysToSync to the database. Checks for latest synced swap to avoid duplicate work.
 *
 * @param vaultSubgraphClient
 * @param chain
 * @returns
 */
export async function syncSwaps(
    vaultSubgraphClient: V3VaultSubgraphClient,
    chain = 'SEPOLIA' as Chain,
    eventRepo: LatestEventRepository & EventStoreRepository = eventsRepository,
): Promise<string[]> {
    const lastSyncedBlock = await getLastSyncedBlock(chain, 'SWAPS_V3');

    // Get events
    const swaps = await vaultSubgraphClient.getSwapsFromBlock(lastSyncedBlock);

    const dbSwaps = swapV3Transformer(swaps, chain);

    // TODO: parse batchSwaps, if needed

    // Enrich with call paths (bounded best-effort RPC trace) and USD values
    const tracedSwaps = await enrichSwapsWithCallPaths(dbSwaps, chain, {
        maxDurationMs: LIVE_TRACE_MAX_DURATION_MS,
        timeoutMs: LIVE_TRACE_TIMEOUT_MS,
        maxRetries: 1,
        abortOnRateLimit: true,
    });
    const dbEntries = await swapsUsd(tracedSwaps, chain);
    await eventRepo.storeEvents(dbEntries);

    // Store last block
    const lastEvent = dbEntries.sort((a, b) => a.blockNumber - b.blockNumber).pop();
    if (!lastEvent) return [];
    await upsertLastSyncedBlock(chain, 'SWAPS_V3', lastEvent.blockNumber);

    return [...new Set(dbEntries.map((entry) => entry.poolId))];
}
