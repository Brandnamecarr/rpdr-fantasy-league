import { readFileSync } from 'fs';
import path from 'path';

// Doc: #117: scripts/relations-audit.sql must run exactly the checks the migration's preflight runs.
const ROOT = path.resolve(__dirname, '../..');
const preflight = (file: string) => {
    const sql = readFileSync(path.join(ROOT, file), 'utf8');
    const start = sql.indexOf('DO $preflight$');
    const end = sql.indexOf('END $preflight$;');
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    return sql.slice(start, end);
};

it('the relations audit runs the same checks as the #117 migration preflight', () => {
    expect(preflight('scripts/relations-audit.sql'))
        .toBe(preflight('prisma/migrations/20261229120000_real_relations/migration.sql'));
});
