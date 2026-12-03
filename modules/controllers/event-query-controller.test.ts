import { describe, expect, it, vi } from 'vitest';
import { Chain } from '@prisma/client';
import { eventsRepository } from '../repositories/events';
import { EventsQueryController } from './event-query-controller';
import { EventController } from './event-controller';
import * as syncSwapsModule from '../actions/pool/v3/sync-swaps';
import * as updateVolumeAndFeesModule from '../actions/pool/update-volume-and-fees';
import * as aggregatorsModule from '../content/lib/aggregators';
import { JoinExitEvent, SwapEvent } from '../../prisma/prisma-types';

describe('EventsQueryController', () => {
    it('returns an empty list without querying the database when chainIn is missing or empty', async () => {
        const getEventsSpy = vi.spyOn(eventsRepository, 'getEvents').mockResolvedValue([]);

        expect(await EventsQueryController().getEvents({ where: {} })).toEqual([]);
        expect(await EventsQueryController().getEvents({ where: { chainIn: [] } })).toEqual([]);
        expect(getEventsSpy).not.toHaveBeenCalled();

        getEventsSpy.mockRestore();
    });

    it('rejects requests for more than one chain without querying the database', async () => {
        const getEventsSpy = vi.spyOn(eventsRepository, 'getEvents').mockResolvedValue([]);

        await expect(
            EventsQueryController().getEvents({ where: { chainIn: ['SEPOLIA', 'BASE'] } }),
        ).rejects.toMatchObject({ extensions: { code: 'BAD_USER_INPUT' } });
        expect(getEventsSpy).not.toHaveBeenCalled();

        await EventsQueryController().getEvents({ where: { chainIn: ['BASE', 'BASE'] } });
        expect(getEventsSpy).toHaveBeenCalledWith(expect.objectContaining({ chain: 'BASE' }));

        getEventsSpy.mockRestore();
    });

    it('forwards multi-element typeIn and poolIdIn along with userAddress to eventsRepository.getEvents', async () => {
        const getEventsSpy = vi.spyOn(eventsRepository, 'getEvents').mockResolvedValue([]);

        await EventsQueryController().getEvents({
            where: {
                chainIn: ['SEPOLIA'],
                typeIn: ['ADD', 'REMOVE'],
                poolIdIn: ['0xpool1', '0xpool2'],
                userAddress: '0xAbCdEf0000000000000000000000000000000001',
            },
        });

        expect(getEventsSpy).toHaveBeenCalledWith(
            expect.objectContaining({
                chain: 'SEPOLIA',
                eventTypeIn: ['JOIN', 'EXIT'],
                poolIdIn: ['0xpool1', '0xpool2'],
                userAddress: '0xAbCdEf0000000000000000000000000000000001',
            }),
        );

        getEventsSpy.mockRestore();
    });

    it('skips updateVolumeAndFees in EventController.syncSwapsUpdateVolumeAndFeesV3 when syncSwaps returns no pools', async () => {
        const syncSwapsSpy = vi.spyOn(syncSwapsModule, 'syncSwaps').mockResolvedValue([]);
        const updateVolSpy = vi.spyOn(updateVolumeAndFeesModule, 'updateVolumeAndFees').mockResolvedValue(undefined);

        const result = await EventController().syncSwapsUpdateVolumeAndFeesV3(Chain.SEPOLIA);

        expect(result).toEqual([]);
        expect(syncSwapsSpy).toHaveBeenCalledTimes(1);
        expect(updateVolSpy).not.toHaveBeenCalled();

        syncSwapsSpy.mockRestore();
        updateVolSpy.mockRestore();
    });

    it('resolves aggregator metadata for SWAP events with matching tokenSenders and skips lookup otherwise', async () => {
        const lookup = new Map([
            [
                '8453:0x8f10b468b06c6fd214b65f87778827f7d113f996',
                {
                    id: 'aggregator_kyberswap',
                    name: 'KyberSwap',
                    logoUrl:
                        'https://raw.githubusercontent.com/frontier-fi/metadata/main/aggregators/images/kyberswap.png',
                    url: 'https://kyberswap.com',
                },
            ],
        ]);
        const getLookupSpy = vi.spyOn(aggregatorsModule, 'getAggregatorLookup').mockResolvedValue(lookup);

        const matchedSwap: SwapEvent = {
            id: '0xswap1',
            tx: '0xtx1',
            type: 'SWAP',
            chain: Chain.BASE,
            poolId: '0xpool1',
            userAddress: '0xuser1',
            blockNumber: 100,
            blockTimestamp: 1700000000,
            logIndex: 1,
            protocolVersion: 3,
            valueUSD: 42,
            payload: {
                fee: { address: '0xtokena', amount: '0.1', valueUSD: '0.1' },
                tokenIn: { address: '0xtokena', amount: '10' },
                tokenOut: { address: '0xtokenb', amount: '10' },
                tokenSenders: ['0x8f10b468b06c6fd214b65f87778827f7d113f996'],
            },
        };
        const unmatchedSwap: SwapEvent = {
            ...matchedSwap,
            id: '0xswap2',
            payload: {
                fee: { address: '0xtokena', amount: '0.1', valueUSD: '0.1' },
                tokenIn: { address: '0xtokena', amount: '10' },
                tokenOut: { address: '0xtokenb', amount: '10' },
                tokenSenders: ['0x9999999999999999999999999999999999999999'],
            },
        };

        const getEventsSpy = vi.spyOn(eventsRepository, 'getEvents').mockResolvedValue([matchedSwap, unmatchedSwap]);
        const events = await EventsQueryController().getEvents({ where: { chainIn: ['BASE'] } });

        expect(getLookupSpy).toHaveBeenCalledTimes(1);
        expect(events[0]).toMatchObject({
            __typename: 'GqlPoolSwapEventV3',
            aggregator: {
                id: 'aggregator_kyberswap',
                name: 'KyberSwap',
                url: 'https://kyberswap.com',
            },
        });
        expect(events[1]).toMatchObject({
            __typename: 'GqlPoolSwapEventV3',
            aggregator: null,
        });

        // Non-swap events should not trigger an aggregator metadata lookup
        getLookupSpy.mockClear();
        const joinEvent: JoinExitEvent = {
            id: '0xjoin1',
            tx: '0xtx2',
            type: 'JOIN',
            chain: Chain.BASE,
            poolId: '0xpool1',
            userAddress: '0xuser1',
            blockNumber: 101,
            blockTimestamp: 1700000010,
            logIndex: 2,
            protocolVersion: 3,
            valueUSD: 10,
            payload: { tokens: [] },
        };
        getEventsSpy.mockResolvedValue([joinEvent]);
        await EventsQueryController().getEvents({ where: { chainIn: ['BASE'] } });
        expect(getLookupSpy).not.toHaveBeenCalled();

        getEventsSpy.mockRestore();
        getLookupSpy.mockRestore();
    });
});
