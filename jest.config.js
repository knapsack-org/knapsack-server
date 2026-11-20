/** Unit tests: every *.spec.ts under apps/, libs/ and scripts/. e2e lives in test/ (jest.e2e.config.js). */
const { existsSync } = require('node:fs');
const { join } = require('node:path');

// Jest rejects a missing root, and apps/ only exists once the Phase 1 lanes land.
const roots = ['apps', 'libs', 'scripts'].filter((dir) => existsSync(join(__dirname, dir))).map((dir) => `<rootDir>/${dir}`);

const moduleNameMapper = {
  '^@ks/([a-z-]+)$': '<rootDir>/libs/$1/src',
};

/** @type {import('jest').Config} */
module.exports = {
  testEnvironment: 'node',
  roots,
  testMatch: ['**/*.spec.ts'],
  transform: {
    '^.+\.ts$': ['ts-jest', { tsconfig: '<rootDir>/tsconfig.spec.json' }],
  },
  moduleFileExtensions: ['ts', 'js', 'json'],
  moduleNameMapper,
  collectCoverageFrom: ['libs/**/*.ts', 'apps/**/*.ts', '!**/*.spec.ts', '!**/index.ts', '!**/main.ts'],
};
module.exports.moduleNameMapper = moduleNameMapper;
