import { defineConfig } from 'vitest/config'
import base from './vitest.config'

// Local perf benchmark, not part of npm test. Run:
//   npx vitest run --config vitest.bench.config.ts --maxWorkers=2
export default defineConfig({
  ...base,
  test: { ...base.test, include: ['tests/bench/**/*.test.ts'], testTimeout: 600_000 },
})
