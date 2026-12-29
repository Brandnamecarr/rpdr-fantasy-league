# Recipe: Change the Database Schema

> Prisma migrations. Source of truth: `prisma/schema.prisma` and `prisma/migrations/`. Production applies migrations automatically on container start (`entrypoint.sh` → `prisma migrate deploy`).

1. Edit `prisma/schema.prisma`. Match the existing conventions:
   - `camelCase` fields.
   - `@default` values on new columns, so existing rows stay valid.
   - Indexes on lookup columns such as `@@index([franchise, season])`.
   - `@@unique` where code relies on there being only one row.
2. Create the migration against your **local** database (with `DATABASE_URL` in `.env`):
   ```bash
   ./prisma/doPrismaMigration.sh <snake_case_name>   # = prisma migrate dev --name X && prisma generate
   ```
   On Windows, use `prisma\doPrismaMigration.bat`.
3. Read the generated `prisma/migrations/<timestamp>_<name>/migration.sql`. Look for `DROP` statements and for `NOT NULL` columns without a default; either would break production data.
4. Commit `schema.prisma` and the new migration folder together. Never edit a migration that has already been applied.
5. If the change affects a shape the web uses, update `rpdr-fantasy-web/src/components/utilities/types.ts` too (see [../contracts.md](../contracts.md)).
6. If you add or remove a table, add or remove its entry in `DUMP_TABLES` in `src/services/admin.service.ts` (in foreign-key order, parents first) and its key in `DatabaseDumpTables` in `src/types/api-types.ts`, so backups and restores cover it. `npm run build` fails until both match the schema. Separately, add a `TABLE_REGISTRY` entry in the same file if the table should appear in the admin Database tab; that list isn't checked.
7. Link new tables by ID with a real foreign key and pick `onDelete` on purpose (see [../data-model.md](../data-model.md)). If a response needs names, add an include and mapper to `src/util/relations/views.ts`.
8. A migration that reshapes existing data should check its input first and stop with a clear message (see `20261229120000_real_relations`), and get a real-database test like `src/__tests__/migration/` (`npm run test:migration`).
9. Update [../data-model.md](../data-model.md) if the change adds a concept or a new kind of join.
