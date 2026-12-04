import { afterEach, describe, expect, it, vi } from 'vitest';
import { Chain } from '@prisma/client';
import { SwapEvent } from '../../../prisma/prisma-types';
import {
    CallTraceFrame,
    decodeVaultSwapParams,
    enrichSwapsWithCallPaths,
    extractVaultSwapCallPaths,
    fetchSwapCallPathsBySwapId,
    matchTxSwapCallPaths,
    VAULT_SWAP_SELECTOR,
} from './swap-call-paths';

const VAULT = '0xFF00009C1A83Ec25434522ef355b99e9a70000FF';
const LIFI_DIAMOND = '0x1231DEB6f5749EF6cE6943a275A1D3E7486F4EaE';
const LIFI_FACET = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const ONEINCH_ROUTER = '0x111111125421cA6dc452d289314280a0f8842A65';
const ONEINCH_EXECUTOR = '0x111116056aD60f0f4Fb52d60852F9acD2fAFCA11';
const COW_SETTLEMENT = '0x9008D19f58AAbD9eD0D60971565AA8510560ab41';
const KYBER_ROUTER = '0x6131B5fae19EA4f9D964eAc0408E4408b66337b5';
const KYBER_EXECUTOR = '0x8F10B468b06c6FD214B65F87778827F7D113f996';
const SOLVER = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

const POOL_A = '0x1111111111111111111111111111111111111111';
const POOL_B = '0x2222222222222222222222222222222222222222';
const TOKEN_A = '0x3333333333333333333333333333333333333333';
const TOKEN_B = '0x4444444444444444444444444444444444444444';

function padAddress(address: string): string {
    return address.toLowerCase().replace(/^0x/, '').padStart(64, '0');
}

function encodeVaultSwapCalldata(pool: string, tokenIn: string, tokenOut: string): string {
    const offset = '20'.padStart(64, '0');
    const kind = '0'.padStart(64, '0');
    return `${VAULT_SWAP_SELECTOR}${offset}${kind}${padAddress(pool)}${padAddress(tokenIn)}${padAddress(tokenOut)}`;
}

function makeSwapEvent(overrides: Partial<SwapEvent> = {}): SwapEvent {
    return {
        id: '0xswap1',
        tx: '0xtx1',
        type: 'SWAP',
        chain: Chain.MAINNET,
        poolId: POOL_A,
        userAddress: '0xuser1',
        blockNumber: 100,
        blockTimestamp: 1700000000,
        logIndex: 1,
        protocolVersion: 3,
        valueUSD: 100,
        payload: {
            fee: { address: TOKEN_A, amount: '0.01', valueUSD: '0.01' },
            tokenIn: { address: TOKEN_A, amount: '10' },
            tokenOut: { address: TOKEN_B, amount: '9' },
        },
        ...overrides,
    };
}

describe('swap-call-paths enricher', () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('decodes pool, tokenIn, and tokenOut from Vault.swap calldata', () => {
        const input = encodeVaultSwapCalldata(POOL_A, TOKEN_A, TOKEN_B);
        expect(decodeVaultSwapParams(input)).toEqual({
            pool: POOL_A,
            tokenIn: TOKEN_A,
            tokenOut: TOKEN_B,
        });

        expect(decodeVaultSwapParams('0x48c89491')).toBeNull();
        expect(decodeVaultSwapParams(VAULT_SWAP_SELECTOR)).toBeNull();
        expect(decodeVaultSwapParams(undefined)).toBeNull();
    });

    it('traverses DELEGATECALL facets without pushing them and deduplicates Vault unlock callbacks', () => {
        const trace: CallTraceFrame = {
            type: 'CALL',
            to: LIFI_DIAMOND,
            calls: [
                {
                    type: 'DELEGATECALL',
                    to: LIFI_FACET,
                    calls: [
                        {
                            type: 'CALL',
                            to: ONEINCH_ROUTER,
                            calls: [
                                {
                                    type: 'CALL',
                                    to: ONEINCH_EXECUTOR,
                                    calls: [
                                        {
                                            type: 'CALL',
                                            to: VAULT,
                                            input: '0x48c89491', // unlock
                                            calls: [
                                                {
                                                    type: 'CALL',
                                                    to: ONEINCH_EXECUTOR,
                                                    calls: [
                                                        {
                                                            type: 'CALL',
                                                            to: VAULT,
                                                            input: encodeVaultSwapCalldata(POOL_A, TOKEN_A, TOKEN_B),
                                                        },
                                                    ],
                                                },
                                            ],
                                        },
                                    ],
                                },
                            ],
                        },
                    ],
                },
            ],
        };

        const swaps = extractVaultSwapCallPaths(trace, VAULT);
        expect(swaps).toEqual([
            {
                callPath: [LIFI_DIAMOND.toLowerCase(), ONEINCH_ROUTER.toLowerCase(), ONEINCH_EXECUTOR.toLowerCase()],
                pool: POOL_A,
                tokenIn: TOKEN_A,
                tokenOut: TOKEN_B,
            },
        ]);
    });

    it('isolates sibling branches in a batch settlement and ignores reverted / STATICCALL frames', () => {
        const trace: CallTraceFrame = {
            type: 'CALL',
            to: COW_SETTLEMENT,
            calls: [
                // Reverted quote attempt should be ignored
                {
                    type: 'CALL',
                    to: ONEINCH_ROUTER,
                    error: 'execution reverted',
                    calls: [
                        {
                            type: 'CALL',
                            to: VAULT,
                            input: encodeVaultSwapCalldata(POOL_A, TOKEN_A, TOKEN_B),
                        },
                    ],
                },
                // STATICCALL should be ignored
                {
                    type: 'STATICCALL',
                    to: ONEINCH_EXECUTOR,
                    calls: [
                        {
                            type: 'CALL',
                            to: VAULT,
                            input: encodeVaultSwapCalldata(POOL_A, TOKEN_A, TOKEN_B),
                        },
                    ],
                },
                // Live branch 1: CoW -> KyberSwap
                {
                    type: 'CALL',
                    to: KYBER_ROUTER,
                    calls: [
                        {
                            type: 'CALL',
                            to: KYBER_EXECUTOR,
                            calls: [
                                {
                                    type: 'CALL',
                                    to: VAULT,
                                    input: encodeVaultSwapCalldata(POOL_A, TOKEN_A, TOKEN_B),
                                },
                            ],
                        },
                    ],
                },
                // Live branch 2: CoW -> private solver direct
                {
                    type: 'CALL',
                    to: SOLVER,
                    calls: [
                        {
                            type: 'CALL',
                            to: VAULT,
                            input: encodeVaultSwapCalldata(POOL_B, TOKEN_B, TOKEN_A),
                        },
                    ],
                },
            ],
        };

        const swaps = extractVaultSwapCallPaths(trace, VAULT);
        expect(swaps).toEqual([
            {
                callPath: [COW_SETTLEMENT.toLowerCase(), KYBER_ROUTER.toLowerCase(), KYBER_EXECUTOR.toLowerCase()],
                pool: POOL_A,
                tokenIn: TOKEN_A,
                tokenOut: TOKEN_B,
            },
            {
                callPath: [COW_SETTLEMENT.toLowerCase(), SOLVER.toLowerCase()],
                pool: POOL_B,
                tokenIn: TOKEN_B,
                tokenOut: TOKEN_A,
            },
        ]);
    });

    it('matches swaps in ascending logIndex order and avoids misattribution when ambiguous', () => {
        const matched = matchTxSwapCallPaths(
            [
                { id: 'swap-2', tx: '0xtx1', logIndex: 20, poolId: POOL_B, tokenIn: TOKEN_B, tokenOut: TOKEN_A },
                { id: 'swap-1', tx: '0xtx1', logIndex: 5, poolId: POOL_A, tokenIn: TOKEN_A, tokenOut: TOKEN_B },
            ],
            [
                { callPath: ['0xaaa'], pool: POOL_A, tokenIn: TOKEN_A, tokenOut: TOKEN_B },
                { callPath: ['0xbbb'], pool: POOL_B, tokenIn: TOKEN_B, tokenOut: TOKEN_A },
            ],
        );

        expect(matched.get('swap-1')).toEqual(['0xaaa']);
        expect(matched.get('swap-2')).toEqual(['0xbbb']);

        // Subset with ambiguous paths for the same (pool, tokenIn, tokenOut) omits callPath
        const ambiguous = matchTxSwapCallPaths(
            [{ id: 'swap-1', tx: '0xtx1', logIndex: 5, poolId: POOL_A, tokenIn: TOKEN_A, tokenOut: TOKEN_B }],
            [
                { callPath: ['0xaaa'], pool: POOL_A, tokenIn: TOKEN_A, tokenOut: TOKEN_B },
                { callPath: ['0xbbb'], pool: POOL_A, tokenIn: TOKEN_A, tokenOut: TOKEN_B },
            ],
        );
        expect(ambiguous.size).toBe(0);

        // Subset where all matching traced calls share the same path still resolves safely
        const unambiguousSubset = matchTxSwapCallPaths(
            [{ id: 'swap-1', tx: '0xtx1', logIndex: 5, poolId: POOL_A, tokenIn: TOKEN_A, tokenOut: TOKEN_B }],
            [
                { callPath: ['0xaaa'], pool: POOL_A, tokenIn: TOKEN_A, tokenOut: TOKEN_B },
                { callPath: ['0xaaa'], pool: POOL_A, tokenIn: TOKEN_A, tokenOut: TOKEN_B },
            ],
        );
        expect(unambiguousSubset.get('swap-1')).toEqual(['0xaaa']);
    });

    it('deduplicates RPC traces per transaction and attaches callPath onto SwapEvent payloads', async () => {
        const traceTransaction = vi.fn().mockResolvedValue({
            type: 'CALL',
            to: COW_SETTLEMENT,
            calls: [
                {
                    type: 'CALL',
                    to: LIFI_DIAMOND,
                    calls: [
                        {
                            type: 'CALL',
                            to: ONEINCH_EXECUTOR,
                            calls: [
                                {
                                    type: 'CALL',
                                    to: VAULT,
                                    input: encodeVaultSwapCalldata(POOL_A, TOKEN_A, TOKEN_B),
                                },
                            ],
                        },
                    ],
                },
                {
                    type: 'CALL',
                    to: SOLVER,
                    calls: [
                        {
                            type: 'CALL',
                            to: VAULT,
                            input: encodeVaultSwapCalldata(POOL_B, TOKEN_B, TOKEN_A),
                        },
                    ],
                },
            ],
        } satisfies CallTraceFrame);

        const swaps = [
            makeSwapEvent({ id: 'swap-1', tx: '0xtx1', logIndex: 1, poolId: POOL_A }),
            makeSwapEvent({
                id: 'swap-2',
                tx: '0xtx1',
                logIndex: 2,
                poolId: POOL_B,
                payload: {
                    fee: { address: TOKEN_B, amount: '0.01', valueUSD: '0.01' },
                    tokenIn: { address: TOKEN_B, amount: '5' },
                    tokenOut: { address: TOKEN_A, amount: '5' },
                },
            }),
        ];

        const enriched = await enrichSwapsWithCallPaths(swaps, Chain.MAINNET, { traceTransaction });

        expect(traceTransaction).toHaveBeenCalledTimes(1);
        expect(enriched[0].payload.callPath).toEqual([
            COW_SETTLEMENT.toLowerCase(),
            LIFI_DIAMOND.toLowerCase(),
            ONEINCH_EXECUTOR.toLowerCase(),
        ]);
        expect(enriched[1].payload.callPath).toEqual([COW_SETTLEMENT.toLowerCase(), SOLVER.toLowerCase()]);
    });

    it('short-circuits remaining RPC calls when debug_traceTransaction is unsupported', async () => {
        const fetchMock = vi.fn().mockResolvedValue(
            new Response(
                JSON.stringify({
                    jsonrpc: '2.0',
                    id: 1,
                    error: {
                        code: -32601,
                        message: 'the method debug_traceTransaction does not exist/is not available',
                    },
                }),
                { status: 200, headers: { 'content-type': 'application/json' } },
            ),
        );

        const targets = Array.from({ length: 10 }, (_, idx) => ({
            id: `swap-${idx}`,
            tx: `0xtx${idx}`,
            logIndex: idx,
            poolId: POOL_A,
            tokenIn: TOKEN_A,
            tokenOut: TOKEN_B,
        }));

        const result = await fetchSwapCallPathsBySwapId(targets, Chain.MAINNET, {
            rpcUrl: 'https://rpc.example.invalid/secret-key',
            concurrency: 1,
            fetchImpl: fetchMock as unknown as typeof fetch,
        });

        expect(result.size).toBe(0);
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });
});
