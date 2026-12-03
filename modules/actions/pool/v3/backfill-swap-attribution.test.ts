import { afterEach, describe, expect, it, vi } from 'vitest';
import { Chain } from '@prisma/client';
import { prisma } from '../../../../prisma/prisma-client';
import { SwapFragment } from '../../../sources/subgraphs/vault/generated/types';
import { backfillSwapAttribution } from './backfill-swap-attribution';

function makeSwap(overrides: Partial<SwapFragment> = {}): SwapFragment {
    return {
        id: '0xswap1',
        pool: '0xpool1',
        tokenIn: '0xtokena',
        tokenInSymbol: 'TKNA',
        tokenOut: '0xtokenb',
        tokenOutSymbol: 'TKNB',
        tokenAmountIn: '10',
        tokenAmountOut: '9',
        swapFeeAmount: '0.01',
        swapFeeToken: '0xtokena',
        swapFeeDeltaAmount: '0',
        user: '0xuser1',
        tokenSenders: ['0x8F10B468b06c6FD214B65F87778827F7D113f996'],
        txTo: '0x6131B5fae19EA4f9D964eAc0408E4408b66337b5',
        blockNumber: '100',
        logIndex: '1',
        blockTimestamp: '1700000000',
        transactionHash: '0xtx1',
        ...overrides,
    };
}

describe('backfillSwapAttribution', () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('patches PartitionedPoolEvent JSONB payload in-place without touching valueUSD', async () => {
        const executeSpy = vi.spyOn(prisma, '$executeRaw').mockResolvedValue(2);
        const client = {
            getAllSwaps: vi
                .fn()
                .mockResolvedValue([
                    makeSwap({ id: '0xswap1' }),
                    makeSwap({ id: '0xswap2', tokenSenders: [], txTo: null }),
                    makeSwap({ id: '0xswap3', tokenSenders: [], txTo: '0xB3C45499aa0ad2fF5d586E7d473C75d5781c557B' }),
                ]),
        };

        const result = await backfillSwapAttribution(client, Chain.MAINNET);

        expect(result).toEqual({
            chain: Chain.MAINNET,
            scannedSubgraphSwaps: 3,
            candidateSwaps: 2,
            updatedRows: 2,
        });
        expect(executeSpy).toHaveBeenCalledTimes(1);
        const sqlArg = executeSpy.mock.calls[0][0] as { strings: string[]; values: unknown[] };
        const joinedSql = sqlArg.strings.join('?');
        expect(joinedSql).toContain('UPDATE "PartitionedPoolEvent" AS e');
        expect(joinedSql).toContain('SET payload = e.payload || v.patch');
        expect(joinedSql).not.toContain('valueUSD');
        expect(JSON.stringify(sqlArg.values)).toContain('0x8f10b468b06c6fd214b65f87778827f7d113f996');
        expect(JSON.stringify(sqlArg.values)).toContain('0xb3c45499aa0ad2ff5d586e7d473c75d5781c557b');
    });

    it('skips DB writes in dryRun mode', async () => {
        const executeSpy = vi.spyOn(prisma, '$executeRaw').mockResolvedValue(1);
        const client = {
            getAllSwaps: vi.fn().mockResolvedValue([makeSwap()]),
        };

        const result = await backfillSwapAttribution(client, Chain.BASE, { dryRun: true });

        expect(result).toEqual({
            chain: Chain.BASE,
            scannedSubgraphSwaps: 1,
            candidateSwaps: 1,
            updatedRows: 0,
        });
        expect(executeSpy).not.toHaveBeenCalled();
    });
});
