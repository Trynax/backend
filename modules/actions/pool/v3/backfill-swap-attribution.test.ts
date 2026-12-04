import { afterEach, describe, expect, it, vi } from 'vitest';
import { Chain } from '@prisma/client';
import { prisma } from '../../../../prisma/prisma-client';
import { CallTraceFrame, VAULT_SWAP_EVENT_TOPIC } from '../../../sources/enrichers/swap-call-paths';
import { SwapFragment } from '../../../sources/subgraphs/vault/generated/types';
import { backfillSwapAttribution } from './backfill-swap-attribution';

const VAULT = '0xFF00009C1A83Ec25434522ef355b99e9a70000FF';
const POOL = '0x1111111111111111111111111111111111111111';
const TOKEN_A = '0x3333333333333333333333333333333333333333';
const TOKEN_B = '0x4444444444444444444444444444444444444444';

function topicAddress(address: string): string {
    return `0x${address.toLowerCase().replace(/^0x/, '').padStart(64, '0')}`;
}

function makeSwap(overrides: Partial<SwapFragment> = {}): SwapFragment {
    return {
        id: '0xswap1',
        pool: POOL,
        tokenIn: TOKEN_A,
        tokenInSymbol: 'TKNA',
        tokenOut: TOKEN_B,
        tokenOutSymbol: 'TKNB',
        tokenAmountIn: '10',
        tokenAmountOut: '9',
        swapFeeAmount: '0.01',
        swapFeeToken: TOKEN_A,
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
        const querySpy = vi.spyOn(prisma, '$queryRaw').mockResolvedValue([]);
        const executeSpy = vi.spyOn(prisma, '$executeRaw').mockResolvedValue(2);
        const client = {
            getAllSwaps: vi.fn().mockResolvedValue([
                makeSwap({ id: '0xswap1a', transactionHash: '0xtx1', logIndex: '1' }),
                makeSwap({ id: '0xswap1b', transactionHash: '0xtx1', logIndex: '2' }),
                makeSwap({ id: '0xswap2', transactionHash: '0xtx2', tokenSenders: [], txTo: null }),
                makeSwap({
                    id: '0xswap3',
                    transactionHash: '0xtx3',
                    tokenSenders: [],
                    txTo: '0xB3C45499aa0ad2fF5d586E7d473C75d5781c557B',
                }),
            ]),
        };

        const result = await backfillSwapAttribution(client, Chain.MAINNET, { includeCallPaths: false });

        expect(result).toEqual({
            chain: Chain.MAINNET,
            scannedSubgraphSwaps: 4,
            skippedAlreadyTraced: 0,
            tracedCallPaths: 0,
            failedTraces: 0,
            candidateSwaps: 3,
            updatedRows: 2,
        });
        expect(querySpy).not.toHaveBeenCalled();
        expect(executeSpy).toHaveBeenCalledTimes(1);
        const sqlArg = executeSpy.mock.calls[0][0] as { strings: string[]; values: unknown[] };
        const joinedSql = sqlArg.strings.join('?');
        expect(joinedSql).toContain('UPDATE "PartitionedPoolEvent" AS e');
        expect(joinedSql).toContain('SET payload = e.payload || v.patch');
        expect(joinedSql).not.toContain('valueUSD');
        const serialized = JSON.stringify(sqlArg.values);
        expect(serialized).toContain('0x8f10b468b06c6fd214b65f87778827f7d113f996');
        expect(serialized).toContain('0xb3c45499aa0ad2ff5d586e7d473c75d5781c557b');
        expect(JSON.parse(sqlArg.values[1] as string)).toMatchObject({ txSwapCount: 2 });
        expect(JSON.parse(sqlArg.values[5] as string)).toMatchObject({ txSwapCount: 1 });
    });

    it('skips already-traced swaps, checkpoints DB writes per tx chunk, and reports failed traces', async () => {
        vi.spyOn(prisma, '$queryRaw').mockResolvedValue([{ id: '0xswap_done' }]);
        const executeSpy = vi.spyOn(prisma, '$executeRaw').mockResolvedValue(1);

        const client = {
            getAllSwaps: vi.fn().mockResolvedValue([
                makeSwap({
                    id: '0xswap_done',
                    transactionHash: '0xtx_done',
                }),
                makeSwap({
                    id: '0xswap_traced',
                    tokenSenders: [],
                    txTo: null,
                    transactionHash: '0xtx_traced',
                }),
                makeSwap({
                    id: '0xswap_failed',
                    tokenSenders: [],
                    txTo: null,
                    transactionHash: '0xtx_failed',
                }),
            ]),
        };

        const traceTransaction = vi.fn().mockImplementation(async (txHash: string): Promise<CallTraceFrame | null> => {
            if (txHash === '0xtx_failed') {
                throw new Error('RPC -32000: historical state is not available');
            }
            return {
                type: 'CALL',
                to: '0x1231DEB6f5749EF6cE6943a275A1D3E7486F4EaE',
                calls: [
                    {
                        type: 'CALL',
                        to: '0x111116056aD60f0f4Fb52d60852F9acD2fAFCA11',
                        calls: [
                            {
                                type: 'CALL',
                                to: VAULT,
                                logs: [
                                    {
                                        address: VAULT,
                                        topics: [
                                            VAULT_SWAP_EVENT_TOPIC,
                                            topicAddress(POOL),
                                            topicAddress(TOKEN_A),
                                            topicAddress(TOKEN_B),
                                        ],
                                        position: '0x0',
                                        index: '0x1',
                                    },
                                ],
                            },
                        ],
                    },
                ],
            };
        });

        const result = await backfillSwapAttribution(client, Chain.MAINNET, {
            txChunkSize: 1,
            traceTransaction,
        });

        expect(result).toEqual({
            chain: Chain.MAINNET,
            scannedSubgraphSwaps: 3,
            skippedAlreadyTraced: 1,
            tracedCallPaths: 1,
            failedTraces: 1,
            candidateSwaps: 2, // 0xswap_done has tokenSenders/txTo + 0xswap_traced has callPath
            updatedRows: 2,
        });
        expect(traceTransaction).toHaveBeenCalledTimes(2);
        expect(traceTransaction).not.toHaveBeenCalledWith('0xtx_done', expect.anything());
        expect(executeSpy).toHaveBeenCalledTimes(2); // checkpointed per tx chunk
        const tracedChunkValues = JSON.stringify((executeSpy.mock.calls[1][0] as { values: unknown[] }).values);
        expect(tracedChunkValues).toContain('callPath');
        expect(tracedChunkValues).toContain('0x1231deb6f5749ef6ce6943a275a1d3e7486f4eae');
        expect(tracedChunkValues).toContain('0x111116056ad60f0f4fb52d60852f9acd2fafca11');
    });

    it('skips DB writes in dryRun mode', async () => {
        const executeSpy = vi.spyOn(prisma, '$executeRaw').mockResolvedValue(1);
        const client = {
            getAllSwaps: vi.fn().mockResolvedValue([makeSwap()]),
        };

        const result = await backfillSwapAttribution(client, Chain.BASE, {
            dryRun: true,
            includeCallPaths: false,
        });

        expect(result).toEqual({
            chain: Chain.BASE,
            scannedSubgraphSwaps: 1,
            skippedAlreadyTraced: 0,
            tracedCallPaths: 0,
            failedTraces: 0,
            candidateSwaps: 1,
            updatedRows: 0,
        });
        expect(executeSpy).not.toHaveBeenCalled();
    });

    it('handles partial swap records missing transactionHash without throwing or tracing', async () => {
        vi.spyOn(prisma, '$queryRaw').mockResolvedValue([]);
        const executeSpy = vi.spyOn(prisma, '$executeRaw').mockResolvedValue(1);
        const traceTransaction = vi.fn();
        const client = {
            getAllSwaps: vi.fn().mockResolvedValue([
                {
                    id: 'swap-attr-1',
                    tokenSenders: ['0x0000000000000000000000000000000000000999'],
                    txTo: '0x0000000000000000000000000000000000000999',
                } as unknown as SwapFragment,
            ]),
        };

        const result = await backfillSwapAttribution(client, Chain.SEPOLIA, { traceTransaction });

        expect(result).toEqual({
            chain: Chain.SEPOLIA,
            scannedSubgraphSwaps: 1,
            skippedAlreadyTraced: 0,
            tracedCallPaths: 0,
            failedTraces: 0,
            candidateSwaps: 1,
            updatedRows: 1,
        });
        expect(traceTransaction).not.toHaveBeenCalled();
        expect(executeSpy).toHaveBeenCalledTimes(1);
        const sqlArg = executeSpy.mock.calls[0][0] as { values: unknown[] };
        expect(JSON.parse(sqlArg.values[1] as string)).toEqual({
            tokenSenders: ['0x0000000000000000000000000000000000000999'],
            txTo: '0x0000000000000000000000000000000000000999',
        });
    });
});
