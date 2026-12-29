/** @type {import('ts-jest').JestConfigWithTsJest} */
module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  roots: ['<rootDir>/src/__tests__'],
  testMatch: ['**/*.test.ts'],
  // Doc: The #117 migration test needs a real Postgres; it runs only with npm run test:migration.
  testPathIgnorePatterns: ['/node_modules/', '/src/__tests__/migration/'],
  moduleFileExtensions: ['ts', 'js', 'json'],
};
