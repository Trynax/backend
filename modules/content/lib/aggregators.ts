import { Chain } from '@prisma/client';
import { chainToChainId } from '../../../config/chain-id-to-chain';
import { contentSources } from '../../../config/content-sources';
import { logger } from '../../common/logger';

const AGGREGATORS_TTL_MS = 5 * 60 * 1000;
const AGGREGATORS_FAILURE_COOLDOWN_MS = 30 * 1000;
const AGGREGATORS_FETCH_TIMEOUT_MS = 5_000;
const AGGREGATORS_LOGO_BASE_URL = contentSources.aggregators.replace(/\/index\.json$/, '/images');

export interface AggregatorMetadataEntry {
    id: string;
    name: string;
    logo: string;
    url?: string;
    addresses: Record<string, string[]>;
}

export interface ResolvedAggregator {
    id: string;
    name: string;
    logoUrl: string;
    url: string | null;
}

export type AggregatorLookup = Map<string, ResolvedAggregator>;

let cachedState: { lookup: AggregatorLookup; expiresAt: number } | null = null;
let inFlightFetch: Promise<AggregatorLookup> | null = null;
let failureCooldownUntil = 0;

function makeKey(chainId: string, address: string): string {
    return `${chainId}:${address.toLowerCase()}`;
}

/** Builds a `${chainId}:${address}` lookup map from `aggregators/index.json` entries. */
export function buildAggregatorLookup(entries: AggregatorMetadataEntry[]): AggregatorLookup {
    const lookup: AggregatorLookup = new Map();

    for (const entry of entries) {
        if (!entry || !entry.id || !entry.name || !entry.logo || !entry.addresses) {
            continue;
        }
        const resolved: ResolvedAggregator = {
            id: entry.id,
            name: entry.name,
            logoUrl: `${AGGREGATORS_LOGO_BASE_URL}/${entry.logo}`,
            url: entry.url ?? null,
        };
        for (const [chainId, addresses] of Object.entries(entry.addresses)) {
            if (!Array.isArray(addresses)) continue;
            for (const address of addresses) {
                if (typeof address === 'string' && address.length > 0) {
                    lookup.set(makeKey(chainId, address), resolved);
                }
            }
        }
    }

    return lookup;
}

/**
 * Loads and caches the aggregator lookup map from GitHub metadata.
 * Coalesces concurrent refreshes and falls back to stale cache (or empty map on cold failure)
 * so swap queries never fail due to metadata fetch errors.
 */
export async function getAggregatorLookup(fetchImpl: typeof fetch = fetch): Promise<AggregatorLookup> {
    const now = Date.now();
    if (cachedState && now < cachedState.expiresAt) {
        return cachedState.lookup;
    }

    if (now < failureCooldownUntil) {
        return cachedState?.lookup ?? new Map();
    }

    if (inFlightFetch) {
        return inFlightFetch;
    }

    inFlightFetch = (async () => {
        try {
            const response = await fetchImpl(contentSources.aggregators, {
                signal: AbortSignal.timeout(AGGREGATORS_FETCH_TIMEOUT_MS),
            });
            if (!response.ok) {
                throw new Error(`HTTP ${response.status} ${response.statusText}`);
            }

            const data = (await response.json()) as unknown;
            if (!Array.isArray(data)) {
                throw new Error('Aggregators metadata response is not an array');
            }

            const lookup = buildAggregatorLookup(data as AggregatorMetadataEntry[]);
            cachedState = {
                lookup,
                expiresAt: Date.now() + AGGREGATORS_TTL_MS,
            };
            failureCooldownUntil = 0;
            return lookup;
        } catch (err) {
            failureCooldownUntil = Date.now() + AGGREGATORS_FAILURE_COOLDOWN_MS;
            logger.warn('Failed to fetch aggregators metadata; serving fallback lookup', {
                hasStaleCache: cachedState !== null,
                err,
            });
            return cachedState?.lookup ?? new Map();
        } finally {
            inFlightFetch = null;
        }
    })();

    return inFlightFetch;
}

export interface SwapAttributionInput {
    callPath?: string[];
    txTo?: string | null;
    tokenSenders?: string[];
    txSwapCount?: number;
}

export function hasSwapAttribution(attribution: SwapAttributionInput): boolean {
    return (
        (attribution.callPath?.length ?? 0) > 0 ||
        Boolean(attribution.txTo) ||
        (attribution.txSwapCount === 1 && (attribution.tokenSenders?.length ?? 0) > 0)
    );
}

/**
 * Returns true when `txTo` and every non-empty `tokenSender` resolve to the exact same
 * aggregator `id` on `chain` (e.g. `1inch Router` + `1inch Executor`). Used to skip redundant
 * RPC call traces on direct single-swap aggregator transactions while still tracing whenever
 * any sender is unknown or belongs to a different aggregator.
 */
export function isDirectSingleAggregatorTx(
    chain: Chain,
    txTo: string | null | undefined,
    tokenSenders: string[] | undefined,
    lookup: AggregatorLookup,
): boolean {
    if (!txTo || !tokenSenders || tokenSenders.length === 0 || lookup.size === 0) {
        return false;
    }

    const chainId = chainToChainId[chain];
    if (!chainId) {
        return false;
    }

    const txToMatch = lookup.get(makeKey(chainId, txTo));
    if (!txToMatch) {
        return false;
    }

    const normalizedSenders = tokenSenders.filter(Boolean);
    if (normalizedSenders.length === 0) {
        return false;
    }

    return normalizedSenders.every((sender) => lookup.get(makeKey(chainId, sender))?.id === txToMatch.id);
}

/**
 * Resolves all distinct aggregators involved in a swap, ordered from outermost router/settlement
 * contract to innermost vault executor.
 *
 * When a per-swap `callPath` from an RPC call trace is present, only addresses on that exact
 * call stack are matched (preventing sibling-branch contamination in batch settlements such as CoW).
 *
 * When `callPath` is absent:
 * - Receipt-wide `tokenSenders` is only consulted when `txSwapCount === 1` (known single-swap
 *   transaction), returning `[txTo, senderMatch]` deduplicated by aggregator `id`.
 * - When `txSwapCount !== 1` (known multi-swap transaction or legacy row with unknown count),
 *   only the recognized transaction recipient (`txTo`) match is returned so sibling branches
 *   cannot leak across swaps.
 */
export function resolveSwapAggregators(
    chain: Chain,
    attribution: SwapAttributionInput,
    lookup: AggregatorLookup,
): ResolvedAggregator[] {
    if (lookup.size === 0) {
        return [];
    }

    const chainId = chainToChainId[chain];
    if (!chainId) {
        return [];
    }

    if (attribution.callPath && attribution.callPath.length > 0) {
        const resolved: ResolvedAggregator[] = [];
        const seenIds = new Set<string>();

        for (const address of attribution.callPath) {
            if (!address) continue;
            const match = lookup.get(makeKey(chainId, address));
            if (match && !seenIds.has(match.id)) {
                seenIds.add(match.id);
                resolved.push(match);
            }
        }

        return resolved;
    }

    const txToMatch = attribution.txTo ? (lookup.get(makeKey(chainId, attribution.txTo)) ?? null) : null;

    if (attribution.txSwapCount !== 1) {
        return txToMatch ? [txToMatch] : [];
    }

    const distinctSenderMatches: ResolvedAggregator[] = [];
    const seenSenderIds = new Set<string>(txToMatch ? [txToMatch.id] : []);

    for (const sender of attribution.tokenSenders ?? []) {
        if (!sender) continue;
        const match = lookup.get(makeKey(chainId, sender));
        if (match && !seenSenderIds.has(match.id)) {
            seenSenderIds.add(match.id);
            distinctSenderMatches.push(match);
        }
    }

    if (distinctSenderMatches.length === 1) {
        return txToMatch ? [txToMatch, distinctSenderMatches[0]] : [distinctSenderMatches[0]];
    }

    return txToMatch ? [txToMatch] : [];
}

export function resetAggregatorCacheForTests(): void {
    cachedState = null;
    inFlightFetch = null;
    failureCooldownUntil = 0;
}
