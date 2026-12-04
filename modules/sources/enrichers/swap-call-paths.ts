import { Chain } from '@prisma/client';
import _ from 'lodash';
import config from '../../../config';
import { SwapEvent } from '../../../prisma/prisma-types';
import { logger } from '../../common/logger';
import { AggregatorLookup, getAggregatorLookup, isDirectSingleAggregatorTx } from '../../content/lib/aggregators';

/** Topic0 for `Vault.Swap(address indexed pool, address indexed tokenIn, address indexed tokenOut, ...)`. */
export const VAULT_SWAP_EVENT_TOPIC = '0x0874b2d545cb271cdbda4e093020c452328b24af12382ed62c4d00f5c26709db';

const DEFAULT_TRACE_CONCURRENCY = 5;
const DEFAULT_TRACE_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_RETRIES = 2;
const DEFAULT_RETRY_DELAY_MS = 500;
const UNSUPPORTED_RPC_COOLDOWN_MS = 60 * 60 * 1000;

const RATE_LIMIT_PATTERN = /rate limit|too many requests|429|quota|capacity|cu limit|compute units/i;
/** Direct user-facing Frontier routers (intentionally excludes AggregatorRouter / AggregatorBatchRouter). */
const FRONTIER_DIRECT_ROUTER_KEYS = ['Router', 'BatchRouter', 'BufferRouter', 'CompositeLiquidityRouter'] as const;

export function getFrontierDirectRouters(chain: Chain): Set<string> {
    const contracts = config[chain]?.contracts;
    const routers = new Set<string>();
    if (!contracts) return routers;
    for (const key of FRONTIER_DIRECT_ROUTER_KEYS) {
        const address = contracts[key];
        if (address) {
            routers.add(address.toLowerCase());
        }
    }
    return routers;
}

export interface CallTraceLog {
    address?: string;
    topics?: string[];
    data?: string;
    position?: string;
    index?: string;
}

export interface CallTraceFrame {
    type?: string;
    from?: string;
    to?: string;
    input?: string;
    error?: string;
    revertReason?: string;
    logs?: CallTraceLog[];
    calls?: CallTraceFrame[];
}

export interface TracedVaultSwap {
    callPath: string[];
    pool: string;
    tokenIn: string;
    tokenOut: string;
    traceLogIndex?: number;
}

export interface SwapCallPathTarget {
    id: string;
    tx: string;
    logIndex: number;
    poolId: string;
    tokenIn: string;
    tokenOut: string;
    txTo?: string | null;
    tokenSenders?: string[];
    txSwapCount?: number;
}

export type TraceTransactionFn = (txHash: string, signal?: AbortSignal) => Promise<CallTraceFrame | null>;

export interface SwapCallPathsOptions {
    traceTransaction?: TraceTransactionFn;
    aggregatorLookup?: AggregatorLookup;
    rpcUrl?: string;
    vaultAddress?: string;
    concurrency?: number;
    timeoutMs?: number;
    /** Optional hard deadline for the entire batch. Remaining txs are skipped when reached. */
    maxDurationMs?: number;
    maxRetries?: number;
    retryDelayMs?: number;
    /** Abort the remaining batch if rate-limit retries are exhausted (useful on live ingest). */
    abortOnRateLimit?: boolean;
    fetchImpl?: typeof fetch;
}

export interface SwapCallPathsResult {
    callPathsById: Map<string, string[]>;
    tracedTxs: number;
    failedTxs: number;
    abortedReason?: 'unsupported' | 'deadline' | 'rate_limited';
}

const unsupportedUntilByChain = new Map<Chain, number>();

export function resetSwapCallPathsCacheForTests(): void {
    unsupportedUntilByChain.clear();
}

class UnsupportedTraceMethodError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'UnsupportedTraceMethodError';
    }
}

class RateLimitTraceError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'RateLimitTraceError';
    }
}

class BatchDeadlineAbortError extends Error {
    constructor() {
        super('Swap callPath batch deadline exceeded');
        this.name = 'BatchDeadlineAbortError';
    }
}

function parseHexInt(value: string | undefined): number | undefined {
    if (!value) return undefined;
    const parsed = Number.parseInt(value, value.startsWith('0x') || value.startsWith('0X') ? 16 : 10);
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined;
}

function decodeTopicAddress(topic: string | undefined): string | null {
    if (!topic || !/^0x[0-9a-fA-F]{64}$/.test(topic)) {
        return null;
    }
    return `0x${topic.slice(-40).toLowerCase()}`;
}

function compactCallPath(stack: string[], vaultAddress: string): string[] {
    const seen = new Set<string>();
    const result: string[] = [];

    for (const raw of stack) {
        const address = raw.toLowerCase();
        if (!address || address === vaultAddress || seen.has(address)) {
            continue;
        }
        seen.add(address);
        result.push(address);
    }

    return result;
}

/**
 * Walks a Geth `callTracer` (`withLog: true`) tree in exact EVM log emission order and returns
 * the deduplicated ancestor `CALL` address stack (outer -> inner, excluding the Vault) for every
 * emitted Vault `Swap` log.
 *
 * Interleaving `frame.logs` with `frame.calls` via `log.position` (and sorting by `log.index`
 * when present) guarantees nested `beforeSwap` / `afterSwap` hook swaps stay aligned with
 * receipt `logIndex` order. `DELEGATECALL` frames are traversed without pushing their target
 * address so proxy/diamond routers stay attributed cleanly; `STATICCALL` and reverted subtrees
 * are skipped.
 */
export function extractVaultSwapCallPaths(
    rootFrame: CallTraceFrame | null | undefined,
    vaultAddress: string,
): TracedVaultSwap[] {
    if (!rootFrame || !vaultAddress) {
        return [];
    }

    const vault = vaultAddress.toLowerCase();
    const results: TracedVaultSwap[] = [];

    const walk = (frame: CallTraceFrame | null | undefined, stack: string[]) => {
        if (!frame || frame.error || frame.revertReason) {
            return;
        }

        const callType = (frame.type ?? 'CALL').toUpperCase();
        if (callType === 'STATICCALL') {
            return;
        }

        const to = frame.to?.toLowerCase();
        const nextStack = callType === 'DELEGATECALL' ? stack : to && to !== vault ? [...stack, to] : stack;
        const calls = Array.isArray(frame.calls) ? frame.calls : [];
        const logs = Array.isArray(frame.logs) ? frame.logs : [];

        // Bucket Vault Swap logs emitted in this frame by their child-call `position`.
        const swapLogsByPosition = new Map<number, TracedVaultSwap[]>();
        for (const log of logs) {
            if (log.address?.toLowerCase() !== vault) continue;
            if (!Array.isArray(log.topics) || log.topics.length < 4) continue;
            if (log.topics[0]?.toLowerCase() !== VAULT_SWAP_EVENT_TOPIC) continue;

            const pool = decodeTopicAddress(log.topics[1]);
            const tokenIn = decodeTopicAddress(log.topics[2]);
            const tokenOut = decodeTopicAddress(log.topics[3]);
            if (!pool || !tokenIn || !tokenOut) continue;

            const rawPos = parseHexInt(log.position) ?? calls.length;
            const pos = Math.max(0, Math.min(rawPos, calls.length));
            const bucket = swapLogsByPosition.get(pos) ?? [];
            bucket.push({
                callPath: compactCallPath(nextStack, vault),
                pool,
                tokenIn,
                tokenOut,
                traceLogIndex: parseHexInt(log.index),
            });
            swapLogsByPosition.set(pos, bucket);
        }

        for (let i = 0; i <= calls.length; i++) {
            const emittedBeforeCall = swapLogsByPosition.get(i);
            if (emittedBeforeCall) {
                results.push(...emittedBeforeCall);
            }
            if (i < calls.length) {
                walk(calls[i], nextStack);
            }
        }
    };

    walk(rootFrame, []);

    if (results.length > 1 && results.every((entry) => entry.traceLogIndex !== undefined)) {
        results.sort((a, b) => a.traceLogIndex! - b.traceLogIndex!);
    }

    return results;
}

function makeSwapTripleKey(pool: string, tokenIn: string, tokenOut: string): string {
    return `${pool.toLowerCase()}:${tokenIn.toLowerCase()}:${tokenOut.toLowerCase()}`;
}

/**
 * Matches traced Vault `Swap` log call paths (in EVM emission order) to a transaction's
 * `Swap` events (sorted by receipt `logIndex`). Returns `swap.id -> callPath`, omitting any
 * swap where attribution would be ambiguous.
 */
export function matchTxSwapCallPaths(
    txSwaps: SwapCallPathTarget[],
    tracedSwaps: TracedVaultSwap[],
): Map<string, string[]> {
    const matched = new Map<string, string[]>();
    if (txSwaps.length === 0 || tracedSwaps.length === 0) {
        return matched;
    }

    const sortedSwaps = [...txSwaps].sort((a, b) => a.logIndex - b.logIndex);

    if (tracedSwaps.length === sortedSwaps.length) {
        const allMatch = sortedSwaps.every((swap, idx) => {
            const traced = tracedSwaps[idx];
            return (
                makeSwapTripleKey(traced.pool, traced.tokenIn, traced.tokenOut) ===
                makeSwapTripleKey(swap.poolId, swap.tokenIn, swap.tokenOut)
            );
        });

        if (allMatch) {
            for (let i = 0; i < sortedSwaps.length; i++) {
                const callPath = tracedSwaps[i].callPath;
                if (callPath.length > 0) {
                    matched.set(sortedSwaps[i].id, callPath);
                }
            }
            return matched;
        }
    }

    // Subset fallback (e.g. pagination split): match by (pool, tokenIn, tokenOut) only when unambiguous.
    const tracedByKey = _.groupBy(tracedSwaps, (entry) => makeSwapTripleKey(entry.pool, entry.tokenIn, entry.tokenOut));
    const swapsByKey = _.groupBy(sortedSwaps, (swap) => makeSwapTripleKey(swap.poolId, swap.tokenIn, swap.tokenOut));

    for (const [key, swapsForKey] of Object.entries(swapsByKey)) {
        const tracedForKey = tracedByKey[key];
        if (!tracedForKey || tracedForKey.length === 0) continue;

        if (tracedForKey.length === swapsForKey.length) {
            for (let i = 0; i < swapsForKey.length; i++) {
                if (tracedForKey[i].callPath.length > 0) {
                    matched.set(swapsForKey[i].id, tracedForKey[i].callPath);
                }
            }
            continue;
        }

        const uniquePaths = new Set(tracedForKey.map((entry) => JSON.stringify(entry.callPath)));
        if (uniquePaths.size === 1 && tracedForKey[0].callPath.length > 0) {
            for (const swap of swapsForKey) {
                matched.set(swap.id, tracedForKey[0].callPath);
            }
        }
    }

    return matched;
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
    if (ms <= 0) return Promise.resolve();
    if (signal?.aborted) return Promise.reject(new BatchDeadlineAbortError());

    return new Promise<void>((resolve, reject) => {
        const onAbort = () => {
            clearTimeout(timer);
            reject(new BatchDeadlineAbortError());
        };
        const timer = setTimeout(() => {
            signal?.removeEventListener('abort', onAbort);
            resolve();
        }, ms);
        signal?.addEventListener('abort', onAbort, { once: true });
    });
}

function readJsonAbortable<T>(response: Response, signal: AbortSignal): Promise<T> {
    if (signal.aborted) {
        void response.body?.cancel().catch(() => undefined);
        return Promise.reject(new DOMException('The operation was aborted.', 'AbortError'));
    }

    return new Promise<T>((resolve, reject) => {
        const onAbort = () => {
            void response.body?.cancel().catch(() => undefined);
            reject(new DOMException('The operation was aborted.', 'AbortError'));
        };
        signal.addEventListener('abort', onAbort, { once: true });
        response.json().then(
            (value) => {
                signal.removeEventListener('abort', onAbort);
                resolve(value as T);
            },
            (err) => {
                signal.removeEventListener('abort', onAbort);
                reject(err);
            },
        );
    });
}

function createRpcCallTracer(
    rpcUrl: string,
    timeoutMs: number,
    maxRetries: number,
    retryDelayMs: number,
    fetchImpl: typeof fetch,
): TraceTransactionFn {
    return async (txHash: string, batchSignal?: AbortSignal): Promise<CallTraceFrame | null> => {
        for (let attempt = 0; attempt <= maxRetries; attempt++) {
            if (batchSignal?.aborted) {
                throw new BatchDeadlineAbortError();
            }

            const requestController = new AbortController();
            const onBatchAbort = () => requestController.abort();
            batchSignal?.addEventListener('abort', onBatchAbort, { once: true });
            const timeoutHandle = setTimeout(() => requestController.abort(), timeoutMs);

            let shouldRetryRateLimit = false;
            let payload:
                | {
                      result?: CallTraceFrame | null;
                      error?: { code?: number; message?: string };
                  }
                | undefined;

            try {
                const response = await fetchImpl(rpcUrl, {
                    method: 'POST',
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify({
                        jsonrpc: '2.0',
                        id: 1,
                        method: 'debug_traceTransaction',
                        params: [txHash, { tracer: 'callTracer', tracerConfig: { withLog: true } }],
                    }),
                    signal: requestController.signal,
                });

                if (response.status === 405) {
                    void response.body?.cancel().catch(() => undefined);
                    throw new UnsupportedTraceMethodError(`HTTP ${response.status} ${response.statusText}`);
                }

                if (response.status === 429) {
                    void response.body?.cancel().catch(() => undefined);
                    if (attempt < maxRetries) {
                        shouldRetryRateLimit = true;
                    } else {
                        throw new RateLimitTraceError(`HTTP 429 ${response.statusText}`);
                    }
                } else if (!response.ok) {
                    void response.body?.cancel().catch(() => undefined);
                    throw new Error(`HTTP ${response.status} ${response.statusText}`);
                } else {
                    payload = await readJsonAbortable<{
                        result?: CallTraceFrame | null;
                        error?: { code?: number; message?: string };
                    }>(response, requestController.signal);
                }
            } catch (err) {
                if (batchSignal?.aborted) {
                    throw new BatchDeadlineAbortError();
                }
                throw err;
            } finally {
                clearTimeout(timeoutHandle);
                batchSignal?.removeEventListener('abort', onBatchAbort);
            }

            if (shouldRetryRateLimit) {
                await sleepAbortable(retryDelayMs * 2 ** attempt, batchSignal);
                continue;
            }

            if (payload?.error) {
                const code = payload.error.code;
                const message = payload.error.message ?? 'Unknown JSON-RPC error';
                if (code === -32601) {
                    throw new UnsupportedTraceMethodError(`RPC ${code}: ${message}`);
                }
                if (code === -32005 || RATE_LIMIT_PATTERN.test(message)) {
                    if (attempt < maxRetries) {
                        await sleepAbortable(retryDelayMs * 2 ** attempt, batchSignal);
                        continue;
                    }
                    throw new RateLimitTraceError(`RPC ${code ?? 'error'}: ${message}`);
                }
                throw new Error(`RPC ${code ?? 'error'}: ${message}`);
            }

            return payload?.result ?? null;
        }

        return null;
    };
}

/**
 * Traces unique swap transactions via `debug_traceTransaction` (`callTracer`, `withLog: true`)
 * and returns per-swap `callPath`s plus batch execution metrics. Never throws on RPC failures
 * so swap ingestion remains resilient.
 */
export async function fetchSwapCallPaths(
    swaps: SwapCallPathTarget[],
    chain: Chain,
    options: SwapCallPathsOptions = {},
): Promise<SwapCallPathsResult> {
    const callPathsById = new Map<string, string[]>();
    if (swaps.length === 0) {
        return { callPathsById, tracedTxs: 0, failedTxs: 0 };
    }

    const networkConfig = config[chain];
    const vaultAddress = options.vaultAddress ?? networkConfig?.contracts?.Vault;
    if (!vaultAddress) {
        return { callPathsById, tracedTxs: 0, failedTxs: 0 };
    }

    let tracer = options.traceTransaction;
    if (!tracer) {
        const cooldownUntil = unsupportedUntilByChain.get(chain) ?? 0;
        if (Date.now() < cooldownUntil) {
            return { callPathsById, tracedTxs: 0, failedTxs: 0, abortedReason: 'unsupported' };
        }

        const rpcUrl = options.rpcUrl ?? networkConfig?.rpcUrl;
        if (!rpcUrl) {
            return { callPathsById, tracedTxs: 0, failedTxs: 0 };
        }
        tracer = createRpcCallTracer(
            rpcUrl,
            options.timeoutMs ?? DEFAULT_TRACE_TIMEOUT_MS,
            options.maxRetries ?? DEFAULT_MAX_RETRIES,
            options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS,
            options.fetchImpl ?? fetch,
        );
    }

    const directRouters = getFrontierDirectRouters(chain);
    const swapsByTx = _.groupBy(
        swaps.filter((swap) => Boolean(swap.tx)),
        (swap) => swap.tx.toLowerCase(),
    );
    let txEntries = Object.entries(swapsByTx).filter(([, txSwaps]) => {
        const txTo = txSwaps.find((swap) => Boolean(swap.txTo))?.txTo?.toLowerCase();
        return !(txTo && directRouters.has(txTo));
    });
    if (txEntries.length === 0) {
        return { callPathsById, tracedTxs: 0, failedTxs: 0 };
    }

    const hasDirectAggregatorCandidate = txEntries.some(
        ([, txSwaps]) =>
            txSwaps.length === 1 &&
            (txSwaps[0].txSwapCount ?? 1) === 1 &&
            Boolean(txSwaps[0].txTo) &&
            (txSwaps[0].tokenSenders?.length ?? 0) > 0,
    );
    if (hasDirectAggregatorCandidate) {
        const lookup = options.aggregatorLookup ?? (options.traceTransaction ? undefined : await getAggregatorLookup());
        if (lookup && lookup.size > 0) {
            txEntries = txEntries.filter(([, txSwaps]) => {
                if (txSwaps.length !== 1 || (txSwaps[0].txSwapCount ?? 1) !== 1) {
                    return true;
                }
                return !isDirectSingleAggregatorTx(chain, txSwaps[0].txTo, txSwaps[0].tokenSenders, lookup);
            });
        }
    }
    if (txEntries.length === 0) {
        return { callPathsById, tracedTxs: 0, failedTxs: 0 };
    }

    const batchController = options.maxDurationMs ? new AbortController() : undefined;
    const deadlineTimer =
        batchController && options.maxDurationMs
            ? setTimeout(() => batchController.abort(), options.maxDurationMs)
            : undefined;

    const concurrency = Math.max(1, Math.min(options.concurrency ?? DEFAULT_TRACE_CONCURRENCY, txEntries.length));
    let cursor = 0;
    let tracedTxs = 0;
    let failedTxs = 0;
    let abortedReason: SwapCallPathsResult['abortedReason'];
    let sampleFailure: { txHash: string; reason: string } | undefined;

    const worker = async () => {
        while (cursor < txEntries.length && !abortedReason) {
            if (batchController?.signal.aborted) {
                abortedReason = 'deadline';
                return;
            }
            const idx = cursor++;
            const [txHash, txSwaps] = txEntries[idx];
            try {
                const rootFrame = await tracer(txHash, batchController?.signal);
                tracedTxs++;
                const tracedSwaps = extractVaultSwapCallPaths(rootFrame, vaultAddress);
                const matched = matchTxSwapCallPaths(txSwaps, tracedSwaps);
                for (const [swapId, callPath] of matched.entries()) {
                    callPathsById.set(swapId, callPath);
                }
            } catch (err) {
                if (err instanceof BatchDeadlineAbortError || batchController?.signal.aborted) {
                    abortedReason = 'deadline';
                    return;
                }
                if (err instanceof UnsupportedTraceMethodError) {
                    if (!options.traceTransaction) {
                        unsupportedUntilByChain.set(chain, Date.now() + UNSUPPORTED_RPC_COOLDOWN_MS);
                    }
                    if (!abortedReason) {
                        abortedReason = 'unsupported';
                        // rpcUrl carries the RPC API key, so keep it out of logs.
                        logger.warn('debug_traceTransaction unavailable on RPC; skipping swap callPath enrichment', {
                            chain,
                            cooldownMinutes: UNSUPPORTED_RPC_COOLDOWN_MS / 60_000,
                            reason: err.message,
                        });
                    }
                    return;
                }
                failedTxs++;
                const reason = err instanceof Error ? err.message : String(err);
                if (!sampleFailure) {
                    sampleFailure = { txHash, reason };
                }
                if (err instanceof RateLimitTraceError && options.abortOnRateLimit) {
                    if (!abortedReason) {
                        abortedReason = 'rate_limited';
                        logger.warn('Swap callPath enrichment rate-limited; aborting remaining traces in batch', {
                            chain,
                            tracedTxs,
                            totalTxs: txEntries.length,
                            reason,
                        });
                    }
                    return;
                }
            }
        }
    };

    try {
        await Promise.all(Array.from({ length: concurrency }, () => worker()));
    } finally {
        if (deadlineTimer) {
            clearTimeout(deadlineTimer);
        }
    }

    if (abortedReason === 'deadline') {
        logger.warn('Swap callPath enrichment hit batch deadline; storing swaps with partial attribution', {
            chain,
            tracedTxs,
            totalTxs: txEntries.length,
            maxDurationMs: options.maxDurationMs,
        });
    } else if (failedTxs > 0 && abortedReason !== 'rate_limited') {
        logger.warn('Failed to trace some swap transactions; falling back to subgraph attribution', {
            chain,
            failedTxs,
            totalTxs: txEntries.length,
            sampleTxHash: sampleFailure?.txHash,
            sampleReason: sampleFailure?.reason,
        });
    }

    return { callPathsById, tracedTxs, failedTxs, abortedReason };
}

/**
 * Enriches `SwapEvent` records with per-swap `payload.callPath` extracted from RPC call traces.
 */
export async function enrichSwapsWithCallPaths(
    swaps: SwapEvent[],
    chain: Chain,
    options: SwapCallPathsOptions = {},
): Promise<SwapEvent[]> {
    if (swaps.length === 0) {
        return swaps;
    }

    const targets: SwapCallPathTarget[] = swaps.map((swap) => ({
        id: swap.id,
        tx: swap.tx,
        logIndex: swap.logIndex,
        poolId: swap.poolId,
        tokenIn: swap.payload.tokenIn.address,
        tokenOut: swap.payload.tokenOut.address,
        txTo: swap.payload.txTo,
        tokenSenders: swap.payload.tokenSenders,
        txSwapCount: swap.payload.txSwapCount,
    }));

    const { callPathsById } = await fetchSwapCallPaths(targets, chain, options);
    if (callPathsById.size === 0) {
        return swaps;
    }

    return swaps.map((swap) => {
        const callPath = callPathsById.get(swap.id);
        if (!callPath || callPath.length === 0) {
            return swap;
        }
        return {
            ...swap,
            payload: Object.assign({}, swap.payload, { callPath }),
        };
    });
}
