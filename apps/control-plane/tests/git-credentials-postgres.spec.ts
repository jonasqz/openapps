/**
 * Ausgestellte Git-Zugaenge gegen echtes Postgres (Migration 0026): Die
 * Grenzen stehen in der Tabelle, nicht nur in der Domaene. Laeuft gegen die
 * Instanz aus `docker-compose.yml`; ist sie nicht erreichbar, ueberspringt
 * sich die Datei.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createApp,
  gitTokenHash,
  grant,
  issueGitCredential,
  revoke,
  systemClock,
  uuidIds,
  type Actor,
  type DomainContext,
} from '../src/domain';
import { createPipeline } from '../src/domain/review-gate';
import {
  createRecordingBackend,
  createRecordingGatewayConfigStore,
  createRecordingProvisioner,
  createRecordingRepositoryBackend,
  type RecordingRepositoryBackend,
} from '../src/infra/memory/doubles';
import {
  createAgentIdentityRepository,
  createAppRepository,
  createAuditRepository,
  createDeploymentRepository,
  createGitCredentialRepository,
  createGrantRepository,
  createGroupRepository,
} from '../src/infra/pg';
import { freshDatabase, postgresReachable, sqlError, type PgFixture } from './pg-helpers';
import { admin, manifest, testGatewaySettings, TEST_MASTER_SECRET } from './helpers';

const reachable = await postgresReachable();

const builder: Actor = { kind: 'agent', id: 'builder' };

describe.skipIf(!reachable)('Git-Zugaenge gegen Postgres', () => {
  let db: PgFixture;
  let ctx: DomainContext;
  let repositories: RecordingRepositoryBackend;

  beforeEach(async () => {
    db = await freshDatabase();
    repositories = createRecordingRepositoryBackend();
    ctx = {
      apps: createAppRepository(db.pool),
      deployments: createDeploymentRepository(db.pool),
      grants: createGrantRepository(db.pool),
      groups: createGroupRepository(db.pool),
      audit: createAuditRepository(db.pool),
      agents: createAgentIdentityRepository(db.pool),
      clock: systemClock,
      ids: uuidIds,
      appsDomain: 'apps.example.com',
      backend: createRecordingBackend(),
      gatewayConfig: createRecordingGatewayConfigStore(),
      gatewaySettings: testGatewaySettings(),
      repositories,
      reviewGate: createPipeline([]),
      provisioner: createRecordingProvisioner(),
      authMasterSecret: TEST_MASTER_SECRET,
      gitCredentials: createGitCredentialRepository(db.pool),
    };
    await createApp(ctx, { actor: admin, name: 'crm', manifest: manifest('crm') });
  });

  afterEach(async () => {
    await db.close();
  });

  it('merkt sich den Zugang versiegelt und widerruft ihn mit der Freigabe', async () => {
    const own = await grant(ctx, {
      actor: admin,
      subject: { kind: 'agent', id: 'builder' },
      verb: 'write',
      resource: { kind: 'app', id: 'crm' },
    });
    const issued = await issueGitCredential(ctx, { actor: builder, app: 'crm' });

    const before = await db.pool.query<{ sealed_token: string | null; token_hash: string }>(
      'SELECT sealed_token, token_hash FROM git_credentials',
    );
    expect(before.rows).toHaveLength(1);
    expect(before.rows[0]?.token_hash).toBe(gitTokenHash(issued.token));
    expect(before.rows[0]?.sealed_token).not.toContain(issued.token);

    await revoke(ctx, { actor: admin, grantId: own.id });

    expect(repositories.revokedTokens).toEqual([issued.token]);
    const after = await db.pool.query<{ sealed_token: string | null; revoked_at: Date | null }>(
      'SELECT sealed_token, revoked_at FROM git_credentials',
    );
    expect(after.rows[0]?.sealed_token).toBeNull();
    expect(after.rows[0]?.revoked_at).not.toBeNull();

    // Kein Token im Audit-Log, auch nicht in Postgres.
    const audit = await db.pool.query<{ detail: unknown; reason: string | null }>(
      'SELECT detail, reason FROM audit_log',
    );
    expect(JSON.stringify(audit.rows)).not.toContain(issued.token);
  });

  it('die Tabelle nimmt keinen Zugang laenger als 60 Minuten und keinen widerrufenen mit Token', async () => {
    const app = await ctx.apps.findByName('crm');
    const long = await sqlError(
      db.pool,
      `INSERT INTO git_credentials (app_id, holder_kind, holder_id, token_hash, sealed_token,
                                    issued_at, expires_at)
       VALUES ('${app?.id ?? ''}', 'agent', 'builder', '${'a'.repeat(64)}', 'x',
               now(), now() + interval '2 hours')`,
    );
    expect(long).toMatch(/check/i);
    const revokedWithToken = await sqlError(
      db.pool,
      `INSERT INTO git_credentials (app_id, holder_kind, holder_id, token_hash, sealed_token,
                                    issued_at, expires_at, revoked_at)
       VALUES ('${app?.id ?? ''}', 'agent', 'builder', '${'b'.repeat(64)}', 'x',
               now(), now() + interval '10 minutes', now())`,
    );
    expect(revokedWithToken).toMatch(/check/i);
  });
});
