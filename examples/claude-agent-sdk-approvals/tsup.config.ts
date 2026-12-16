import { defineConfig } from 'tsup';

// One entry point per process of the demo: the agent, the worker, the approver, the fake model and the demo
// that starts them. Dependencies stay external: node resolves them from node_modules.
export default defineConfig({
  entry: {
    'bin/agent': 'src/bin/agent.ts',
    'bin/worker': 'src/bin/worker.ts',
    'bin/approve': 'src/bin/approve.ts',
    'bin/model': 'src/bin/model.ts',
    'bin/demo': 'src/bin/demo.ts',
  },
  format: ['esm'],
  platform: 'node',
  dts: false,
  sourcemap: true,
  clean: true,
  target: 'es2022',
});
