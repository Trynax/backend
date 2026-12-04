import { Chain, Prisma } from '@prisma/client';
import _ from 'lodash';
import { prisma } from '../../../../prisma/prisma-client';
import { fetchSwapCallPathsBySwapId, TraceTransactionFn } from '../../../sources/enrichers/swap-call-paths';
import { V3VaultSubgraphClient } from '../../../sources/subgraphs';
import { extractSwapAttribution } from '../../../sources/transformers/swap-v3-transformer';

const UPDATE_CHUNK_SIZE = 200;

export interface BackfillSwapAttributionOptions {
    dryRun?: boolean;
    includeCallPaths?: boolean;
    traceTransaction?: TraceTransactionFn;
}

export interface BackfillSwapAttributionResult {
    chain: Chain;
    scannedSubgraphSwaps: number;
    tracedCallPaths: number;
    candidateSwaps: number;
    updatedRows: number;
}

/**
 * Patches historical `PartitionedPoolEvent` SWAP `payload` JSONB in-place with
 * `tokenSenders` / `txTo` from the vault subgraph and per-swap `callPath` from RPC call traces,
 * without touching `valueUSD`.
 */
export async function backfillSwapAttribution(
    vaultSubgraphClient: Pick<V3VaultSubgraphClient, 'getAllSwaps'>,
    chain: Chain,
    options: BackfillSwapAttributionOptions = {},
): Promise<BackfillSwapAttributionResult> {
    const swaps = await vaultSubgraphClient.getAllSwaps({});

    const callPathsById =
        options.includeCallPaths === false
            ? new Map<string, string[]>()
            : await fetchSwapCallPathsBySwapId(
                  swaps.map((swap) => ({
                      id: swap.id,
                      tx: swap.transactionHash,
                      logIndex: Number(swap.logIndex),
                      poolId: swap.pool,
                      tokenIn: swap.tokenIn,
                      tokenOut: swap.tokenOut,
                  })),
                  chain,
                  options.traceTransaction ? { traceTransaction: options.traceTransaction } : {},
              );

    const candidates = swaps
        .map((swap) => {
            const callPath = callPathsById.get(swap.id);
            const patch = {
                ...extractSwapAttribution(swap),
                ...(callPath && callPath.length > 0 ? { callPath } : {}),
            };
            return {
                id: swap.id,
                patch,
            };
        })
        .filter((entry) => Object.keys(entry.patch).length > 0);

    if (options.dryRun || candidates.length === 0) {
        return {
            chain,
            scannedSubgraphSwaps: swaps.length,
            tracedCallPaths: callPathsById.size,
            candidateSwaps: candidates.length,
            updatedRows: 0,
        };
    }

    let updatedRows = 0;
    for (const chunk of _.chunk(candidates, UPDATE_CHUNK_SIZE)) {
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

    return {
        chain,
        scannedSubgraphSwaps: swaps.length,
        tracedCallPaths: callPathsById.size,
        candidateSwaps: candidates.length,
        updatedRows,
    };
}
