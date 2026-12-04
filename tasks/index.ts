import {
    SnapshotsController,
    PoolController,
    EventController,
    TokenController,
    TokenYieldsController,
} from '../modules/controllers';
import { AprsController } from '../modules/controllers/aprs-controller';
import { chainIdToChain } from '../config/chain-id-to-chain';
import { Chain, PrismaLastBlockSyncedCategory, PrismaTokenTypeOption } from '@prisma/client';
import { upsertLastSyncedBlock } from '../modules/actions/last-synced-block';
import { prisma } from '../prisma/prisma-client';
import { request, gql } from 'graphql-request';
import _ from 'lodash';
import { AprService } from '../modules/aprs';
import { PricingService } from '../modules/pricing';
import { ContentController } from '../modules/content/content-controller';
import { UserBalancesController } from '../modules/user/user-balances-controller';
import { tokenService } from '../modules/token/token.service';

// Price seeding copies from the deployed API, so a local database starts with production prices.
const PRICE_SOURCE_API = 'https://api.frontier.fi/graphql';

export function requireChain(chainId: string | undefined): Chain {
    if (!chainId || !Object.hasOwn(chainIdToChain, chainId)) {
        const valid = Object.entries(chainIdToChain)
            .map(([id, name]) => `${id} (${name})`)
            .join(', ');
        throw new Error(`Invalid or missing chainId "${chainId ?? ''}". Valid chain IDs: ${valid}`);
    }
    return chainIdToChain[chainId];
}

/**
 * Used to run sync and maintenance tasks from the command line:
 * - Locally: `bun run task sync-pools-v3 11155111`
 * - Compiled: `node dist/tasks/index.js sync-pools-v3 11155111`
 *
 * @param job
 * @param chainId
 * @returns
 */
export async function run(job: string = process.argv[2], chainId: string = process.argv[3]) {
    console.log('Running job', job, chainId);

    const getChain = () => requireChain(chainId);

    if (job === 'reload-pools-v3') {
        const chain = getChain();
        await upsertLastSyncedBlock(chain, PrismaLastBlockSyncedCategory.ADD_POOLS_V3, 0);
        return PoolController().addPoolsV3(chain, false);
    } else if (job === 'reload-pools-onchain-v3') {
        const chain = getChain();
        await upsertLastSyncedBlock(chain, PrismaLastBlockSyncedCategory.POOLS_V3, 0);
        return PoolController().syncPoolsV3(chain);
    } else if (job === 'sor-sync-v3') {
        const chain = getChain();
        console.log('Syncing V3 pools');
        await upsertLastSyncedBlock(chain, PrismaLastBlockSyncedCategory.ADD_POOLS_V3, 0);
        await PoolController().addPoolsV3(chain, false);
        await upsertLastSyncedBlock(chain, PrismaLastBlockSyncedCategory.POOLS_V3, 0);
        await PoolController().syncPoolsV3(chain);

        console.log('Syncing pools metadata');
        await ContentController().syncCategories();

        console.log('Syncing Erc4626');
        await ContentController().syncTokenContentData();
        await ContentController().syncErc4626Data();
        await TokenController().syncErc4626OnChainData(chain);

        console.log('Syncing token prices');
        await EventController().syncSwapsV3(chain);
        await syncCurrentPricesFromApi(chain);

        await PoolController().updateLiquidityValuesForInactivePools(chain);

        return 'OK';
    } else if (job === 'add-pools-v3') {
        return PoolController().addPoolsV3(getChain());
    } else if (job === 'sync-token-content-data') {
        return ContentController().syncTokenContentData();
    } else if (job === 'sync-pools-v3') {
        return PoolController().syncPoolsV3(getChain());
    } else if (job === 'update-liquidity-for-all-pools') {
        return PoolController().updateLiquidityValuesForAllPools(getChain());
    } else if (job === 'update-liquidity-for-inactive-pools') {
        return PoolController().updateLiquidityValuesForInactivePools(getChain());
    } else if (job === 'sync-join-exits-v3') {
        return EventController().syncJoinExitsV3(getChain());
    } else if (job === 'sync-snapshots') {
        return SnapshotsController().syncSnapshots(getChain());
    } else if (job === 'reload-pool-snapshots') {
        const chain = getChain();
        const poolId = process.argv[4];
        if (!poolId) {
            throw new Error('Usage: reload-pool-snapshots <chainId> <poolId>');
        }
        await SnapshotsController().reloadSnapshotsForPool(poolId, chain);
        return 'OK';
    } else if (job === 'sync-swaps-v3') {
        return EventController().syncSwapsV3(getChain());
    } else if (job === 'update-volume-and-fees') {
        return EventController().updateVolumeAndFees(getChain());
    } else if (job === 'backfill-event-prices') {
        return EventController().backfillEventPrices(getChain());
    } else if (job === 'backfill-swap-attribution-v3') {
        const flags = process.argv.slice(4);
        const dryRun = flags.includes('--dry-run');
        const includeCallPaths = !flags.includes('--no-call-paths');
        return EventController().backfillSwapAttributionV3(getChain(), { dryRun, includeCallPaths });
    } else if (job === 'update-liquidity-24h-ago-v3') {
        return PoolController().updateLiquidity24hAgoV3(getChain());
    } else if (job === 'sync-bpt-balances') {
        return UserBalancesController().syncBalances(getChain());
    } else if (job === 'sync-user-balances-v3') {
        return UserBalancesController().syncUserBalancesFromV3Subgraph(getChain());
    } else if (job === 'sync-categories') {
        return ContentController().syncCategories();
    } else if (job === 'sync-rate-provider-reviews') {
        return ContentController().syncRateProviderReviews();
    } else if (job === 'sync-erc4626-data') {
        return ContentController().syncErc4626Data();
    } else if (job === 'sync-tags') {
        return ContentController().syncCategories();
    } else if (job === 'sync-hook-data') {
        return PoolController().syncHookData(getChain());
    } else if (job === 'reload-pool-aprs') {
        await AprsController().reloadAprsAndIncentivizedCategory(getChain());
        return 'OK';
    } else if (job === 'reload-all-token-types') {
        await ContentController().reloadAllTokenTypes(getChain());
        return 'OK';
    } else if (job === 'delete-token-type') {
        const chain = getChain();
        const tokenAddress = process.argv[4];
        const type = process.argv[5] as PrismaTokenTypeOption | undefined;
        if (!tokenAddress || !type || !Object.values(PrismaTokenTypeOption).includes(type)) {
            throw new Error(
                `Usage: delete-token-type <chainId> <tokenAddress> <${Object.values(PrismaTokenTypeOption).join('|')}>`,
            );
        }
        await tokenService.deleteTokenType({ tokenAddress, type }, chain);
        return 'OK';
    } else if (job === 'update-pool-aprs') {
        const chain = getChain();
        const aprService = new AprService();
        const id = process.argv[4];
        if (id) {
            return aprService.updateAprForPool(chain, id);
        } else {
            return aprService.updateAprs(chain);
        }
    } else if (job === 'update-prices') {
        const chain = getChain();
        // await tokenService.syncTokenContentData(chain);
        // await TokenController().syncErc4626Tokens(chain);
        // await TokenController().syncErc4626OnChainData(chain);
        const service = new PricingService([chain]);
        return service.updatePrices(chain);
    } else if (job === 'update-erc4626-tokens') {
        const chain = getChain();
        await TokenController().syncErc4626Tokens(chain);
        await TokenController().syncErc4626OnChainData(chain);
        const service = new PricingService([chain]);
        return service.updatePrices(chain);
    } else if (job === 'sync-token-tvl') {
        return TokenController().syncTvl();
    } else if (job === 'sync-erc4626') {
        return TokenController().syncErc4626OnChainData(getChain());
    } else if (job === 'sync-token-yields') {
        await TokenYieldsController().fetchAndStoreAllYields();
        return 'OK';
    }
    // Maintenance
    else if (job === 'sync-current-prices') {
        await syncCurrentPricesFromApi(getChain());

        return 'OK';
    } else if (job === 'sync-historical-prices') {
        const chain = getChain();
        console.log('Syncing all pools and tokens first');
        // await upsertLastSyncedBlock(chain, PrismaLastBlockSyncedCategory.ADD_POOLS_V3, 0);
        // await PoolController().addPoolsV3(chain, false);
        // get all current prices first to
        const endpoint = PRICE_SOURCE_API;
        const currentPricesQuery = gql`
            {
                tokenGetCurrentPrices(chains: [${chain}]) {
                    address
                }
            }
        `;

        const currentPricesResp = (await request(endpoint, currentPricesQuery, {}, {})) as {
            tokenGetCurrentPrices: {
                address: string;
            }[];
        };

        const addressChunks = _.chunk(
            currentPricesResp.tokenGetCurrentPrices.map((price) => price.address),
            50,
        );

        const allHistoricalPrices = [];

        let tokensLoaded = 0;
        for (const chunk of addressChunks) {
            const tokensList = `"${chunk.join('","')}"`;

            const historicalPricesQuery = gql`
                {
                    tokenGetHistoricalPrices(
                        chain: ${chain}
                        range: SEVEN_DAY
                        addresses: [${tokensList}]
                    ) {
                        address
                        chain
                        prices {
                            price
                            timestamp
                            updatedBy
                        }
                    }
                }
            `;

            const historicalPricesResp = (await request(endpoint, historicalPricesQuery, {}, {})) as {
                tokenGetHistoricalPrices: {
                    address: string;
                    chain: string;
                    prices: {
                        price: number;
                        timestamp: string;
                        updatedBy: string;
                    }[];
                }[];
            };

            tokensLoaded += historicalPricesResp.tokenGetHistoricalPrices.length;
            console.log(`Tokens loaded: ${tokensLoaded}/${currentPricesResp.tokenGetCurrentPrices.length}`);
            allHistoricalPrices.push(...historicalPricesResp.tokenGetHistoricalPrices);
        }

        let failed = 0;
        for (const token of allHistoricalPrices) {
            try {
                for (const price of token.prices) {
                    await prisma.prismaTokenPrice.upsert({
                        where: {
                            tokenAddress_timestamp_chain: {
                                tokenAddress: token.address,
                                timestamp: parseFloat(price.timestamp),
                                chain: token.chain as Chain,
                            },
                        },
                        update: {
                            price: price.price,
                            close: price.price,
                            updatedBy: price.updatedBy,
                        },
                        create: {
                            tokenAddress: token.address,
                            chain: token.chain as Chain,
                            timestamp: parseFloat(price.timestamp),
                            price: price.price,
                            high: price.price,
                            low: price.price,
                            open: price.price,
                            close: price.price,
                            updatedBy: price.updatedBy,
                        },
                    });
                }
            } catch (e) {
                console.error('Error inserting historical price for token: ', token.address);
                failed++;
            }
        }
        console.log('Total prices to insert: ', allHistoricalPrices.length);
        console.log('Failed to insert prices: ', failed);
        console.log('Successful inserted prices: ', allHistoricalPrices.length - failed);

        return 'OK';
    }
    return Promise.reject(new Error(`Unknown job: ${job}`));
}

if (require.main === module) {
    run()
        .then((r) => console.log(r))
        .then(async () => {
            await prisma.$disconnect();
            process.exit(0);
        })
        .catch(async (e) => {
            console.error(e);
            await prisma.$disconnect();
            process.exit(1);
        });
}

async function syncCurrentPricesFromApi(chain: Chain) {
    const endpoint = PRICE_SOURCE_API;

    const query = gql`
            {
                tokenGetCurrentPrices(chains: [${chain}]) {
                    address
                    price
                    chain
                    updatedAt
                    updatedBy
                }
            }
        `;

    const resp = (await request(endpoint, query, {}, {})) as {
        tokenGetCurrentPrices: {
            address: string;
            price: number;
            chain: string;
            updatedAt: number;
            updatedBy: string;
        }[];
    };

    console.log('Deleting old current prices');
    await prisma.prismaTokenCurrentPrice.deleteMany({
        where: {
            chain: chain,
        },
    });

    console.log('Inserting new current prices: ', resp.tokenGetCurrentPrices.length);
    let failed = 0;

    for (const token of resp.tokenGetCurrentPrices) {
        try {
            await prisma.prismaTokenCurrentPrice.upsert({
                where: {
                    tokenAddress_chain: {
                        tokenAddress: token.address,
                        chain: token.chain as Chain,
                    },
                },
                update: {
                    price: token.price,
                    timestamp: token.updatedAt,
                    updatedBy: token.updatedBy,
                },
                create: {
                    tokenAddress: token.address,
                    chain: token.chain as Chain,
                    price: token.price,
                    timestamp: token.updatedAt,
                    updatedBy: token.updatedBy,
                },
            });
        } catch (e) {
            console.error('Error inserting current price for token: ', token.address);
            failed++;
        }
    }
    console.log('Total prices to insert: ', resp.tokenGetCurrentPrices.length);
    console.log('Failed to insert prices: ', failed);
    console.log('Successful inserted prices: ', resp.tokenGetCurrentPrices.length - failed);
}
