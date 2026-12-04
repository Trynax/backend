import { resolveTestDatabaseUrl } from './env';

process.env.PORT ??= '4000';
process.env.NODE_ENV ??= 'test';
process.env.DATABASE_URL = resolveTestDatabaseUrl();
