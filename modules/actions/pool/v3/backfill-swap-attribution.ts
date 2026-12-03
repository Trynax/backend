import { Chain, Prisma } from '@prisma/client';
import _ from 'lodash';
import { prisma } from '../../../../prisma/prisma-client';
import { V3VaultSubgraphClient } from '../../../sources/subgraphs';
import { extractSwapAttribution } from '../../../sources/transformers/swap-v3-transformer';

const UPDATE_CHUNK_SIZE = 200;

export interface BackfillSwapAttributionOptions {
    dryRun?: boolean;
}

export interface BackfillSwapAttributionResult {
    chain: Chain;
    scannedSubgraphSwaps: number;
    candidateSwaps: number;
    updatedRows: number;
}

/**
 * Patches historical `PartitionedPoolEvent` SWAP `payload` JSONB in-place with
 * `tokenSenders` / `txTo` from the vault subgraph without touching `valueUSD`.
 */
export async function backfillSwapAttribution(
    vaultSubgraphClient: Pick<V3VaultSubgraphClient, 'getAllSwaps'>,
    chain: Chain,
    options: BackfillSwapAttributionOptions = {},
): Promise<BackfillSwapAttributionResult> {
    const swaps = await vaultSubgraphClient.getAllSwaps({});

    const candidates = swaps
        .map((swap) => ({
            id: swap.id,
            patch: extractSwapAttribution(swap),
        }))
        .filter((entry) => Object.keys(entry.patch).length > 0);

    if (options.dryRun || candidates.length === 0) {
        return {
            chain,
            scannedSubgraphSwaps: swaps.length,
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
        candidateSwaps: candidates.length,
        updatedRows,
    };
}
