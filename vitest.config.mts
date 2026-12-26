import { configDefaults, defineConfig } from 'vitest/config'
import { TEST_BUILD_ID } from './tests/fixtures/build-stamp.mts'
import { NEEDS_MAC } from './tests/fixtures/needs-mac.mts'
import { SHELL_TEST_TIMEOUT_MS } from './tests/fixtures/timeouts.mts'

export default defineConfig({
  define: {
    __BUILD_ID__: JSON.stringify(TEST_BUILD_ID)
  },
  test: {
    testTimeout: SHELL_TEST_TIMEOUT_MS,
    hookTimeout: SHELL_TEST_TIMEOUT_MS,
    globalSetup: ['tests/global-setup.ts'],
    setupFiles: ['tests/setup.ts'],
    include: ['tests/**/*.test.ts', 'selfcheck/**/*.test.ts'],
    exclude: [...configDefaults.exclude, ...(process.platform === 'linux' ? NEEDS_MAC : [])]
  }
})
