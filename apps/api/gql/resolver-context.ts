import { Request } from 'express';

export interface ResolverContext {
    req: Request;
}

export async function resolverContext(req: Request): Promise<ResolverContext> {
    return {
        req,
    };
}
