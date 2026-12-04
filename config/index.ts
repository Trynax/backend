import { Chain } from '@prisma/client';
import { NetworkData } from './types';
import sepoliaConfig from './sepolia';
import baseConfig from './base';
import ethereumConfig from './ethereum';
import monadConfig from './monad';

export const DAYS_OF_HOURLY_PRICES = 100;
export const BALANCES_SYNC_BLOCKS_MARGIN = 200;

/** Direct user-facing Frontier routers (intentionally excludes AggregatorRouter / AggregatorBatchRouter). */
const FRONTIER_DIRECT_ROUTER_KEYS = ['Router', 'BatchRouter', 'BufferRouter', 'CompositeLiquidityRouter'] as const;

const networks: { [chain: string]: NetworkData } = {
    [Chain.SEPOLIA]: sepoliaConfig,
    [Chain.BASE]: baseConfig,
    [Chain.MAINNET]: ethereumConfig,
    [Chain.MONAD]: monadConfig,
};

export function isFrontierDirectRouter(chain: Chain, address: string | null | undefined): boolean {
    if (!address) return false;
    const contracts = networks[chain]?.contracts;
    if (!contracts) return false;
    const target = address.toLowerCase();
    return FRONTIER_DIRECT_ROUTER_KEYS.some((key) => contracts[key]?.toLowerCase() === target);
}

export default networks;
