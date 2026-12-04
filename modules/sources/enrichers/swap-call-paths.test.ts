import { afterEach, describe, expect, it, vi } from 'vitest';
import { Chain } from '@prisma/client';
import { SwapEvent } from '../../../prisma/prisma-types';
import { buildAggregatorLookup } from '../../content/lib/aggregators';
import {
    CallTraceFrame,
    CallTraceLog,
    enrichSwapsWithCallPaths,
    extractVaultSwapCallPaths,
    fetchSwapCallPaths,
    matchTxSwapCallPaths,
    resetSwapCallPathsCacheForTests,
    VAULT_SWAP_EVENT_TOPIC,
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
const HOOK = '0xcccccccccccccccccccccccccccccccccccccccc';

const POOL_A = '0x1111111111111111111111111111111111111111';
const POOL_B = '0x2222222222222222222222222222222222222222';
const TOKEN_A = '0x3333333333333333333333333333333333333333';
const TOKEN_B = '0x4444444444444444444444444444444444444444';

function topicAddress(address: string): string {
    return `0x${address.toLowerCase().replace(/^0x/, '').padStart(64, '0')}`;
}

function makeSwapLog(
    pool: string,
    tokenIn: string,
    tokenOut: string,
    opts: { position?: string; index?: string } = {},
): CallTraceLog {
    return {
        address: VAULT,
        topics: [VAULT_SWAP_EVENT_TOPIC, topicAddress(pool), topicAddress(tokenIn), topicAddress(tokenOut)],
        data: '0x',
        ...opts,
    };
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
        resetSwapCallPathsCacheForTests();
        vi.useRealTimers();
        vi.restoreAllMocks();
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
                                            calls: [
                                                {
                                                    type: 'CALL',
                                                    to: ONEINCH_EXECUTOR,
                                                    calls: [
                                                        {
                                                            type: 'CALL',
                                                            to: VAULT,
                                                            calls: [{ type: 'CALL', to: POOL_A }],
                                                            logs: [
                                                                makeSwapLog(POOL_A, TOKEN_A, TOKEN_B, {
                                                                    position: '0x1',
                                                                    index: '0x7',
                                                                }),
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
                traceLogIndex: 7,
            },
        ]);
    });

    it('preserves exact EVM log emission order for nested beforeSwap hook swaps on the same pool and pair', () => {
        const trace: CallTraceFrame = {
            type: 'CALL',
            to: ONEINCH_ROUTER,
            calls: [
                {
                    type: 'CALL',
                    to: VAULT,
                    calls: [
                        // Child 0: beforeSwap hook performs a nested swap on the exact same (POOL_A, TOKEN_A, TOKEN_B)
                        {
                            type: 'CALL',
                            to: HOOK,
                            calls: [
                                {
                                    type: 'CALL',
                                    to: VAULT,
                                    calls: [{ type: 'CALL', to: POOL_A }],
                                    logs: [
                                        makeSwapLog(POOL_A, TOKEN_A, TOKEN_B, {
                                            position: '0x1',
                                            index: '0x2',
                                        }),
                                    ],
                                },
                            ],
                        },
                        // Child 1: pool.onSwap for outer swap
                        { type: 'CALL', to: POOL_A },
                    ],
                    // Outer Swap log emitted AFTER child 0 (beforeSwap) and child 1 (onSwap)
                    logs: [
                        makeSwapLog(POOL_A, TOKEN_A, TOKEN_B, {
                            position: '0x2',
                            index: '0x5',
                        }),
                    ],
                },
            ],
        };

        const traced = extractVaultSwapCallPaths(trace, VAULT);
        expect(traced.map((t) => t.callPath)).toEqual([
            [ONEINCH_ROUTER.toLowerCase(), HOOK.toLowerCase()],
            [ONEINCH_ROUTER.toLowerCase()],
        ]);

        const matched = matchTxSwapCallPaths(
            [
                { id: 'inner-swap', tx: '0xtx1', logIndex: 10, poolId: POOL_A, tokenIn: TOKEN_A, tokenOut: TOKEN_B },
                { id: 'outer-swap', tx: '0xtx1', logIndex: 13, poolId: POOL_A, tokenIn: TOKEN_A, tokenOut: TOKEN_B },
            ],
            traced,
        );

        expect(matched.get('inner-swap')).toEqual([ONEINCH_ROUTER.toLowerCase(), HOOK.toLowerCase()]);
        expect(matched.get('outer-swap')).toEqual([ONEINCH_ROUTER.toLowerCase()]);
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
                            logs: [makeSwapLog(POOL_A, TOKEN_A, TOKEN_B, { position: '0x0', index: '0x1' })],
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
                            logs: [makeSwapLog(POOL_A, TOKEN_A, TOKEN_B, { position: '0x0', index: '0x2' })],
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
                                    logs: [makeSwapLog(POOL_A, TOKEN_A, TOKEN_B, { position: '0x0', index: '0x3' })],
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
                            logs: [makeSwapLog(POOL_B, TOKEN_B, TOKEN_A, { position: '0x0', index: '0x8' })],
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
                traceLogIndex: 3,
            },
            {
                callPath: [COW_SETTLEMENT.toLowerCase(), SOLVER.toLowerCase()],
                pool: POOL_B,
                tokenIn: TOKEN_B,
                tokenOut: TOKEN_A,
                traceLogIndex: 8,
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
                                    logs: [makeSwapLog(POOL_A, TOKEN_A, TOKEN_B, { position: '0x0', index: '0x1' })],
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
                            logs: [makeSwapLog(POOL_B, TOKEN_B, TOKEN_A, { position: '0x0', index: '0x4' })],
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

    it('aborts remaining traces once maxDurationMs batch deadline expires', async () => {
        const traceTransaction = vi.fn().mockImplementation(
            (txHash: string, signal?: AbortSignal) =>
                new Promise<CallTraceFrame | null>((resolve, reject) => {
                    if (txHash === '0xtx0') {
                        resolve({
                            type: 'CALL',
                            to: ONEINCH_ROUTER,
                            calls: [
                                {
                                    type: 'CALL',
                                    to: VAULT,
                                    logs: [makeSwapLog(POOL_A, TOKEN_A, TOKEN_B, { position: '0x0', index: '0x1' })],
                                },
                            ],
                        });
                        return;
                    }
                    signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), {
                        once: true,
                    });
                }),
        );

        const targets = [
            { id: 'swap-0', tx: '0xtx0', logIndex: 1, poolId: POOL_A, tokenIn: TOKEN_A, tokenOut: TOKEN_B },
            { id: 'swap-1', tx: '0xtx1', logIndex: 2, poolId: POOL_A, tokenIn: TOKEN_A, tokenOut: TOKEN_B },
            { id: 'swap-2', tx: '0xtx2', logIndex: 3, poolId: POOL_A, tokenIn: TOKEN_A, tokenOut: TOKEN_B },
        ];

        const result = await fetchSwapCallPaths(targets, Chain.MAINNET, {
            traceTransaction,
            concurrency: 1,
            maxDurationMs: 30,
        });

        expect(result.abortedReason).toBe('deadline');
        expect(result.callPathsById.get('swap-0')).toEqual([ONEINCH_ROUTER.toLowerCase()]);
        expect(result.callPathsById.has('swap-1')).toBe(false);
        expect(traceTransaction).toHaveBeenCalledTimes(2);
    });

    it('short-circuits unsupported RPCs and caches per-chain cooldown across cycles', async () => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-12-04T12:00:00Z'));

        const fetchMock = vi.fn().mockImplementation(
            async () =>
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

        const targets = [
            { id: 'swap-0', tx: '0xtx0', logIndex: 0, poolId: POOL_A, tokenIn: TOKEN_A, tokenOut: TOKEN_B },
            { id: 'swap-1', tx: '0xtx1', logIndex: 1, poolId: POOL_A, tokenIn: TOKEN_A, tokenOut: TOKEN_B },
        ];

        const first = await fetchSwapCallPaths(targets, Chain.SEPOLIA, {
            rpcUrl: 'https://rpc.example.invalid/secret-key',
            concurrency: 1,
            fetchImpl: fetchMock as unknown as typeof fetch,
        });

        expect(first.callPathsById.size).toBe(0);
        expect(first.abortedReason).toBe('unsupported');
        expect(fetchMock).toHaveBeenCalledTimes(1);

        // Second cycle within the 1h cooldown skips RPC entirely
        const second = await fetchSwapCallPaths(targets, Chain.SEPOLIA, {
            rpcUrl: 'https://rpc.example.invalid/secret-key',
            concurrency: 1,
            fetchImpl: fetchMock as unknown as typeof fetch,
        });

        expect(second.abortedReason).toBe('unsupported');
        expect(fetchMock).toHaveBeenCalledTimes(1);

        // Advancing past cooldown probes again
        vi.advanceTimersByTime(60 * 60 * 1000 + 1);
        await fetchSwapCallPaths(targets, Chain.SEPOLIA, {
            rpcUrl: 'https://rpc.example.invalid/secret-key',
            concurrency: 1,
            fetchImpl: fetchMock as unknown as typeof fetch,
        });
        expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('treats HTTP 403 and non--32601 RPC errors as normal per-tx failures without triggering unsupported cooldown', async () => {
        const successTrace: CallTraceFrame = {
            type: 'CALL',
            to: ONEINCH_ROUTER,
            calls: [
                {
                    type: 'CALL',
                    to: VAULT,
                    logs: [makeSwapLog(POOL_A, TOKEN_A, TOKEN_B, { position: '0x0', index: '0x1' })],
                },
            ],
        };

        const fetchMock = vi
            .fn()
            .mockResolvedValueOnce(new Response('forbidden', { status: 403 }))
            .mockResolvedValueOnce(
                new Response(
                    JSON.stringify({
                        jsonrpc: '2.0',
                        id: 1,
                        error: { code: -32000, message: 'tracing this tx type is not supported' },
                    }),
                    { status: 200, headers: { 'content-type': 'application/json' } },
                ),
            )
            .mockResolvedValueOnce(
                new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: successTrace }), {
                    status: 200,
                    headers: { 'content-type': 'application/json' },
                }),
            );

        const targets = [
            { id: 'swap-0', tx: '0xtx0', logIndex: 0, poolId: POOL_A, tokenIn: TOKEN_A, tokenOut: TOKEN_B },
            { id: 'swap-1', tx: '0xtx1', logIndex: 1, poolId: POOL_A, tokenIn: TOKEN_A, tokenOut: TOKEN_B },
            { id: 'swap-2', tx: '0xtx2', logIndex: 2, poolId: POOL_A, tokenIn: TOKEN_A, tokenOut: TOKEN_B },
        ];

        const result = await fetchSwapCallPaths(targets, Chain.MONAD, {
            rpcUrl: 'https://rpc.example.invalid/secret-key',
            concurrency: 1,
            fetchImpl: fetchMock as unknown as typeof fetch,
        });

        expect(fetchMock).toHaveBeenCalledTimes(3);
        expect(result.abortedReason).toBeUndefined();
        expect(result.failedTxs).toBe(2);
        expect(result.callPathsById.get('swap-2')).toEqual([ONEINCH_ROUTER.toLowerCase()]);
    });

    it('retries HTTP 429 rate limits and aborts live batches when retries are exhausted', async () => {
        const successTrace: CallTraceFrame = {
            type: 'CALL',
            to: ONEINCH_ROUTER,
            calls: [
                {
                    type: 'CALL',
                    to: VAULT,
                    logs: [makeSwapLog(POOL_A, TOKEN_A, TOKEN_B, { position: '0x0', index: '0x1' })],
                },
            ],
        };

        const retryFetch = vi
            .fn()
            .mockResolvedValueOnce(new Response('rate limited', { status: 429 }))
            .mockResolvedValueOnce(
                new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: successTrace }), {
                    status: 200,
                    headers: { 'content-type': 'application/json' },
                }),
            );

        const target = [
            { id: 'swap-0', tx: '0xtx0', logIndex: 1, poolId: POOL_A, tokenIn: TOKEN_A, tokenOut: TOKEN_B },
        ];
        const recovered = await fetchSwapCallPaths(target, Chain.BASE, {
            rpcUrl: 'https://rpc.example.invalid/key',
            maxRetries: 1,
            retryDelayMs: 1,
            fetchImpl: retryFetch as unknown as typeof fetch,
        });

        expect(retryFetch).toHaveBeenCalledTimes(2);
        expect(recovered.callPathsById.get('swap-0')).toEqual([ONEINCH_ROUTER.toLowerCase()]);

        // Persistent 429 with abortOnRateLimit aborts remaining txs in the batch
        const always429 = vi.fn().mockResolvedValue(new Response('rate limited', { status: 429 }));
        const multiTargets = [
            { id: 'swap-0', tx: '0xtx0', logIndex: 1, poolId: POOL_A, tokenIn: TOKEN_A, tokenOut: TOKEN_B },
            { id: 'swap-1', tx: '0xtx1', logIndex: 2, poolId: POOL_A, tokenIn: TOKEN_A, tokenOut: TOKEN_B },
            { id: 'swap-2', tx: '0xtx2', logIndex: 3, poolId: POOL_A, tokenIn: TOKEN_A, tokenOut: TOKEN_B },
        ];

        const throttled = await fetchSwapCallPaths(multiTargets, Chain.BASE, {
            rpcUrl: 'https://rpc.example.invalid/key',
            concurrency: 1,
            maxRetries: 1,
            retryDelayMs: 1,
            abortOnRateLimit: true,
            fetchImpl: always429 as unknown as typeof fetch,
        });

        expect(throttled.abortedReason).toBe('rate_limited');
        expect(throttled.failedTxs).toBe(1);
        expect(always429).toHaveBeenCalledTimes(2); // 1 initial + 1 retry on tx0, then stopped
    });

    it('enforces maxDurationMs and timeoutMs even when RPC headers arrive immediately and the body stalls', async () => {
        const makeDelayedBodyFetch = (delayMs: number) =>
            vi.fn().mockImplementation(async () => {
                let timer: ReturnType<typeof setTimeout> | undefined;
                const stream = new ReadableStream<Uint8Array>({
                    start(controller) {
                        timer = setTimeout(() => {
                            const payload = JSON.stringify({
                                jsonrpc: '2.0',
                                id: 1,
                                result: {
                                    type: 'CALL',
                                    to: ONEINCH_ROUTER,
                                    calls: [
                                        {
                                            type: 'CALL',
                                            to: VAULT,
                                            logs: [
                                                makeSwapLog(POOL_A, TOKEN_A, TOKEN_B, {
                                                    position: '0x0',
                                                    index: '0x1',
                                                }),
                                            ],
                                        },
                                    ],
                                },
                            });
                            controller.enqueue(new TextEncoder().encode(payload));
                            controller.close();
                        }, delayMs);
                    },
                    cancel() {
                        if (timer) clearTimeout(timer);
                    },
                });
                return new Response(stream, {
                    status: 200,
                    headers: { 'content-type': 'application/json' },
                });
            });

        const target = [
            { id: 'swap-0', tx: '0xtx0', logIndex: 1, poolId: POOL_A, tokenIn: TOKEN_A, tokenOut: TOKEN_B },
        ];

        // Batch deadline cancels stalled body consumption
        const startBatch = Date.now();
        const batchTimedOut = await fetchSwapCallPaths(target, Chain.MAINNET, {
            rpcUrl: 'https://rpc.example.invalid/key',
            timeoutMs: 500,
            maxDurationMs: 25,
            maxRetries: 0,
            fetchImpl: makeDelayedBodyFetch(250) as unknown as typeof fetch,
        });
        expect(Date.now() - startBatch).toBeLessThan(150);
        expect(batchTimedOut.abortedReason).toBe('deadline');
        expect(batchTimedOut.callPathsById.size).toBe(0);

        // Per-request timeout cancels stalled body consumption
        const startReq = Date.now();
        const reqTimedOut = await fetchSwapCallPaths(target, Chain.MAINNET, {
            rpcUrl: 'https://rpc.example.invalid/key',
            timeoutMs: 25,
            maxRetries: 0,
            fetchImpl: makeDelayedBodyFetch(250) as unknown as typeof fetch,
        });
        expect(Date.now() - startReq).toBeLessThan(150);
        expect(reqTimedOut.failedTxs).toBe(1);
        expect(reqTimedOut.callPathsById.size).toBe(0);
    });

    it('skips tracing transactions sent directly to Frontier user routers', async () => {
        const traceTransaction = vi.fn().mockResolvedValue({
            type: 'CALL',
            to: ONEINCH_ROUTER,
            calls: [
                {
                    type: 'CALL',
                    to: VAULT,
                    logs: [makeSwapLog(POOL_A, TOKEN_A, TOKEN_B, { position: '0x0', index: '0x1' })],
                },
            ],
        } satisfies CallTraceFrame);

        const result = await fetchSwapCallPaths(
            [
                {
                    id: 'swap-router',
                    tx: '0xtx_router',
                    logIndex: 1,
                    poolId: POOL_A,
                    tokenIn: TOKEN_A,
                    tokenOut: TOKEN_B,
                    txTo: '0xB3C45499aa0ad2fF5d586E7d473C75d5781c557B', // Frontier Router
                },
                {
                    id: 'swap-batch-router',
                    tx: '0xtx_batch',
                    logIndex: 2,
                    poolId: POOL_A,
                    tokenIn: TOKEN_A,
                    tokenOut: TOKEN_B,
                    txTo: '0x7D08bc34e444848983227E266F61146A7e935A94', // Frontier BatchRouter
                },
                {
                    id: 'swap-1inch',
                    tx: '0xtx_1inch',
                    logIndex: 3,
                    poolId: POOL_A,
                    tokenIn: TOKEN_A,
                    tokenOut: TOKEN_B,
                    txTo: ONEINCH_ROUTER,
                },
            ],
            Chain.MAINNET,
            { traceTransaction },
        );

        expect(traceTransaction).toHaveBeenCalledTimes(1);
        expect(traceTransaction).toHaveBeenCalledWith('0xtx_1inch', undefined);
        expect(result.tracedTxs).toBe(1);
        expect(result.callPathsById.has('swap-router')).toBe(false);
        expect(result.callPathsById.has('swap-batch-router')).toBe(false);
        expect(result.callPathsById.get('swap-1inch')).toEqual([ONEINCH_ROUTER.toLowerCase()]);
    });

    it('skips tracing single-swap direct aggregator txs only when txTo and all tokenSenders share one aggregator id', async () => {
        const lookup = buildAggregatorLookup([
            {
                id: 'aggregator_1inch',
                name: '1inch',
                logo: '1inch.png',
                addresses: {
                    '1': [ONEINCH_ROUTER, ONEINCH_EXECUTOR],
                },
            },
            {
                id: 'aggregator_lifi',
                name: 'LI.FI',
                logo: 'lifi.png',
                addresses: {
                    '1': [LIFI_DIAMOND],
                },
            },
        ]);

        const traceTransaction = vi.fn().mockResolvedValue({
            type: 'CALL',
            to: ONEINCH_ROUTER,
            calls: [
                {
                    type: 'CALL',
                    to: VAULT,
                    logs: [makeSwapLog(POOL_A, TOKEN_A, TOKEN_B, { position: '0x0', index: '0x1' })],
                },
            ],
        } satisfies CallTraceFrame);

        const result = await fetchSwapCallPaths(
            [
                // Skipped: single swap, txTo + all tokenSenders map to aggregator_1inch
                {
                    id: 'swap-direct-1inch',
                    tx: '0xtx_direct_1inch',
                    logIndex: 1,
                    poolId: POOL_A,
                    tokenIn: TOKEN_A,
                    tokenOut: TOKEN_B,
                    txTo: ONEINCH_ROUTER,
                    tokenSenders: [ONEINCH_EXECUTOR],
                    txSwapCount: 1,
                },
                // Traced: unknown sender under 1inch router (could be unlisted inner executor)
                {
                    id: 'swap-1inch-unknown-sender',
                    tx: '0xtx_unknown_sender',
                    logIndex: 2,
                    poolId: POOL_A,
                    tokenIn: TOKEN_A,
                    tokenOut: TOKEN_B,
                    txTo: ONEINCH_ROUTER,
                    tokenSenders: [SOLVER],
                    txSwapCount: 1,
                },
                // Traced: meta-aggregation (LI.FI -> 1inch)
                {
                    id: 'swap-lifi-1inch',
                    tx: '0xtx_lifi_1inch',
                    logIndex: 3,
                    poolId: POOL_A,
                    tokenIn: TOKEN_A,
                    tokenOut: TOKEN_B,
                    txTo: LIFI_DIAMOND,
                    tokenSenders: [ONEINCH_EXECUTOR],
                    txSwapCount: 1,
                },
                // Traced: multi-swap tx even when txTo and tokenSenders match 1inch
                {
                    id: 'swap-multi-1',
                    tx: '0xtx_multi_1inch',
                    logIndex: 4,
                    poolId: POOL_A,
                    tokenIn: TOKEN_A,
                    tokenOut: TOKEN_B,
                    txTo: ONEINCH_ROUTER,
                    tokenSenders: [ONEINCH_EXECUTOR],
                    txSwapCount: 2,
                },
                {
                    id: 'swap-multi-2',
                    tx: '0xtx_multi_1inch',
                    logIndex: 5,
                    poolId: POOL_B,
                    tokenIn: TOKEN_B,
                    tokenOut: TOKEN_A,
                    txTo: ONEINCH_ROUTER,
                    tokenSenders: [ONEINCH_EXECUTOR],
                    txSwapCount: 2,
                },
            ],
            Chain.MAINNET,
            { traceTransaction, aggregatorLookup: lookup },
        );

        const tracedHashes = traceTransaction.mock.calls.map((call) => call[0]);
        expect(tracedHashes).not.toContain('0xtx_direct_1inch');
        expect(tracedHashes).toEqual(['0xtx_unknown_sender', '0xtx_lifi_1inch', '0xtx_multi_1inch']);
        expect(result.tracedTxs).toBe(3);
    });
});
