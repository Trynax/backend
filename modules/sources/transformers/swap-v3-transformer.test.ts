import { describe, expect, it } from 'vitest';
import { Chain } from '@prisma/client';
import { SwapFragment } from '../subgraphs/vault/generated/types';
import { swapV3Transformer } from './swap-v3-transformer';

function makeSwapFragment(overrides: Partial<SwapFragment> = {}): SwapFragment {
    return {
        id: '0xtx100000000',
        pool: '0xpool1',
        tokenIn: '0xtokena',
        tokenInSymbol: 'TKNA',
        tokenOut: '0xtokenb',
        tokenOutSymbol: 'TKNB',
        tokenAmountIn: '10',
        tokenAmountOut: '9.5',
        swapFeeAmount: '0.01',
        swapFeeToken: '0xtokena',
        swapFeeDeltaAmount: '0',
        user: '0xuser1',
        tokenSenders: ['0x8F10B468b06c6FD214B65F87778827F7D113f996'],
        txTo: '0x6131B5fae19EA4f9D964eAc0408E4408b66337b5',
        blockNumber: '100',
        logIndex: '3',
        blockTimestamp: '1700000000',
        transactionHash: '0xtx1',
        ...overrides,
    };
}

describe('swapV3Transformer', () => {
    it('normalizes tokenSenders and txTo to lowercase on swap payload', () => {
        const [event] = swapV3Transformer([makeSwapFragment()], Chain.MAINNET);

        expect(event.payload.tokenSenders).toEqual(['0x8f10b468b06c6fd214b65f87778827f7d113f996']);
        expect(event.payload.txTo).toBe('0x6131b5fae19ea4f9d964eac0408e4408b66337b5');
    });

    it('omits tokenSenders and txTo when empty or null', () => {
        const [event] = swapV3Transformer([makeSwapFragment({ tokenSenders: [], txTo: null })], Chain.BASE);

        expect(event.payload.tokenSenders).toBeUndefined();
        expect(event.payload.txTo).toBeUndefined();
        expect(event.payload.txSwapCount).toBeUndefined();
    });

    it('records txSwapCount for both single-swap and multi-swap transactions when attribution exists', () => {
        const events = swapV3Transformer(
            [
                makeSwapFragment({ id: '0xtx_multi_1', transactionHash: '0xTX_MULTI', logIndex: '1' }),
                makeSwapFragment({ id: '0xtx_multi_2', transactionHash: '0xtx_multi', logIndex: '2' }),
                makeSwapFragment({ id: '0xtx_single_1', transactionHash: '0xtx_single', logIndex: '3' }),
            ],
            Chain.MAINNET,
        );

        expect(events[0].payload.txSwapCount).toBe(2);
        expect(events[1].payload.txSwapCount).toBe(2);
        expect(events[2].payload.txSwapCount).toBe(1);
    });
});
