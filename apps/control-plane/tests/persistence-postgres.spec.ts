/**
 * Befunde aus dem Audit der Persistenz, gegen Postgres (Migrationen 0027 und
 * 0028 und die Repositories in `src/infra/pg`):
 *
 *  - Unique-Verletzungen kommen als `ConflictError` an, nicht als roher
 *    `pg`-Fehler.
 *  - Ein zweiter Widerruf, eine unbekannte App beim Setzen der Zeiger und ein
 *    abgeschlossener Agent-Lauf verhalten sich wie im Speicher.
 *  - App-Rollen: USAGE faellt mit dem letzten SELECT, fremde Funktionen sind
 *    nicht fuer PUBLIC ausfuehrbar, Grenzen pro Rolle, kein Recht auf public.
 *  - Das Audit-Log laesst sich nicht aendern.
 *  - Ereignisse werden in der Reihenfolge ihrer Nummer sichtbar; der
 *    Migrations-Laeufer laeuft nicht doppelt.
 *
 * Laeuft gegen die Instanz aus `docker-compose.yml`; ist sie nicht
 * erreichbar, ueberspringt sie sich.
 */

import type { Pool } from 'pg';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp, grant, revoke, systemClock, uuidIds } from '../src/domain';
import type { DomainContext } from '../src/domain';
import { ConflictError, NotFoundError } from '../src/domain/errors';
import { createPipeline } from '../src/domain/review-gate';
import {
  createRecordingBackend,
  createRecordingGatewayConfigStore,
  createRecordingRepositoryBackend,
} from '../src/infra/memory/doubles';
import {
  createAgentIdentityRepository,
  createAgentRunRepository,
  createAppRepository,
  createAuditRepository,
  createDeploymentRepository,
  createEventRepository,
  createGrantRepository,
  createGroupRepository,
  createPgProvisioner,
  migrate,
} from '../src/infra/pg';
import { EVENT_SEQ_LOCK } from '../src/infra/pg/events';
import { MIGRATION_LOCK } from '../src/infra/pg/migrate';
import {
  freshDatabase,
  postgresReachable,
  sqlError,
  OWNER_DATABASE_URL,
  type PgFixture,
} from './pg-helpers';
import { admin, manifest, testGatewaySettings, TEST_MASTER_SECRET } from './helpers';

const reachable = await postgresReachable();

const appDatabaseHost = (() => {
  const url = new URL(OWNER_DATABASE_URL);
  return `${url.host}${url.pathname}`;
})();

describe.skipIf(!reachable)('Persistenz gegen Postgres', () => {
  let db: PgFixture;
  let ctx: DomainContext;

  beforeEach(async () => {
    db = await freshDatabase();
    ctx = {
      apps: createAppRepository(db.pool),
      deployments: createDeploymentRepository(db.pool),
      grants: createGrantRepository(db.pool),
      groups: createGroupRepository(db.pool),
      audit: createAuditRepository(db.pool),
      agents: createAgentIdentityRepository(db.pool),
      clock: systemClock,
      ids: uuidIds,
      backend: createRecordingBackend(),
      gatewayConfig: createRecordingGatewayConfigStore(),
      gatewaySettings: testGatewaySettings(),
      repositories: createRecordingRepositoryBackend(),
      reviewGate: createPipeline([]),
      provisioner: createPgProvisioner(db.pool, {
        appDsnTemplate: ({ role, password }) =>
          `postgres://${role}:${encodeURIComponent(password)}@${appDatabaseHost}`,
      }),
      authMasterSecret: TEST_MASTER_SECRET,
    };
  });

  afterEach(async () => {
    await db.close();
  });

  /** Legt eine App an und gibt eine Verbindung mit ihrer eigenen Rolle zurueck. */
  async function setupApp(name: string): Promise<{ db: Pool; id: string }> {
    await createApp(ctx, { actor: admin, name, manifest: manifest(name) });
    const app = await ctx.apps.findByName(name);
    if (app === null) throw new Error(`App ${name} wurde nicht angelegt`);
    const { dsn } = await ctx.provisioner.provision({
      schemaName: app.schemaName,
      dbRole: app.dbRole,
    });
    return { db: db.connectAs(dsn), id: app.id };
  }

  async function hasUsage(role: string, schema: string): Promise<boolean> {
    const { rows } = await db.pool.query<{ ok: boolean }>(
      'SELECT has_schema_privilege($1, $2, $3) AS ok',
      [role, schema, 'USAGE'],
    );
    return rows[0]?.ok === true;
  }

  describe('Unique-Verletzungen sind Konflikte', () => {
    it('bei App, Deployment-Version, Agent-Name und aktiver Freigabe', async () => {
      const { id } = await setupApp('crm');
      const app = await ctx.apps.findByName('crm');
      if (app === null) throw new Error('App fehlt');

      await expect(
        ctx.apps.create({
          name: 'crm',
          displayName: 'CRM',
          category: null,
          manifest: app.manifest,
          source: app.source,
          schemaName: 'app_crm_x',
          dbRole: 'app_crm_x',
          createdBy: 'user:u-admin',
        }),
      ).rejects.toBeInstanceOf(ConflictError);

      const deployment = { appId: id, version: '1.0.0', gitSha: 'abcdef1', requestedBy: 'x' };
      const first = await ctx.deployments.create(deployment);
      await ctx.deployments.patch(first.id, { status: 'blocked' });
      // Eine blockierte Version erneut einreichen: Konflikt, kein 500.
      const error = await ctx.deployments.create(deployment).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ConflictError);
      expect((error as Error).message).not.toMatch(/deployments_app_id_version_key|duplicate key/);

      const agent = {
        name: 'helper',
        displayName: 'Helper',
        oauthClientId: 'client-1',
        oauthClientSecretHash: 'hash',
        ownerUserId: 'u-admin',
      };
      await ctx.agents.create(agent);
      await expect(
        ctx.agents.create({ ...agent, oauthClientId: 'client-2' }),
      ).rejects.toBeInstanceOf(ConflictError);

      // Zwei gleichzeitige Freigaben: beide kommen an der Vorpruefung vorbei,
      // der Index laesst nur eine durch.
      const entry = {
        subject: { kind: 'user' as const, id: 'u-lena' },
        verb: 'read' as const,
        resource: { kind: 'app' as const, id },
        grantedBy: 'x',
      };
      const results = await Promise.allSettled([
        ctx.grants.insert(entry),
        ctx.grants.insert(entry),
      ]);
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      const rejected = results.find((r) => r.status === 'rejected');
      expect(rejected?.status === 'rejected' && rejected.reason).toBeInstanceOf(ConflictError);
    });
  });

  describe('dieselbe Semantik wie im Speicher', () => {
    it('widerruft nur einmal und setzt keine Zeiger auf eine unbekannte App', async () => {
      const entry = await ctx.grants.insert({
        subject: { kind: 'user', id: 'u-lena' },
        verb: 'read',
        resource: { kind: 'app', id: '*' },
        grantedBy: 'x',
      });
      await ctx.grants.revoke(entry.id, 'user:a', new Date());
      await expect(ctx.grants.revoke(entry.id, 'user:b', new Date())).rejects.toBeInstanceOf(
        NotFoundError,
      );

      await expect(
        ctx.apps.setDeploymentPointers('00000000-0000-4000-8000-000000000000', null, null),
      ).rejects.toBeInstanceOf(NotFoundError);
      await expect(ctx.apps.setDeploymentPointers('kein-uuid', null, null)).rejects.toBeInstanceOf(
        NotFoundError,
      );
    });

    it('ueberschreibt einen abgeschlossenen Agent-Lauf nicht', async () => {
      await ctx.agents.create({
        name: 'helper',
        displayName: 'Helper',
        oauthClientId: 'client-1',
        oauthClientSecretHash: 'hash',
        ownerUserId: 'u-admin',
      });
      const runs = createAgentRunRepository(db.pool);
      const run = await runs.create({
        agentName: 'helper',
        triggerKind: 'manual',
        trigger: { kind: 'user', id: 'u-admin', email: null },
        source: null,
        sourceApp: null,
        sourcePath: null,
        prompt: 'hallo',
        usedApps: [],
        dedupeKey: null,
      });
      if (run === null) throw new Error('Lauf fehlt');
      const t0 = new Date();
      await runs.claimNext({ now: t0, leaseUntil: new Date(t0.getTime() - 1) });
      expect(await runs.failExpired(new Date(t0.getTime() + 1000), 'expired', 'lease ended')).toBe(
        1,
      );

      const late = await runs.update(run.id, { status: 'succeeded', result: 'zu spaet', steps: 3 });
      expect(late.status).toBe('failed');
      expect(late.errorCode).toBe('expired');
      expect(late.result).toBeNull();
      expect((await runs.update(run.id, { steps: 9 })).steps).toBe(0);
      expect((await runs.findById(run.id))?.status).toBe('failed');
    });
  });

  describe('App-Rollen (Migration 0027)', () => {
    it('nimmt USAGE erst mit dem letzten SELECT im Schema zurueck', async () => {
      const projects = await setupApp('projects');
      const crm = await setupApp('crm');
      await projects.db.query('CREATE TABLE items (id int primary key)');
      await projects.db.query('CREATE TABLE tags (id int primary key)');

      const a = await grant(ctx, {
        actor: admin,
        subject: { kind: 'app', id: 'crm' },
        verb: 'read',
        resource: { kind: 'table', id: 'projects.items' },
      });
      const b = await grant(ctx, {
        actor: admin,
        subject: { kind: 'app', id: 'crm' },
        verb: 'read',
        resource: { kind: 'table', id: 'projects.tags' },
      });
      expect(await hasUsage('app_crm', 'app_projects')).toBe(true);

      await revoke(ctx, { actor: admin, grantId: a.id });
      // Eine Freigabe im Schema ist noch offen: USAGE bleibt.
      expect(await hasUsage('app_crm', 'app_projects')).toBe(true);
      await crm.db.query('SELECT * FROM app_projects.tags');

      await revoke(ctx, { actor: admin, grantId: b.id });
      expect(await hasUsage('app_crm', 'app_projects')).toBe(false);
      expect(await sqlError(crm.db, 'SELECT * FROM app_projects.tags')).toContain(
        'permission denied for schema app_projects',
      );
    });

    it('widerruft auch, wenn die App ihre Tabelle inzwischen geloescht hat', async () => {
      const projects = await setupApp('projects');
      await setupApp('crm');
      await projects.db.query('CREATE TABLE items (id int primary key)');
      const granted = await grant(ctx, {
        actor: admin,
        subject: { kind: 'app', id: 'crm' },
        verb: 'read',
        resource: { kind: 'table', id: 'projects.items' },
      });
      await projects.db.query('DROP TABLE items');

      const revoked = await revoke(ctx, { actor: admin, grantId: granted.id });
      expect(revoked.revokedAt).not.toBeNull();
      expect(await hasUsage('app_crm', 'app_projects')).toBe(false);
    });

    it('gibt einer fremden App kein EXECUTE auf Funktionen, die eine App anlegt', async () => {
      const projects = await setupApp('projects');
      const crm = await setupApp('crm');
      await projects.db.query(
        `CREATE FUNCTION app_projects.geheim() RETURNS int LANGUAGE sql AS 'SELECT 42'`,
      );
      // Die App selbst ruft ihre Funktion.
      const own = await projects.db.query<{ v: number }>('SELECT app_projects.geheim() AS v');
      expect(own.rows[0]?.v).toBe(42);

      const { rows } = await db.pool.query<{ ok: boolean }>(
        // Ueber die oid: Die Control Plane selbst hat kein USAGE auf das
        // Schema und koennte den Namen nicht aufloesen.
        `SELECT has_function_privilege('app_crm', p.oid, 'EXECUTE') AS ok
           FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE n.nspname = 'app_projects' AND p.proname = 'geheim'`,
      );
      expect(rows[0]?.ok).toBe(false);
      // Auch mit USAGE auf das Schema (nach einer Freigabe) nicht.
      await projects.db.query('CREATE TABLE items (id int primary key)');
      await grant(ctx, {
        actor: admin,
        subject: { kind: 'app', id: 'crm' },
        verb: 'read',
        resource: { kind: 'table', id: 'projects.items' },
      });
      expect(await sqlError(crm.db, 'SELECT app_projects.geheim()')).toContain(
        'permission denied for function geheim',
      );
    });

    it('setzt Grenzen pro Rolle und laesst keinen Zugriff auf public', async () => {
      const crm = await setupApp('crm');
      const { rows } = await db.pool.query<{ rolconnlimit: number; rolconfig: string[] }>(
        `SELECT rolconnlimit, rolconfig FROM pg_roles WHERE rolname = 'app_crm'`,
      );
      expect(rows[0]?.rolconnlimit).toBe(20);
      expect(rows[0]?.rolconfig).toEqual(
        expect.arrayContaining([
          'statement_timeout=60s',
          'idle_in_transaction_session_timeout=60s',
        ]),
      );
      const timeout = await crm.db.query<{ statement_timeout: string }>('SHOW statement_timeout');
      expect(timeout.rows[0]?.statement_timeout).toBe('1min');

      expect(await hasUsage('app_crm', 'public')).toBe(false);
      expect(await sqlError(crm.db, 'SELECT * FROM public.apps')).toContain(
        'permission denied for schema public',
      );
      // Die Control Plane selbst arbeitet weiter in public.
      const own = await db.pool.query<{ n: number }>('SELECT count(*)::int AS n FROM public.apps');
      expect(own.rows[0]?.n).toBe(1);
    });
  });

  describe('Audit-Log (Migration 0028)', () => {
    it('nimmt Eintraege an und lehnt UPDATE, DELETE und TRUNCATE ab', async () => {
      await ctx.audit.append({
        occurredAt: new Date(),
        actor: { kind: 'user', id: 'u-admin' },
        action: 'grant',
        resource: null,
        outcome: 'allowed',
        reason: null,
        detail: {},
        correlationId: null,
      });
      expect(await ctx.audit.list(10)).toHaveLength(1);

      expect(await sqlError(db.pool, `UPDATE audit_log SET outcome = 'denied'`)).toContain(
        'append-only',
      );
      expect(await sqlError(db.pool, 'DELETE FROM audit_log')).toContain('append-only');
      expect(await sqlError(db.pool, 'TRUNCATE audit_log')).toContain('append-only');
      expect(await ctx.audit.list(10)).toHaveLength(1);

      const { rows } = await db.pool.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM pg_indexes WHERE indexname = 'audit_log_occurred_idx'`,
      );
      expect(rows[0]?.n).toBe(1);
    });
  });

  describe('Reihenfolge und Sperren', () => {
    it('vergibt die naechste Ereignis-Nummer erst, wenn die vorige sichtbar ist', async () => {
      await setupApp('wiki');
      const events = createEventRepository(db.pool);
      const event = (id: string) => ({
        app: 'wiki',
        eventId: id,
        type: 'page.created',
        object: `wiki:page:${id}`,
        title: 'Seite',
        path: '/p',
        actor: null,
        audience: [],
        importance: 'normal' as const,
        occurredAt: new Date(),
      });

      // Ein Schreiber haelt die Sperre in einer offenen Transaktion, wie
      // `insert` selbst, und hat seine Nummer schon gezogen.
      const holder = await db.pool.connect();
      try {
        await holder.query('BEGIN');
        await holder.query('SELECT pg_advisory_xact_lock($1, $2)', [...EVENT_SEQ_LOCK]);
        const { rows } = await holder.query<{ seq: string }>(
          `INSERT INTO events (app_name, event_id, type, object, title, path, audience, importance, occurred_at)
           VALUES ('wiki', 'a', 'page.created', 'wiki:page:a', 'Seite', '/p', '{}', 'normal', now())
           RETURNING seq`,
        );
        const first = Number(rows[0]?.seq);

        let done = false;
        const second = events.insert(event('b'), []).then((stored) => {
          done = true;
          return stored;
        });
        await new Promise((resolve) => setTimeout(resolve, 300));
        // Solange die erste Nummer nicht committet ist, wartet die zweite.
        expect(done).toBe(false);
        expect(await events.maxSeq()).toBe(0);

        await holder.query('COMMIT');
        const stored = await second;
        expect(stored?.seq).toBeGreaterThan(first);
      } finally {
        holder.release();
      }
    });

    it('wartet mit dem Migrieren, solange ein anderer Lauf die Sperre haelt', async () => {
      // Ein zweiter Container migriert gerade.
      const other = await db.pool.connect();
      try {
        await other.query('SELECT pg_advisory_lock($1, $2)', [...MIGRATION_LOCK]);
        let done = false;
        const run = migrate().then((ran) => {
          done = true;
          return ran;
        });
        await new Promise((resolve) => setTimeout(resolve, 300));
        expect(done).toBe(false);

        await other.query('SELECT pg_advisory_unlock($1, $2)', [...MIGRATION_LOCK]);
        // `freshDatabase` hat schon alles angewandt: nichts Neues.
        expect(await run).toEqual([]);
      } finally {
        other.release();
      }

      // Zwei gleichzeitige Laeufe scheitern nicht aneinander, und keiner
      // laesst seine Sperre liegen.
      const [a, b] = await Promise.all([migrate(), migrate()]);
      expect([...a, ...b]).toEqual([]);
      const { rows } = await db.pool.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM pg_locks
          WHERE locktype = 'advisory'
            AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`,
      );
      expect(rows[0]?.n).toBe(0);
    });
  });
});

describe.skipIf(reachable)('Persistenz ohne Test-Postgres', () => {
  it('uebersprungen: docker compose -f apps/control-plane/docker-compose.yml up -d', () => {
    expect(reachable).toBe(false);
  });
});
