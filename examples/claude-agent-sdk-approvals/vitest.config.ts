import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts', 'test/**/*.test.ts'],
    // The end-to-end tests start separate node processes from the built entry points.
    globalSetup: ['./test/build.ts'],
    // Each end-to-end case runs the real Claude Code CLI through up to three model turns.
    testTimeout: 120_000,
    hookTimeout: 120_000,
    coverage: {
      provider: 'v8',
      reporter: ['text'],
      include: ['src/**/*.ts'],
      exclude: [
        'src/**/*.test.ts',
        'src/bin/agent.ts',
        'src/bin/worker.ts',
        'src/bin/approve.ts',
        'src/bin/model.ts',
        'src/bin/demo.ts',
      ],
      thresholds: {
        lines: 80,
        functions: 80,
        branches: 80,
        statements: 80,
      },
    },
  },
});
