/** @type {import('ts-jest').JestConfigWithTsJest} */
// Doc: #117 migration test against a real Postgres (src/__tests__/migration). Not run by `npm test` or CI.
// Run: MIGRATION_TEST_DATABASE_URL=postgresql://user@localhost:5432/postgres npm run test:migration
module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  roots: ['<rootDir>/src/__tests__/migration'],
  testMatch: ['**/*.migration.test.ts'],
  moduleFileExtensions: ['ts', 'js', 'json'],
};
