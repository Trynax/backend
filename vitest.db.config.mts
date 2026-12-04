import { defineConfig } from 'vitest/config';

export default defineConfig({
    resolve: {
        // Vite would load graphql's ESM build for source files while Apollo loads the CJS build,
        // and graphql rejects schema objects that come from the other copy.
        alias: [{ find: /^graphql$/, replacement: 'graphql/index.js' }],
    },
    test: {
        environment: 'node',
        include: ['test/db/**/*.db.ts'],
        fileParallelism: false,
        sequence: { concurrent: false },
        testTimeout: 60_000,
        hookTimeout: 60_000,
        globalSetup: ['./test/db/global-setup.ts'],
        setupFiles: ['/test/db/setup.ts'],
    },
});
