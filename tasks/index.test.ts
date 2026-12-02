import { afterEach, describe, expect, it, vi } from 'vitest';
import { prisma } from '../prisma/prisma-client';
import { requireChain, run } from './index';

describe('tasks CLI chain validation', () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('accepts configured chain IDs and rejects missing, invalid, or prototype-key chain IDs', () => {
        expect(requireChain('11155111')).toBe('SEPOLIA');
        expect(requireChain('8453')).toBe('BASE');

        expect(() => requireChain(undefined)).toThrow(/Invalid or missing chainId/);
        expect(() => requireChain('')).toThrow(/Invalid or missing chainId/);
        expect(() => requireChain('SEPOLIA')).toThrow(/Invalid or missing chainId/);
        expect(() => requireChain('toString')).toThrow(/Invalid or missing chainId/);
    });

    it('rejects invalid chain IDs in destructive tasks before issuing any Prisma delete', async () => {
        const deleteTokenTypes = vi.spyOn(prisma.prismaTokenType, 'deleteMany');
        const deleteAprItems = vi.spyOn(prisma.prismaPoolAprItem, 'deleteMany');
        const deleteCurrentPrices = vi.spyOn(prisma.prismaTokenCurrentPrice, 'deleteMany');

        await expect(run('reload-all-token-types', undefined as any)).rejects.toThrow(/Invalid or missing chainId/);
        await expect(run('reload-all-token-types', 'SEPOLIA')).rejects.toThrow(/Invalid or missing chainId/);
        await expect(run('reload-pool-aprs', undefined as any)).rejects.toThrow(/Invalid or missing chainId/);
        await expect(run('sync-current-prices', '999999')).rejects.toThrow(/Invalid or missing chainId/);

        expect(deleteTokenTypes).not.toHaveBeenCalled();
        expect(deleteAprItems).not.toHaveBeenCalled();
        expect(deleteCurrentPrices).not.toHaveBeenCalled();
    });
});
