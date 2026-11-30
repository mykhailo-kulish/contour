// Apply the schema idempotently (Local start composition), then any one-time data migration not yet
// recorded in contour_schema_migration. Everything runs in one transaction under an advisory lock,
// so two engines starting at once never both run a backfill.
import { pool, withTransaction } from "../core/db.js";
import { PROVENANCE_BACKFILL_ID, PROVENANCE_BACKFILL_SQL, SCHEMA_SQL } from "../core/schema.js";

const MIGRATION_LOCK = 0x436f6e6d; // "Conm"

const DATA_MIGRATIONS: { id: string; sql: string }[] = [
  { id: PROVENANCE_BACKFILL_ID, sql: PROVENANCE_BACKFILL_SQL },
];

export async function migrate(): Promise<void> {
  await withTransaction(async (c) => {
    await c.query("SELECT pg_advisory_xact_lock($1)", [MIGRATION_LOCK]);
    await c.query(SCHEMA_SQL);
    for (const m of DATA_MIGRATIONS) {
      const done = await c.query("SELECT 1 FROM contour_schema_migration WHERE id = $1", [m.id]);
      if (done.rowCount) continue;
      await c.query(m.sql);
      await c.query("INSERT INTO contour_schema_migration (id) VALUES ($1)", [m.id]);
    }
  });
}

// Allow running directly: `node dist/server/migrate.js`
if (import.meta.url === `file://${process.argv[1]}`) {
  migrate()
    .then(() => { console.log("schema applied"); return pool.end(); })
    .then(() => process.exit(0))
    .catch((e) => { console.error(e); process.exit(1); });
}
