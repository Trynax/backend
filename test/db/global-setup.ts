import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { PrismaClient } from '@prisma/client';
import { assertSafeTestDatabaseUrl, resolveTestDatabaseUrl } from './env';

async function ensureDatabaseExists(databaseUrl: string, dbName: string): Promise<void> {
    const probe = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
    try {
        await probe.$queryRaw`SELECT 1`;
        return;
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const isMissingDb = message.includes('does not exist') || message.includes('P1003');
        if (!isMissingDb) {
            throw new Error(
                `PostgreSQL is not reachable at ${databaseUrl}. Start it with "docker compose up -d".\n${message}`,
            );
        }
    } finally {
        await probe.$disconnect();
    }

    const adminUrl = new URL(databaseUrl);
    adminUrl.pathname = '/postgres';
    const admin = new PrismaClient({ datasources: { db: { url: adminUrl.toString() } } });
    try {
        await admin.$executeRawUnsafe(`CREATE DATABASE "${dbName}"`);
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (!message.includes('already exists')) {
            throw error;
        }
    } finally {
        await admin.$disconnect();
    }
}

export default async function setup(): Promise<void> {
    const repoRoot = process.cwd();
    if (!existsSync(resolve(repoRoot, 'prisma/schema'))) {
        throw new Error(`Run bun run test:db from the backend repo root. cwd is ${repoRoot}`);
    }

    const databaseUrl = resolveTestDatabaseUrl();
    const dbName = assertSafeTestDatabaseUrl(databaseUrl);
    process.env.DATABASE_URL = databaseUrl;

    await ensureDatabaseExists(databaseUrl, dbName);

    execFileSync('bunx', ['prisma', 'migrate', 'deploy', '--schema', 'prisma/schema'], {
        cwd: repoRoot,
        env: { ...process.env, DATABASE_URL: databaseUrl },
        stdio: 'pipe',
    });
}
