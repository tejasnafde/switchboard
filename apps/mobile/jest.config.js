/**
 * Component tests for the mobile app.
 *
 * WHY a second runner. The root vitest suite covers `src/shared` and the app's
 * pure `lib/*` modules, but it cannot load anything that imports react-native -
 * RN ships Flow-typed source that vitest will not transform. That is precisely
 * why so much logic was extracted out of `.tsx` files, and it left everything
 * above the render boundary untested. jest-expo carries the RN transform and the
 * native-module mocks, so screens and components can actually be rendered.
 *
 * Division of labour: vitest for pure logic (fast, no RN), jest for `.tsx`.
 * Tests live in `__tests__` so vitest's `tests/unit/**` glob never picks them up.
 */
module.exports = {
  preset: 'jest-expo',
  // The app reaches src/shared through this alias in babel and tsconfig; jest
  // resolves modules itself, so it needs telling separately.
  moduleNameMapper: {
    '^@shared/(.*)$': '<rootDir>/../../src/shared/$1',
    // The 3 MB visual host page is an asset; tests need only a module id.
    '\\.html$': '<rootDir>/src/test/asset-stub.js',
    '\\.sblib$': '<rootDir>/src/test/asset-stub.js',
  },
  setupFilesAfterEnv: ['<rootDir>/jest.setup.js'],
  testMatch: ['<rootDir>/src/**/__tests__/**/*.test.{ts,tsx}'],
  // jest-expo's own patterns, with one more package let through: its published
  // files keep `import` for React Native's codegen. Never replace them with a
  // copy, because the preset also stops babel from transforming its own presets.
  transformIgnorePatterns: require('jest-expo/jest-preset').transformIgnorePatterns.map((pattern) =>
    pattern.replace('(?!', '(?!@bsky\\.app/react-native-uitextview|'),
  ),
  // The first test in a file pays the cold RN transform; on a loaded CI runner
  // that alone passed jest's 5 s default (MergeBackSheet, 2026-10-09).
  testTimeout: 15000,
  clearMocks: true,
}
