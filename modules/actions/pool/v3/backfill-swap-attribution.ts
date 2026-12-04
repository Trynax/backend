import { Chain, Prisma } from '@prisma/client';
import _ from 'lodash';
import { prisma } from '../../../../prisma/prisma-client';
import { fetchSwapCallPaths, TraceTransactionFn } from '../../../sources/enrichers/swap-call-paths';
import { V3VaultSubgraphClient } from '../../../sources/subgraphs';
import { extractSwapAttribution } from '../../../sources/transformers/swap-v3-transformer';

const UPDATE_CHUNK_SIZE = 200;
const DEFAULT_TRACE_TX_CHUNK_SIZE = 50;

export interface BackfillSwapAttributionOptions {
    dryRun?: boolean;
    includeCallPaths?: boolean;
    txChunkSize?: number;
    traceTransaction?: TraceTransactionFn;
}

export interface BackfillSwapAttributionResult {
    chain: Chain;
    scannedSubgraphSwaps: number;
    skippedAlreadyTraced: number;
    tracedCallPaths: number;
    failedTraces: number;
    candidateSwaps: number;
    updatedRows: number;
}

async function applySwapAttributionPatches(
    chain: Chain,
    patches: { id: string; patch: Record<string, unknown> }[],
): Promise<number> {
    let updatedRows = 0;
    for (const chunk of _.chunk(patches, UPDATE_CHUNK_SIZE)) {
        const valueTuples = Prisma.join(
            chunk.map((item) => Prisma.sql`(${item.id}, ${JSON.stringify(item.patch)}::jsonb)`),
        );

        const affected = await prisma.$executeRaw(Prisma.sql`
            UPDATE "PartitionedPoolEvent" AS e
            SET payload = e.payload || v.patch
            FROM (VALUES ${valueTuples}) AS v(id, patch)
            WHERE e.chain = ${chain}::"Chain"
              AND e.type = 'SWAP'::"PoolEventType"
              AND e.id = v.id
              AND e.payload IS DISTINCT FROM (e.payload || v.patch)
        `);
        updatedRows += Number(affected);
    }
    return updatedRows;
}

/**
 * Patches historical `PartitionedPoolEvent` SWAP `payload` JSONB in-place with
 * `tokenSenders` / `txTo` from the vault subgraph and per-swap `callPath` from RPC call traces,
 * without touching `valueUSD`.
 *
 * When tracing is enabled, skips transactions whose swaps already have `callPath` persisted
 * and checkpoints DB updates per transaction chunk so interrupted runs keep progress.
 */
export async function backfillSwapAttribution(
    vaultSubgraphClient: Pick<V3VaultSubgraphClient, 'getAllSwaps'>,
    chain: Chain,
    options: BackfillSwapAttributionOptions = {},
): Promise<BackfillSwapAttributionResult> {
    const swaps = await vaultSubgraphClient.getAllSwaps({});
    if (swaps.length === 0) {
        return {
            chain,
            scannedSubgraphSwaps: 0,
            skippedAlreadyTraced: 0,
            tracedCallPaths: 0,
            failedTraces: 0,
            candidateSwaps: 0,
            updatedRows: 0,
        };
    }

    const shouldTrace = options.includeCallPaths !== false;
    const alreadyTracedIds = new Set<string>();

    if (shouldTrace) {
        const existing = await prisma.$queryRaw<{ id: string }[]>(Prisma.sql`
            SELECT id
            FROM "PartitionedPoolEvent"
            WHERE chain = ${chain}::"Chain"
              AND type = 'SWAP'::"PoolEventType"
              AND jsonb_typeof(payload->'callPath') = 'array'
              AND jsonb_array_length(payload->'callPath') > 0
        `);
        for (const row of existing) {
            alreadyTracedIds.add(row.id);
        }
    }

    const txGroups = Object.values(_.groupBy(swaps, (swap) => swap.transactionHash.toLowerCase()));
    const txChunkSize = Math.max(1, options.txChunkSize ?? DEFAULT_TRACE_TX_CHUNK_SIZE);

    let skippedAlreadyTraced = 0;
    let tracedCallPaths = 0;
    let failedTraces = 0;
    let candidateSwaps = 0;
    let updatedRows = 0;
    let tracingUnsupported = false;

    for (const txChunk of _.chunk(txGroups, txChunkSize)) {
        const callPathsById = new Map<string, string[]>();

        if (shouldTrace && !tracingUnsupported) {
            const txGroupsToTrace = txChunk.filter((txSwaps) => {
                const allTraced = txSwaps.every((swap) => alreadyTracedIds.has(swap.id));
                if (allTraced) {
                    skippedAlreadyTraced += txSwaps.length;
                }
                return !allTraced;
            });

            if (txGroupsToTrace.length > 0) {
                const traceResult = await fetchSwapCallPaths(
                    txGroupsToTrace.flatMap((txSwaps) =>
                        txSwaps.map((swap) => ({
                            id: swap.id,
                            tx: swap.transactionHash,
                            logIndex: Number(swap.logIndex),
                            poolId: swap.pool,
                            tokenIn: swap.tokenIn,
                            tokenOut: swap.tokenOut,
                            txTo: swap.txTo,
                            tokenSenders: swap.tokenSenders,
                            txSwapCount: txSwaps.length,
                        })),
                    ),
                    chain,
                    {
                        ...(options.traceTransaction ? { traceTransaction: options.traceTransaction } : {}),
                        maxRetries: 2,
                    },
                );

                for (const [swapId, callPath] of traceResult.callPathsById.entries()) {
                    callPathsById.set(swapId, callPath);
                }
                tracedCallPaths += traceResult.callPathsById.size;
                failedTraces += traceResult.failedTxs;

                if (traceResult.abortedReason === 'unsupported') {
                    tracingUnsupported = true;
                }
            }
        }

        const chunkCandidates = txChunk
            .flatMap((txSwaps) =>
                txSwaps.map((swap) => {
                    const callPath = callPathsById.get(swap.id);
                    const patch = {
                        ...extractSwapAttribution(swap, txSwaps.length),
                        ...(callPath && callPath.length > 0 ? { callPath } : {}),
                    };
                    return {
                        id: swap.id,
                        patch,
                    };
                }),
            )
            .filter((entry) => Object.keys(entry.patch).length > 0);

        candidateSwaps += chunkCandidates.length;

        if (!options.dryRun && chunkCandidates.length > 0) {
            updatedRows += await applySwapAttributionPatches(chain, chunkCandidates);
        }
    }

    return {
        chain,
        scannedSubgraphSwaps: swaps.length,
        skippedAlreadyTraced,
        tracedCallPaths,
        failedTraces,
        candidateSwaps,
        updatedRows,
    };
}
