import { PrismaClient } from '@prisma/client';
import { prisma } from '../../prisma/prisma-client';
import { assertSafeTestDatabaseUrl, resolveTestDatabaseUrl } from './env';

let cachedTables: string[] | null = null;

export function getTestDatabaseUrl(): string {
    const url = resolveTestDatabaseUrl();
    assertSafeTestDatabaseUrl(url);
    return url;
}

export async function resetTestDatabase(): Promise<void> {
    assertSafeTestDatabaseUrl(process.env.DATABASE_URL ?? '');

    if (!cachedTables) {
        const rows = await prisma.$queryRaw<{ relname: string }[]>`
            SELECT c.relname
            FROM pg_class c
            JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = 'public'
              AND c.relkind IN ('r', 'p')
              AND NOT c.relispartition
              AND c.relname <> '_prisma_migrations'
            ORDER BY c.relname ASC
        `;
        cachedTables = rows.map((row) => row.relname);
    }

    if (cachedTables.length === 0) {
        return;
    }

    const quotedTables = cachedTables.map((name) => `"${name.replace(/"/g, '""')}"`).join(', ');
    await prisma.$executeRawUnsafe(`TRUNCATE TABLE ${quotedTables} RESTART IDENTITY CASCADE`);
}

export function createIsolatedPrismaClient(connectionLimit = 1): PrismaClient {
    const url = new URL(getTestDatabaseUrl());
    url.searchParams.set('connection_limit', String(connectionLimit));
    return new PrismaClient({ datasources: { db: { url: url.toString() } } });
}
