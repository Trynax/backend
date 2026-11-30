import { AaveV3Base, AaveV4Base } from '@aave-dao/aave-address-book';
import { env } from '../apps/env';
import { NetworkData } from './types';
import { activeChainWorkerJobsGeneric, activeChainWorkerJobsV3 } from './worker-jobs';

export default <NetworkData>{
    chain: {
        slug: 'base',
        id: 8453,
        prismaId: 'BASE',
        gqlId: 'BASE',
    },
    subgraphs: {
        vault: `https://api.subgraph.ormilabs.com/api/public/9298290c-99e5-4994-b44f-d1c4ec424e0d/subgraphs/vault-base/latest/gn`,
        pools: `https://api.subgraph.ormilabs.com/api/public/9298290c-99e5-4994-b44f-d1c4ec424e0d/subgraphs/pools-base/latest/gn`,
    },
    eth: {
        address: '0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE',
        symbol: 'ETH',
        name: 'Ether',
        logoURI:
            'https://raw.githubusercontent.com/frontier-fi/tokenlists/main/src/assets/images/tokens/0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee.png',
    },
    weth: {
        address: '0x4200000000000000000000000000000000000006',
    },
    coingecko: {
        nativeAssetId: 'ethereum',
        platformId: 'base',
        excludedTokenAddresses: [],
    },
    rpcUrl: env.DRPC_API_KEY ? `https://lb.drpc.live/base/${env.DRPC_API_KEY}` : 'https://base.gateway.tenderly.co',
    rpcMaxBlockRange: 10000,
    acceptableSGLag: 30, // ~1min
    // Active addresses from frontier-fi/deployments addresses/_lookup.json. Mock contracts are omitted.
    contracts: {
        Authorizer: '0xEdFdDa22252399BDDAeE8d6D8e93c32cA3c31eeE',
        BatchRouter: '0x7D08bc34e444848983227E266F61146A7e935A94',
        BufferRouter: '0xf921Cc4B31417eED5FD1B82B15B8b5549b605630',
        CompositeLiquidityRouter: '0x96Eb97f030C04A98EF83191d9704e5Ba7836Bf3D',
        EclpLPOracleFactory: '0x38c0CD8D4A868c7123E0E2eC1C0fAD8614E1E1D9',
        GyroECLPPoolFactory: '0xED6D268cAdBea94c34E531C3401d41a882D66A8D',
        ProtocolFeeController: '0x9497e26dE55Af5C87Da7F4f57EbEbAFF0DDaBc1B',
        Router: '0xB3C45499aa0ad2fF5d586E7d473C75d5781c557B',
        StableLPOracleFactory: '0xB60578a04b839Bb22974D377d3BEC5abAE52362F',
        StablePoolFactory: '0xB74Fe587fad28adbf152b511E199665D56D40755',
        Vault: '0xFF00009C1A83Ec25434522ef355b99e9a70000FF',
        VaultAdmin: '0x06d62a054D4f18Fa5cCf3C4E893e2cD8878F9007',
        VaultExtension: '0xd883460167DB9a68B85ee0A3937b75a2B38d1B8E',
        VaultFactory: '0x2621Def28C3EF11Bd8d5D1670E45B22494fBb54e',
        WeightedLPOracleFactory: '0x5f3B2aEDF750372C784e2b5ab8A52Dc46273972d',
        WeightedPoolFactory: '0xC55Ea8a9de28CEDd9Eb1384CecD0D0437B71aB9a',
    },
    // Immutable Vault parameters read from on-chain VaultAdmin getters.
    vaultParams: {
        minTradeAmount: 1000000n,
        minWrapAmount: 10000n,
    },
    hooks: {},
    // Multicall3 from https://github.com/mds1/multicall deployments.json.
    multicall3: '0xcA11bde05977b3631167028862bE2a173976CA11',
    aprHandlers: {
        merklAprHandler: true,
        ybAprHandler: {
            aave: {
                markets: [AaveV3Base],
            },
            aaveV4: {
                markets: [AaveV4Base],
            },
            http: [
                {
                    url: 'https://liquid-api.fly.dev/weeth/apy',
                    scale: 100,
                    extractors: [
                        {
                            type: 'path',
                            token: '0x04c0599ae5a44757c0af6f9ec3b93da8976c150a', // weETH
                            path: '$.displayApy',
                        },
                    ],
                },
                {
                    url: 'https://api.exchange.coinbase.com/wrapped-assets/CBETH/',
                    scale: 1,
                    extractors: [
                        {
                            type: 'path',
                            token: '0x2ae3f1ec7f1f5012cfeab0185bfc7aa3cf0dec22', // cbETH
                            path: '$.apy',
                        },
                    ],
                },
                {
                    url: 'https://eth-api.lido.fi/v1/protocol/steth/apr/sma',
                    scale: 100,
                    extractors: [
                        {
                            type: 'path',
                            token: '0xc1cba3fcea344f92d9239c08c0568f6f2f0ee452', // wstETH
                            path: '$.data.smaApr',
                        },
                    ],
                },
                {
                    url: 'https://api.rocketpool.net/mainnet/reth/apr',
                    scale: 100,
                    extractors: [
                        {
                            type: 'path',
                            token: '0xb6fe221fe9eef5aba221c348ba20a1bf5e73624c', // rETH
                            path: '$.yearlyAPR',
                        },
                    ],
                },
                {
                    url: 'https://api.maple.finance/v2/graphql',
                    body: JSON.stringify({
                        query: `{
                            poolV2(id: "0x80ac24aa929eaf5013f6436cda2a7ba190f5cc0b") {
                                weeklyApy
                            }
                        }`,
                    }),
                    headers: { 'Content-Type': 'application/json' },
                    scale: 1e30,
                    extractors: [
                        {
                            type: 'path',
                            token: '0x660975730059246a68521a3e2fbd4740173100f5', // syrupUSDC
                            path: '$.data.poolV2.weeklyApy',
                        },
                    ],
                },
                {
                    url: 'https://ethena.fi/api/yields/protocol-and-staking-yield',
                    scale: 100,
                    extractors: [
                        {
                            type: 'path',
                            token: '0x211cc4dd073734da055fbf44a2b4667d5e5fe5d2', // sUSDe
                            path: '$.stakingYield.value',
                        },
                    ],
                },
            ],
            teth: {
                address: '0xd09acb80c1e8f2291862c4978a008791c9167003', // tETH
            },
        },
    },
    workerJobs: [...activeChainWorkerJobsV3, ...activeChainWorkerJobsGeneric],
};
