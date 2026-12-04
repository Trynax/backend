import { Chain } from '@prisma/client';
import config from '../../../config';
import { SwapEvent } from '../../../prisma/prisma-types';
import { logger } from '../../common/logger';

/** Selector for `Vault.swap(VaultSwapParams)`. */
export const VAULT_SWAP_SELECTOR = '0x2bfb780c';

const DEFAULT_TRACE_CONCURRENCY = 5;
const DEFAULT_TRACE_TIMEOUT_MS = 10_000;
const UNSUPPORTED_TRACE_PATTERN = /method not found|not supported|not enabled|not allowed|forbidden|disabled/i;

export interface CallTraceFrame {
    type?: string;
    from?: string;
    to?: string;
    input?: string;
    error?: string;
    revertReason?: string;
    calls?: CallTraceFrame[];
}

export interface TracedVaultSwap {
    callPath: string[];
    pool?: string;
    tokenIn?: string;
    tokenOut?: string;
}

export interface SwapCallPathTarget {
    id: string;
    tx: string;
    logIndex: number;
    poolId: string;
    tokenIn: string;
    tokenOut: string;
}

export type TraceTransactionFn = (txHash: string) => Promise<CallTraceFrame | null>;

export interface SwapCallPathsOptions {
    traceTransaction?: TraceTransactionFn;
    rpcUrl?: string;
    vaultAddress?: string;
    concurrency?: number;
    timeoutMs?: number;
    fetchImpl?: typeof fetch;
}

class UnsupportedTraceMethodError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'UnsupportedTraceMethodError';
    }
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
 * Decodes `(pool, tokenIn, tokenOut)` from `Vault.swap(VaultSwapParams)` calldata.
 * `VaultSwapParams` is ABI-encoded as a dynamic tuple starting at the offset in word 0,
 * followed by `(uint8 kind, address pool, address tokenIn, address tokenOut, ...)`.
 */
export function decodeVaultSwapParams(
    input: string | undefined,
): { pool: string; tokenIn: string; tokenOut: string } | null {
    if (!input) return null;
    const normalized = input.toLowerCase();
    if (!normalized.startsWith(VAULT_SWAP_SELECTOR)) return null;

    const argsHex = normalized.slice(VAULT_SWAP_SELECTOR.length);
    if (argsHex.length < 64) return null;

    let offsetBytes: number;
    try {
        const offsetBigInt = BigInt(`0x${argsHex.slice(0, 64)}`);
        if (offsetBigInt > BigInt(Number.MAX_SAFE_INTEGER)) return null;
        offsetBytes = Number(offsetBigInt);
    } catch {
        return null;
    }

    const tupleStart = offsetBytes * 2;
    // Need 4 words inside the tuple: kind, pool, tokenIn, tokenOut.
    if (argsHex.length < tupleStart + 256) return null;

    const poolWord = argsHex.slice(tupleStart + 64, tupleStart + 128);
    const tokenInWord = argsHex.slice(tupleStart + 128, tupleStart + 192);
    const tokenOutWord = argsHex.slice(tupleStart + 192, tupleStart + 256);

    return {
        pool: `0x${poolWord.slice(24)}`,
        tokenIn: `0x${tokenInWord.slice(24)}`,
        tokenOut: `0x${tokenOutWord.slice(24)}`,
    };
}

/**
 * Walks a Geth `callTracer` tree in DFS pre-order and returns the ordered, deduplicated
 * ancestor `CALL` address stack (outer -> inner, excluding the Vault itself) for every
 * non-reverted `Vault.swap(...)` invocation.
 *
 * `DELEGATECALL` frames are traversed so calls made through proxies/diamonds (e.g. LI.FI,
 * Dirol) are followed, without pushing the implementation/facet address onto the stack.
 * `STATICCALL` and reverted subtrees are skipped.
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
        const input = frame.input?.toLowerCase() ?? '';

        if (callType === 'DELEGATECALL') {
            if (Array.isArray(frame.calls)) {
                for (const child of frame.calls) {
                    walk(child, stack);
                }
            }
            return;
        }

        if (to === vault && input.startsWith(VAULT_SWAP_SELECTOR)) {
            const decoded = decodeVaultSwapParams(input);
            results.push({
                callPath: compactCallPath(stack, vault),
                ...(decoded ?? {}),
            });
            if (Array.isArray(frame.calls)) {
                for (const child of frame.calls) {
                    walk(child, stack);
                }
            }
            return;
        }

        const nextStack = to && to !== vault ? [...stack, to] : stack;
        if (Array.isArray(frame.calls)) {
            for (const child of frame.calls) {
                walk(child, nextStack);
            }
        }
    };

    walk(rootFrame, []);
    return results;
}

function makeSwapTripleKey(pool: string, tokenIn: string, tokenOut: string): string {
    return `${pool.toLowerCase()}:${tokenIn.toLowerCase()}:${tokenOut.toLowerCase()}`;
}

/**
 * Matches traced `Vault.swap` call paths to a transaction's `Swap` events (sorted by `logIndex`).
 * Returns a map of `swap.id -> callPath`, omitting any swap where attribution would be ambiguous.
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
        const allCompatible = sortedSwaps.every((swap, idx) => {
            const traced = tracedSwaps[idx];
            if (!traced.pool || !traced.tokenIn || !traced.tokenOut) {
                return true;
            }
            return (
                makeSwapTripleKey(traced.pool, traced.tokenIn, traced.tokenOut) ===
                makeSwapTripleKey(swap.poolId, swap.tokenIn, swap.tokenOut)
            );
        });

        if (allCompatible) {
            for (let i = 0; i < sortedSwaps.length; i++) {
                const callPath = tracedSwaps[i].callPath;
                if (callPath.length > 0) {
                    matched.set(sortedSwaps[i].id, callPath);
                }
            }
            return matched;
        }
    }

    // Fallback when counts differ (e.g. pagination split) or hooks reordered events:
    // match by (pool, tokenIn, tokenOut) only when unambiguous.
    const tracedByKey = new Map<string, TracedVaultSwap[]>();
    for (const traced of tracedSwaps) {
        if (!traced.pool || !traced.tokenIn || !traced.tokenOut) continue;
        const key = makeSwapTripleKey(traced.pool, traced.tokenIn, traced.tokenOut);
        const list = tracedByKey.get(key) ?? [];
        list.push(traced);
        tracedByKey.set(key, list);
    }

    const swapsByKey = new Map<string, SwapCallPathTarget[]>();
    for (const swap of sortedSwaps) {
        const key = makeSwapTripleKey(swap.poolId, swap.tokenIn, swap.tokenOut);
        const list = swapsByKey.get(key) ?? [];
        list.push(swap);
        swapsByKey.set(key, list);
    }

    for (const [key, swapsForKey] of swapsByKey.entries()) {
        const tracedForKey = tracedByKey.get(key);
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

function createRpcCallTracer(rpcUrl: string, timeoutMs: number, fetchImpl: typeof fetch): TraceTransactionFn {
    return async (txHash: string): Promise<CallTraceFrame | null> => {
        const response = await fetchImpl(rpcUrl, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                jsonrpc: '2.0',
                id: 1,
                method: 'debug_traceTransaction',
                params: [txHash, { tracer: 'callTracer' }],
            }),
            signal: AbortSignal.timeout(timeoutMs),
        });

        if (response.status === 403 || response.status === 405) {
            throw new UnsupportedTraceMethodError(`HTTP ${response.status} ${response.statusText}`);
        }
        if (!response.ok) {
            throw new Error(`HTTP ${response.status} ${response.statusText}`);
        }

        const payload = (await response.json()) as {
            result?: CallTraceFrame | null;
            error?: { code?: number; message?: string };
        };

        if (payload.error) {
            const code = payload.error.code;
            const message = payload.error.message ?? 'Unknown JSON-RPC error';
            if (code === -32601 || UNSUPPORTED_TRACE_PATTERN.test(message)) {
                throw new UnsupportedTraceMethodError(`RPC ${code ?? 'error'}: ${message}`);
            }
            throw new Error(`RPC ${code ?? 'error'}: ${message}`);
        }

        return payload.result ?? null;
    };
}

/**
 * Traces unique swap transactions via `debug_traceTransaction` (`callTracer`) and returns
 * a map of `swap.id -> callPath`. Never throws on RPC failures so swap sync stays resilient.
 */
export async function fetchSwapCallPathsBySwapId(
    swaps: SwapCallPathTarget[],
    chain: Chain,
    options: SwapCallPathsOptions = {},
): Promise<Map<string, string[]>> {
    const result = new Map<string, string[]>();
    if (swaps.length === 0) {
        return result;
    }

    const networkConfig = config[chain];
    const vaultAddress = options.vaultAddress ?? networkConfig?.contracts?.Vault;
    if (!vaultAddress) {
        return result;
    }

    let tracer = options.traceTransaction;
    if (!tracer) {
        const rpcUrl = options.rpcUrl ?? networkConfig?.rpcUrl;
        if (!rpcUrl) {
            return result;
        }
        tracer = createRpcCallTracer(rpcUrl, options.timeoutMs ?? DEFAULT_TRACE_TIMEOUT_MS, options.fetchImpl ?? fetch);
    }

    const swapsByTx = new Map<string, SwapCallPathTarget[]>();
    for (const swap of swaps) {
        if (!swap.tx) continue;
        const txKey = swap.tx.toLowerCase();
        const list = swapsByTx.get(txKey) ?? [];
        list.push(swap);
        swapsByTx.set(txKey, list);
    }

    const txEntries = [...swapsByTx.entries()];
    const concurrency = Math.max(1, Math.min(options.concurrency ?? DEFAULT_TRACE_CONCURRENCY, txEntries.length));
    let cursor = 0;
    let unsupportedAborted = false;

    const worker = async () => {
        while (cursor < txEntries.length && !unsupportedAborted) {
            const idx = cursor++;
            const [txHash, txSwaps] = txEntries[idx];
            try {
                const rootFrame = await tracer(txHash);
                const tracedSwaps = extractVaultSwapCallPaths(rootFrame, vaultAddress);
                const matched = matchTxSwapCallPaths(txSwaps, tracedSwaps);
                for (const [swapId, callPath] of matched.entries()) {
                    result.set(swapId, callPath);
                }
            } catch (err) {
                if (err instanceof UnsupportedTraceMethodError) {
                    if (!unsupportedAborted) {
                        unsupportedAborted = true;
                        // rpcUrl carries the RPC API key, so keep it out of logs.
                        logger.warn('debug_traceTransaction unavailable on RPC; skipping swap callPath enrichment', {
                            chain,
                            reason: err.message,
                        });
                    }
                    return;
                }
                logger.warn('Failed to trace swap transaction; falling back to subgraph attribution', {
                    chain,
                    txHash,
                    reason: err instanceof Error ? err.message : String(err),
                });
            }
        }
    };

    await Promise.all(Array.from({ length: concurrency }, () => worker()));
    return result;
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
    }));

    const callPathsById = await fetchSwapCallPathsBySwapId(targets, chain, options);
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
