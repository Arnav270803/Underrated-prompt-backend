import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts', 'infra/test/**/*.test.ts'],
    environment: 'node',
    // Each test file starts its own in-memory PostgreSQL (PGlite), which takes a moment.
    testTimeout: 30_000,
    hookTimeout: 60_000,
    // PGlite instances are memory-hungry; a few files at a time is plenty on a laptop.
    maxWorkers: 3,
  },
})
