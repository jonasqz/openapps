/**
 * Migrations-Laeufer. Vorwaerts, in Nummernfolge, jede genau einmal. Es gibt
 * absichtlich kein "down": eine Korrektur ist eine neue Migration.
 *
 * Aufruf: `pnpm --filter @openapps/control-plane migrate`
 */

import { readdir, readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import type pg from 'pg';
import { getPool } from './pool';

const MIGRATIONS_DIR = path.join(process.cwd(), 'migrations');

/**
 * Schluessel der Advisory-Sperre um den ganzen Lauf. Zwei int4: 0x6f61
 * ("oa") fuer openapps, 0 fuer die Migrationen (siehe auch `events.ts`).
 */
export const MIGRATION_LOCK: readonly [number, number] = [0x6f61, 0];

export async function migrate(): Promise<readonly string[]> {
  const pool = getPool();
  // Eine Verbindung fuer den ganzen Lauf: Die Sperre gilt pro Sitzung.
  // Starten zwei Container gleichzeitig (Rolling Deploy, zwei Repliken),
  // wartet der zweite hier, bis der erste fertig ist, und liest danach den
  // neuen Stand von `schema_migrations` — statt dieselbe Migration ein
  // zweites Mal anzufangen und am Primaerschluessel oder an einem
  // `CREATE TABLE` zu scheitern.
  const client = await pool.connect();
  let locked = false;
  try {
    await client.query('SELECT pg_advisory_lock($1, $2)', [...MIGRATION_LOCK]);
    locked = true;
    return await applyPending(client);
  } finally {
    if (locked) {
      await client.query('SELECT pg_advisory_unlock($1, $2)', [...MIGRATION_LOCK]).catch(() => {
        // Schlaegt das Freigeben fehl, ist die Verbindung kaputt; mit dem
        // Ende der Sitzung faellt die Sperre ohnehin.
      });
    }
    client.release();
  }
}

async function applyPending(client: pg.PoolClient): Promise<readonly string[]> {
  await client.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      name       text        PRIMARY KEY,
      checksum   text        NOT NULL,
      applied_at timestamptz NOT NULL DEFAULT now()
    )`);

  const files = (await readdir(MIGRATIONS_DIR))
    .filter((f) => f.endsWith('.sql'))
    .sort((a, b) => a.localeCompare(b));

  const { rows } = await client.query<{ name: string; checksum: string }>(
    `SELECT name, checksum FROM schema_migrations`,
  );
  const applied = new Map(rows.map((r) => [r.name, r.checksum]));
  const ran: string[] = [];

  for (const file of files) {
    const sql = await readFile(path.join(MIGRATIONS_DIR, file), 'utf8');
    const checksum = createHash('sha256').update(sql).digest('hex');
    const previous = applied.get(file);

    if (previous !== undefined) {
      if (previous !== checksum) {
        // Eine bereits gelaufene Migration wurde geaendert. Das ist der Fehler,
        // den CLAUDE.md ausschliesst, und er bricht hier ab statt still zu
        // divergieren.
        throw new Error(
          `migration ${file} was changed after it was applied. Existing migrations stay unchanged; create a new one.`,
        );
      }
      continue;
    }

    try {
      await client.query('BEGIN');
      await client.query(sql);
      await client.query(`INSERT INTO schema_migrations (name, checksum) VALUES ($1, $2)`, [
        file,
        checksum,
      ]);
      await client.query('COMMIT');
      ran.push(file);
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw new Error(`migration ${file} failed: ${String(error)}`);
    }
  }

  return ran;
}

const invokedDirectly = process.argv[1] !== undefined && process.argv[1].endsWith('migrate.ts');
if (invokedDirectly) {
  migrate()
    .then((ran) => {
      process.stdout.write(
        ran.length === 0 ? 'no new migration\n' : `applied: ${ran.join(', ')}\n`,
      );
      return getPool().end();
    })
    .catch((error: unknown) => {
      process.stderr.write(`${String(error)}\n`);
      process.exitCode = 1;
    });
}
