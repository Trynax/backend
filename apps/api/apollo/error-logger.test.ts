import { ApolloServer } from '@apollo/server';
import { GraphQLError } from 'graphql';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { logger } from '../../../modules/common/logger';
import { schema } from '../gql/generated-schema-ast';
import { ResolverContext } from '../gql/resolver-context';
import { apolloProtection } from './armor';
import { apolloErrorLoggerPlugin } from './error-logger';

describe('apolloErrorLoggerPlugin', () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('logs unexpected resolver errors to stderr and skips client errors', async () => {
        const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
        const failure = new Error('database connection reset');

        const protection = apolloProtection();
        const server = new ApolloServer<ResolverContext>({
            typeDefs: schema,
            resolvers: {
                Query: {
                    poolGetPoolsCount: () => {
                        throw failure;
                    },
                    poolGetPool: () => {
                        throw new GraphQLError('Pool not found', { extensions: { code: 'NOT_FOUND' } });
                    },
                },
            },
            ...protection,
            plugins: [...protection.plugins, apolloErrorLoggerPlugin],
        });
        await server.start();

        await server.executeOperation(
            { query: 'query GetMissing { poolGetPool(id: "0x1", chain: SEPOLIA) { id } }' },
            { contextValue: { req: {} as ResolverContext['req'] } },
        );
        await server.executeOperation(
            { query: 'mutation { protocolCacheMetrics(chain: SEPOLIA) }' },
            { contextValue: { req: {} as ResolverContext['req'] } },
        );
        expect(errorSpy).not.toHaveBeenCalled();

        await server.executeOperation(
            { query: 'query CountPools { poolGetPoolsCount }' },
            { contextValue: { req: {} as ResolverContext['req'] } },
        );
        expect(errorSpy).toHaveBeenCalledWith('GraphQL execution error', {
            operationName: 'CountPools',
            err: failure,
        });

        await server.stop();
    });
});
