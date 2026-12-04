import _ from 'lodash';
import { SwapFragment } from '../subgraphs/vault/generated/types';
import { Chain } from '@prisma/client';
import { SwapEvent } from '../../../prisma/prisma-types';

/** Normalizes swap attribution fields from a subgraph Swap into the stored payload patch. */
export function extractSwapAttribution(
    swap: Pick<SwapFragment, 'tokenSenders' | 'txTo'>,
    txSwapCount?: number,
): {
    tokenSenders?: string[];
    txTo?: string;
    txSwapCount?: number;
} {
    const tokenSenders = (swap.tokenSenders ?? []).map((address) => address.toLowerCase()).filter(Boolean);
    const txTo = swap.txTo ? swap.txTo.toLowerCase() : null;
    const hasAttribution = tokenSenders.length > 0 || txTo !== null;

    return {
        ...(tokenSenders.length > 0 ? { tokenSenders } : {}),
        ...(txTo ? { txTo } : {}),
        ...(hasAttribution && txSwapCount && txSwapCount >= 1 ? { txSwapCount } : {}),
    };
}

/**
 * Takes V3 subgraph swaps and transforms them into DB entries
 *
 * @param swaps
 * @param chain
 * @returns
 */
export function swapV3Transformer(swaps: SwapFragment[], chain: Chain): SwapEvent[] {
    const txSwapCounts = _.countBy(
        swaps.filter((swap) => Boolean(swap.transactionHash)),
        (swap) => swap.transactionHash.toLowerCase(),
    );

    return swaps.map((swap) => ({
        id: swap.id, // tx + logIndex
        tx: swap.transactionHash,
        type: 'SWAP',
        poolId: swap.pool,
        chain: chain,
        protocolVersion: 3,
        userAddress: swap.user,
        blockNumber: Number(swap.blockNumber),
        blockTimestamp: Number(swap.blockTimestamp),
        logIndex: Number(swap.logIndex),
        valueUSD: 0, // Will be calculated later
        payload: {
            fee: {
                address: swap.swapFeeToken,
                amount: swap.swapFeeAmount,
                valueUSD: '0', // Will be calculated later
            },
            ...(swap.swapFeeDeltaAmount
                ? {
                      dynamicFee: {
                          address: swap.swapFeeToken,
                          amount: swap.swapFeeDeltaAmount,
                          valueUSD: '0', // Will be calculated later
                      },
                  }
                : {}),
            tokenIn: {
                address: swap.tokenIn,
                amount: swap.tokenAmountIn,
            },
            tokenOut: {
                address: swap.tokenOut,
                amount: swap.tokenAmountOut,
            },
            ...extractSwapAttribution(
                swap,
                swap.transactionHash ? txSwapCounts[swap.transactionHash.toLowerCase()] : undefined,
            ),
        },
    }));
}
