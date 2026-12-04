const DEFAULT_LOCAL_TEST_DATABASE_URL = 'postgresql://backend:let-me-in@127.0.0.1:5431/frontier_db_test?schema=public';
const SAFE_TEST_DB_NAME = /(?:^|[_-])(test|ci|e2e)(?:$|[_-])|test$|_ci$|_e2e$/i;
const VALID_DB_IDENTIFIER = /^[a-zA-Z0-9_]+$/;

export function extractDatabaseName(databaseUrl: string): string {
    const parsed = new URL(databaseUrl);
    const dbName = parsed.pathname.replace(/^\/+/, '');
    if (!dbName || !VALID_DB_IDENTIFIER.test(dbName)) {
        throw new Error(`Invalid PostgreSQL database name in DATABASE_URL: "${dbName}"`);
    }
    return dbName;
}

export function assertSafeTestDatabaseUrl(databaseUrl: string): string {
    const dbName = extractDatabaseName(databaseUrl);
    if (!SAFE_TEST_DB_NAME.test(dbName)) {
        throw new Error(
            `Refusing to run DB integration tests against non-test database "${dbName}". ` +
                'Point TEST_DATABASE_URL (or DATABASE_URL) at a database whose name includes test, ci, or e2e.',
        );
    }
    return dbName;
}

/**
 * Resolves an isolated PostgreSQL URL for DB integration tests.
 * - Uses `TEST_DATABASE_URL` verbatim when set (still validated as a test DB name).
 * - Uses `DATABASE_URL` when its database name already identifies a test/CI DB.
 * - Otherwise rewrites the database name to `frontier_db_test` on the same Postgres host/port
 *   so local dev data in `database` is never truncated.
 */
export function resolveTestDatabaseUrl(): string {
    if (process.env.TEST_DATABASE_URL) {
        assertSafeTestDatabaseUrl(process.env.TEST_DATABASE_URL);
        return process.env.TEST_DATABASE_URL;
    }

    if (process.env.DATABASE_URL) {
        const parsed = new URL(process.env.DATABASE_URL);
        const currentName = parsed.pathname.replace(/^\/+/, '');
        if (currentName && SAFE_TEST_DB_NAME.test(currentName)) {
            assertSafeTestDatabaseUrl(process.env.DATABASE_URL);
            return process.env.DATABASE_URL;
        }
        parsed.pathname = '/frontier_db_test';
        const rewritten = parsed.toString();
        assertSafeTestDatabaseUrl(rewritten);
        return rewritten;
    }

    return DEFAULT_LOCAL_TEST_DATABASE_URL;
}
