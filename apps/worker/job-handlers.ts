import { Express } from 'express';
import { Chain, PrismaClient } from '@prisma/client';
import murmurhash from 'murmurhash';
import { tokenService } from '../../modules/token/token.service';
import { PricingService } from '../../modules/pricing/pricing-service';
import { chainIdToChain } from '../../config/chain-id-to-chain';
import { SnapshotsController, PoolController, EventController, TokenYieldsController } from '../../modules/controllers';
import { updateVolumeAndFees } from '../../modules/actions/pool/update-volume-and-fees';
import {
    backfillEventPricesAfterPriceUpdate,
    snapshotPricedTokens,
} from '../../modules/actions/pool/backfill-event-prices';
import { TokenController } from '../../modules/controllers/token-controller';
import config from '../../config';
import { AprsController } from '../../modules/controllers/aprs-controller';
import { ContentController } from '../../modules/content/content-controller';
import { UserBalancesController } from '../../modules/user/user-balances-controller';
import { env } from '../env';
import { logger, redactSecrets, stackFrames } from '../../modules/common/logger';
import { withDefaultConnectionParams } from '../../prisma/prisma-client';

export type JobHandler = (chain: Chain) => Promise<unknown>;

export interface JobOutcome {
    job: string;
    status: 'done' | 'failed' | 'skipped';
    durationSeconds?: number;
    error?: string;
    reason?: string;
}

/** A job outcome plus the failure value, which is logged via logger.error but not sent back to the scheduler. */
type JobResult = JobOutcome & { err?: unknown };

function errorFields(error: unknown, prefix?: string): Pick<JobResult, 'error' | 'err'> {
    const message = error instanceof Error ? error.message : String(error);
    const fullMessage = prefix ? `${prefix}: ${message}` : message;
    if (!prefix) {
        return { error: fullMessage, err: error };
    }
    const wrapped = new Error(fullMessage);
    if (error instanceof Error) {
        const frames = stackFrames(error);
        wrapped.stack = frames ? `Error: ${fullMessage}\n${frames}` : undefined;
    } else {
        wrapped.stack = undefined;
    }
    return { error: fullMessage, err: wrapped };
}

export const DEFAULT_JOB_TIMEOUT_MS = 10 * 60_000;
export const DEFAULT_DONE_LOG_INTERVAL_MS = 10 * 60_000;
export const SLOW_JOB_LOG_THRESHOLD_S = 10;

/**
 * Logs failures, skips, slow runs, the first `done` per `(name, chain)` after startup, and a
 * periodic `done` heartbeat every `doneLogIntervalMs` so Better Stack alerts stay intact without
 * emitting a line on every sub-minute tick.
 */
function logJobResult(
    name: string,
    chain: Chain,
    { err, ...outcome }: JobResult,
    lastDoneLoggedAt: Map<string, number>,
    options: Pick<Required<WorkerRouteOptions>, 'doneLogIntervalMs' | 'slowJobLogThresholdSeconds' | 'now'>,
): JobOutcome {
    if (outcome.error) {
        outcome.error = redactSecrets(outcome.error);
    }
    const fields = {
        job: outcome.job,
        name,
        chain,
        status: outcome.status,
        durationSeconds: outcome.durationSeconds,
        reason: outcome.reason,
    };
    if (outcome.status === 'failed') {
        logger.error('Worker job failed', { ...fields, err: err ?? outcome.error });
    } else if (outcome.status === 'skipped') {
        logger.info('Worker job skipped', fields);
    } else {
        const nowMs = options.now();
        const lastLoggedAt = lastDoneLoggedAt.get(outcome.job);
        const isSlow = (outcome.durationSeconds ?? 0) >= options.slowJobLogThresholdSeconds;
        if (isSlow || lastLoggedAt === undefined || nowMs - lastLoggedAt >= options.doneLogIntervalMs) {
            lastDoneLoggedAt.set(outcome.job, nowMs);
            logger.info('Worker job finished', fields);
        }
    }
    return outcome;
}

export type LockAcquireFn = (jobId: string) => Promise<(() => Promise<void>) | null>;

let lockPrismaClient: PrismaClient | undefined;

function getLockPrismaClient(): PrismaClient {
    if (!lockPrismaClient) {
        // Dedicated single-connection client so session-level pg_try_advisory_lock and
        // pg_advisory_unlock always execute on the exact same PostgreSQL backend connection.
        lockPrismaClient = new PrismaClient({
            datasources: {
                db: {
                    url: withDefaultConnectionParams(env.DATABASE_URL, 1, 15),
                },
            },
        });
    }
    return lockPrismaClient;
}

export async function acquirePostgresAdvisoryLock(
    jobId: string,
    client: Pick<PrismaClient, '$queryRaw' | '$executeRaw'> = getLockPrismaClient(),
): Promise<(() => Promise<void>) | null> {
    const lockKey = murmurhash.v3(jobId);
    const rows = await client.$queryRaw<
        { locked: boolean }[]
    >`SELECT pg_try_advisory_lock(${lockKey}::bigint) AS locked`;
    if (!rows[0]?.locked) {
        return null;
    }
    return async () => {
        try {
            await client.$executeRaw`SELECT pg_advisory_unlock(${lockKey}::bigint)`;
        } catch (error) {
            logger.error('Failed to release advisory lock', { jobId, err: error });
        }
    };
}

export async function updateTokenPricesForAllChains(chains: Chain[] = Object.keys(config) as Chain[]): Promise<void> {
    let pricedBefore: Map<Chain, Set<string>> | undefined;
    try {
        pricedBefore = await snapshotPricedTokens(chains);
    } catch (error) {
        logger.error('Failed to snapshot priced tokens before price update', { chains, err: error });
    }

    const errors: Error[] = [];
    const service = new PricingService(chains);
    try {
        await service.updatePricesForChains(chains);
    } catch (error) {
        errors.push(error instanceof Error ? error : new Error(`Unknown error: ${error}`));
    }

    try {
        await backfillEventPricesAfterPriceUpdate(chains, pricedBefore);
    } catch (error) {
        errors.push(error instanceof Error ? error : new Error(`Unknown error: ${error}`));
    }

    if (errors.length > 0) {
        throw new Error(errors.map((e) => e.message).join(', '));
    }
}

export const jobHandlers: Record<string, JobHandler> = {
    'add-pools-v3': (chain) => PoolController().addPoolsV3(chain),
    'sync-pools-v3': (chain) => PoolController().syncPoolsV3(chain),
    'sync-join-exits-v3': (chain) => EventController().syncJoinExitsV3(chain),
    'sync-swaps-v3': (chain) => EventController().syncSwapsUpdateVolumeAndFeesV3(chain),
    'sync-hook-data': (chain) => PoolController().syncHookData(chain),
    'update-liquidity-24h-ago-v3': (chain) => PoolController().updateLiquidity24hAgoV3(chain),
    'update-liquidity-for-inactive-pools': (chain) => PoolController().updateLiquidityValuesForInactivePools(chain),
    'sync-snapshots': (chain) => SnapshotsController().syncSnapshots(chain),
    'user-sync-wallet-balances-for-all-pools': (chain) => UserBalancesController().syncBalances(chain),
    'update-fee-volume-yield-all-pools': (chain) => updateVolumeAndFees(chain),
    'update-pool-apr': (chain) => AprsController().updateAprsAndIncentivizedCategory(chain),
    'sync-erc4626-onchain-data': (chain) => TokenController().syncErc4626OnChainData(chain),
    'update-lifetime-values': (chain) => PoolController().updateLifeTimeValues(chain),
    'update-token-prices': () => updateTokenPricesForAllChains(),
    'global-purge-old-tokenprices': () => tokenService.purgeOldTokenPricesForAllChains(),
    'sync-rate-provider-reviews': () => ContentController().syncRateProviderReviews(),
    'sync-erc4626-data': () => ContentController().syncErc4626Data(),
    'fetch-token-yields': () => TokenYieldsController().fetchAndStoreAllYields(),
    'sync-categories': () => ContentController().syncCategories(),
    'sync-token-tvl': () => TokenController().syncTvl(),
    'sync-token-content-data': () => ContentController().syncTokenContentData(),
};

const runningJobs = new Map<string, Promise<JobResult>>();

export interface WorkerRouteOptions {
    jobTimeoutMs?: number;
    acquireLock?: LockAcquireFn;
    doneLogIntervalMs?: number;
    slowJobLogThresholdSeconds?: number;
    now?: () => number;
}

function runIfNotAlreadyRunning(
    jobId: string,
    fn: () => Promise<unknown>,
    options: Required<WorkerRouteOptions>,
): Promise<JobResult> {
    if (runningJobs.has(jobId)) {
        return Promise.resolve({ job: jobId, status: 'skipped', reason: 'already running' });
    }

    const run = runJob(jobId, fn, options).finally(() => runningJobs.delete(jobId));
    runningJobs.set(jobId, run);
    return run;
}

async function runJob(
    jobId: string,
    fn: () => Promise<unknown>,
    options: Required<WorkerRouteOptions>,
): Promise<JobResult> {
    let releaseLock: (() => Promise<void>) | null = null;
    try {
        releaseLock = await options.acquireLock(jobId);
    } catch (error) {
        return {
            job: jobId,
            status: 'failed',
            durationSeconds: 0,
            ...errorFields(error, 'Failed to acquire advisory lock'),
        };
    }

    if (!releaseLock) {
        return { job: jobId, status: 'skipped', reason: 'locked by another worker' };
    }

    const startedAt = options.now();
    let timer: ReturnType<typeof setTimeout> | undefined;

    try {
        const timeoutPromise = new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
                reject(new Error(`Job ${jobId} timed out after ${options.jobTimeoutMs}ms`));
            }, options.jobTimeoutMs);
        });

        await Promise.race([fn(), timeoutPromise]);

        const duration = (options.now() - startedAt) / 1000;
        return { job: jobId, status: 'done', durationSeconds: duration };
    } catch (error: unknown) {
        const duration = (options.now() - startedAt) / 1000;
        return { job: jobId, status: 'failed', durationSeconds: duration, ...errorFields(error) };
    } finally {
        clearTimeout(timer);
        await releaseLock();
    }
}

export interface WorkerRoutes {
    /** Refuses new jobs, then waits up to timeoutMs for the running ones. Resolves with those still running. */
    drain(timeoutMs: number): Promise<string[]>;
}

/**
 * POST / runs one job and answers with its outcome once it ends. The status is 200 whenever
 * the job was accepted, also when it failed: the failure is logged to stderr for Better Stack.
 */
export function configureWorkerRoutes(
    app: Express,
    handlers: Record<string, JobHandler> = jobHandlers,
    options: WorkerRouteOptions = {},
): WorkerRoutes {
    let draining = false;
    const lastDoneLoggedAt = new Map<string, number>();
    const resolvedOptions: Required<WorkerRouteOptions> = {
        jobTimeoutMs: options.jobTimeoutMs ?? DEFAULT_JOB_TIMEOUT_MS,
        acquireLock: options.acquireLock ?? acquirePostgresAdvisoryLock,
        doneLogIntervalMs: options.doneLogIntervalMs ?? DEFAULT_DONE_LOG_INTERVAL_MS,
        slowJobLogThresholdSeconds: options.slowJobLogThresholdSeconds ?? SLOW_JOB_LOG_THRESHOLD_S,
        now: options.now ?? (() => Date.now()),
    };

    app.get('/health', (_req, res) => {
        res.sendStatus(200);
    });

    app.post('/', async (req, res) => {
        if (draining) {
            res.sendStatus(503);
            return;
        }

        const { name, chain: chainId } = (req.body ?? {}) as { name?: unknown; chain?: unknown };
        if (
            typeof name !== 'string' ||
            typeof chainId !== 'string' ||
            !Object.hasOwn(handlers, name) ||
            !Object.hasOwn(chainIdToChain, chainId)
        ) {
            logger.warn('Rejected unhandled worker job request', { name: String(name), chain: String(chainId) });
            res.sendStatus(400);
            return;
        }

        const handler = handlers[name];
        const chain = chainIdToChain[chainId];
        const jobId = `${name}-${chainId}`;

        const result = await runIfNotAlreadyRunning(jobId, () => handler(chain), resolvedOptions);

        res.json(logJobResult(name, chain, result, lastDoneLoggedAt, resolvedOptions));
    });

    return {
        async drain(timeoutMs) {
            draining = true;
            let timer: ReturnType<typeof setTimeout> | undefined;
            const deadline = new Promise<void>((resolve) => {
                timer = setTimeout(resolve, timeoutMs);
            });
            try {
                await Promise.race([Promise.allSettled(runningJobs.values()), deadline]);
            } finally {
                clearTimeout(timer);
            }
            if (lockPrismaClient) {
                await lockPrismaClient.$disconnect().catch(() => undefined);
                lockPrismaClient = undefined;
            }
            return [...runningJobs.keys()];
        },
    };
}
