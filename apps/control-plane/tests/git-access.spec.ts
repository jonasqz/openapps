/**
 * Code-Ablage und Git-Zugang fuer Agents (ADR 0026, Punkte 2, 5 und 6).
 *
 * Die riskanten Pfade zuerst:
 *
 *  - Ohne `write` auf die App wird kein Zugang ausgestellt, und beim Anbieter
 *    wird nichts angefragt.
 *  - Mit `write` wird ausgestellt, gemerkt und protokolliert, und **das Token
 *    steht nirgends im Audit-Log** und nicht im Klartext im Speicher.
 *  - Wird `write` widerrufen (oder der Agent gesperrt), wird der Zugang beim
 *    Anbieter widerrufen.
 *  - Ohne Ablage startet die Plattform; nur `create_app` und `request_deploy`
 *    antworten `not_connected`, und dabei entsteht nichts.
 *  - Der Tag beim Live-Gang: gesetzt, oder bei einem Fehler im Audit-Log, und
 *    der Deploy bleibt live.
 */

import { describe, expect, it } from 'vitest';
import { createConfiguredRepositoryBackend } from '../src/adapters/github';
import {
  createAgentIdentity,
  createApp,
  disableAgentIdentity,
  getRepoAccess,
  grant,
  issueGitCredential,
  listApps,
  NotConnectedError,
  notConnectedRepositoryBackend,
  PermissionDeniedError,
  requestDeploy,
  revoke,
  sealToken,
  unsealToken,
  type Actor,
  type DomainContext,
  type GitCredentialRepository,
} from '../src/domain';
import { createDefaultPipeline } from '../src/domain/review-gate';
import {
  createBrokenScanner,
  createCleanScanner,
  createRecordingRepositoryBackend,
} from '../src/infra/memory/doubles';
import { isPublicControlPlanePath } from '../src/app/api/authz/forward/route';
import { handleGitCredentials } from '../src/lib/git-http';
import {
  admin,
  createHarness,
  manifest,
  seedBootstrapGrants,
  testGatewaySettings,
  TEST_MASTER_SECRET,
  type Harness,
} from './helpers';

const builder: Actor = { kind: 'agent', id: 'builder' };
const other: Actor = { kind: 'agent', id: 'other' };

async function setup(options?: {
  repositories?: ReturnType<typeof createRecordingRepositoryBackend>;
}) {
  const base = createHarness({
    appsDomain: 'apps.test',
    pipeline: createDefaultPipeline({
      gatewaySettings: testGatewaySettings(),
      gitleaks: createCleanScanner('gitleaks'),
      semgrep: createCleanScanner('semgrep'),
    }),
  });
  const repositories = options?.repositories ?? base.repositories;
  const harness: Harness = { ...base, repositories, ctx: { ...base.ctx, repositories } };
  await seedBootstrapGrants(harness);
  await createApp(harness.ctx, { actor: admin, name: 'crm', manifest: manifest('crm') });
  return harness;
}

async function grantWrite(harness: Harness, subject: Actor, resourceId = 'crm') {
  return grant(harness.ctx, {
    actor: admin,
    subject: { kind: subject.kind, id: subject.id },
    verb: 'write',
    resource: { kind: 'app', id: resourceId },
  });
}

function auditText(harness: Harness): string {
  return JSON.stringify(harness.store.auditEntries);
}

describe('Git-Zugang ausstellen: Rechte zuerst', () => {
  it('lehnt ohne write ab, fragt den Anbieter nicht und merkt sich nichts', async () => {
    const harness = await setup();
    // read reicht nicht: Pushen ist Schreiben.
    await grant(harness.ctx, {
      actor: admin,
      subject: { kind: 'agent', id: builder.id },
      verb: 'read',
      resource: { kind: 'app', id: 'crm' },
    });

    await expect(
      issueGitCredential(harness.ctx, { actor: builder, app: 'crm' }),
    ).rejects.toBeInstanceOf(PermissionDeniedError);

    expect(harness.repositories.issued).toEqual([]);
    expect(harness.store.gitCredentials.all()).toEqual([]);
    const entry = harness.store.auditEntries.find((e) => e.action === 'issue_git_credential');
    expect(entry?.outcome).toBe('denied');
  });

  it('lehnt fuer eine unbekannte App ab, ohne etwas auszustellen', async () => {
    const harness = await setup();
    await grantWrite(harness, builder, '*');
    await expect(
      issueGitCredential(harness.ctx, { actor: builder, app: 'gibtsnicht' }),
    ).rejects.toThrow(/does not exist/);
    expect(harness.repositories.issued).toEqual([]);
  });

  it('stellt mit write aus, nur fuer das Repo aus dem Register, und protokolliert ohne Token', async () => {
    const harness = await setup();
    await grantWrite(harness, builder);

    const issued = await issueGitCredential(harness.ctx, { actor: builder, app: 'crm' });

    const app = await harness.ctx.apps.findByName('crm');
    expect(harness.repositories.issued).toEqual([{ gitUrl: app?.source.git, token: issued.token }]);
    expect(issued.username).toBe('x-test');
    expect(issued.expiresAt.getTime() - Date.now()).toBeLessThanOrEqual(60 * 60_000);

    const [stored] = harness.store.gitCredentials.all();
    expect(stored?.holder).toEqual({ kind: 'agent', id: 'builder' });
    expect(stored?.appId).toBe(app?.id);
    // Versiegelt, nicht im Klartext, und mit dem Master-Secret wieder lesbar.
    expect(stored?.sealedToken).not.toContain(issued.token);
    expect(unsealToken(TEST_MASTER_SECRET, stored?.sealedToken ?? '')).toBe(issued.token);
    expect(stored?.tokenHash).toMatch(/^[0-9a-f]{64}$/);

    const entry = harness.store.auditEntries.find(
      (e) => e.action === 'issue_git_credential' && e.outcome === 'allowed',
    );
    expect(entry?.detail).toMatchObject({ appName: 'crm', credentialId: stored?.id });
    expect(auditText(harness)).not.toContain(issued.token);
  });

  it('gibt einen Zugang, den es nicht merken kann, nicht aus und widerruft ihn sofort', async () => {
    const harness = await setup();
    await grantWrite(harness, builder);
    const broken: GitCredentialRepository = {
      ...harness.store.gitCredentials,
      insert: () => Promise.reject(new Error('db down')),
    };
    const ctx: DomainContext = { ...harness.ctx, gitCredentials: broken };

    await expect(issueGitCredential(ctx, { actor: builder, app: 'crm' })).rejects.toThrow(
      'db down',
    );
    expect(harness.repositories.revokedTokens).toEqual(
      harness.repositories.issued.map((i) => i.token),
    );
    expect(auditText(harness)).not.toContain('test-git-token');
  });

  it('ohne Speicher fuer Zugaenge stellt sie nichts aus', async () => {
    const harness = await setup();
    await grantWrite(harness, builder);
    const { gitCredentials: _ignored, ...rest } = harness.ctx;
    await expect(issueGitCredential(rest, { actor: builder, app: 'crm' })).rejects.toBeInstanceOf(
      NotConnectedError,
    );
    expect(harness.repositories.issued).toEqual([]);
  });

  it('ohne eingerichteten Schreibzugang antwortet sie not_connected und fragt nichts an', async () => {
    const harness = await setup({
      repositories: createRecordingRepositoryBackend({ writeAccess: 'missing' }),
    });
    await grantWrite(harness, builder);
    await expect(
      issueGitCredential(harness.ctx, { actor: builder, app: 'crm' }),
    ).rejects.toMatchObject({
      code: 'not_connected',
    });
    expect(harness.repositories.issued).toEqual([]);
  });
});

describe('Git-Zugang widerrufen', () => {
  it('widerruft ausgestellte Zugaenge, wenn write auf die App widerrufen wird', async () => {
    const harness = await setup();
    const own = await grantWrite(harness, builder);
    await grantWrite(harness, other);
    const mine = await issueGitCredential(harness.ctx, { actor: builder, app: 'crm' });
    const theirs = await issueGitCredential(harness.ctx, { actor: other, app: 'crm' });

    await revoke(harness.ctx, { actor: admin, grantId: own.id });

    // Nur der Zugang dessen, der kein write mehr hat.
    expect(harness.repositories.revokedTokens).toEqual([mine.token]);
    const rows = harness.store.gitCredentials.all();
    const builderRow = rows.find((r) => r.holder.id === 'builder');
    expect(builderRow?.revokedAt).not.toBeNull();
    expect(builderRow?.sealedToken).toBeNull();
    expect(rows.find((r) => r.holder.id === 'other')?.revokedAt).toBeNull();

    const entry = harness.store.auditEntries.find((e) => e.action === 'revoke_git_credential');
    expect(entry).toMatchObject({ outcome: 'allowed' });
    expect(entry?.detail).toMatchObject({ holder: 'agent:builder' });
    expect(auditText(harness)).not.toContain(mine.token);
    expect(auditText(harness)).not.toContain(theirs.token);
  });

  it('wirkt auch beim Widerruf einer Wildcard-Freigabe auf app:*', async () => {
    const harness = await setup();
    const wildcard = await grantWrite(harness, builder, '*');
    const issued = await issueGitCredential(harness.ctx, { actor: builder, app: 'crm' });

    await revoke(harness.ctx, { actor: admin, grantId: wildcard.id });

    expect(harness.repositories.revokedTokens).toEqual([issued.token]);
  });

  it('laesst den Zugang stehen, solange write ueber einen anderen Weg besteht', async () => {
    const harness = await setup();
    const byName = await grantWrite(harness, builder);
    await grantWrite(harness, builder, '*');
    await issueGitCredential(harness.ctx, { actor: builder, app: 'crm' });

    await revoke(harness.ctx, { actor: admin, grantId: byName.id });

    expect(harness.repositories.revokedTokens).toEqual([]);
  });

  it('scheitert der Widerruf beim Anbieter, bleibt die Freigabe widerrufen und der Fehler steht im Log', async () => {
    const harness = await setup({
      repositories: createRecordingRepositoryBackend({ failRevokeWith: 'provider down' }),
    });
    const own = await grantWrite(harness, builder);
    await issueGitCredential(harness.ctx, { actor: builder, app: 'crm' });

    const revoked = await revoke(harness.ctx, { actor: admin, grantId: own.id });

    expect(revoked.revokedAt).not.toBeNull();
    const entry = harness.store.auditEntries.find((e) => e.action === 'revoke_git_credential');
    expect(entry).toMatchObject({ outcome: 'error', reason: 'provider down' });
    // Offen geblieben: Der naechste Widerruf versucht es erneut.
    expect(harness.store.gitCredentials.all()[0]?.revokedAt).toBeNull();
  });

  it('widerruft alle Zugaenge eines Agents, wenn er gesperrt wird', async () => {
    const harness = await setup();
    await createAgentIdentity(harness.ctx, { actor: admin, name: 'builder' });
    await grantWrite(harness, builder);
    const issued = await issueGitCredential(harness.ctx, { actor: builder, app: 'crm' });

    await disableAgentIdentity(harness.ctx, { actor: admin, name: 'builder' });

    expect(harness.repositories.revokedTokens).toEqual([issued.token]);
  });
});

describe('Versiegeln', () => {
  it('liefert je Aufruf eine andere Huelle und erkennt Manipulation', () => {
    const a = sealToken(TEST_MASTER_SECRET, 'ghs_beispiel');
    const b = sealToken(TEST_MASTER_SECRET, 'ghs_beispiel');
    expect(a).not.toBe(b);
    expect(unsealToken(TEST_MASTER_SECRET, a)).toBe('ghs_beispiel');
    const parts = a.split('.');
    parts[3] = Buffer.from('anders').toString('base64url');
    expect(() => unsealToken(TEST_MASTER_SECRET, parts.join('.'))).toThrow();
    expect(() => unsealToken('ein-anderes-master-secret-0123456789abcdef', a)).toThrow();
  });
});

describe('Ohne Code-Ablage', () => {
  function disconnected(): Harness {
    const base = createHarness({ appsDomain: 'apps.test' });
    const repositories = notConnectedRepositoryBackend({
      storageDetail: 'Set THE_VARIABLES.',
      writeAccess: 'missing',
      writeAccessDetail: 'Needs code storage first.',
    });
    return {
      ...base,
      ctx: { ...base.ctx, repositories },
    };
  }

  it('startet: der Anschluss wirft beim Bauen nicht, auch ohne jede Env', () => {
    const backend = createConfiguredRepositoryBackend({});
    const setup = backend.setup();
    expect(setup.connected).toBe(false);
    expect(setup.storageDetail).toContain('GITHUB_TOKEN');
    expect(setup.storageDetail).toContain('GITHUB_OWNER');
    expect(setup.storageDetail).toContain('GITHUB_TEMPLATE_REPO');
  });

  it('create_app antwortet not_connected und legt nichts an, auch mit eigener Quelle', async () => {
    const harness = disconnected();
    await seedBootstrapGrants(harness);

    const error = await createApp(harness.ctx, {
      actor: admin,
      name: 'crm',
      manifest: manifest('crm'),
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(NotConnectedError);
    expect((error as Error).message).toMatch(/^code storage is not connected/);

    await expect(
      createApp(harness.ctx, {
        actor: admin,
        name: 'crm',
        manifest: manifest('crm'),
        source: { git: 'https://example.invalid/crm.git', tag: 'v1.0.0' },
      }),
    ).rejects.toMatchObject({ code: 'not_connected' });

    expect(await harness.ctx.apps.listAll()).toEqual([]);
    expect(harness.provisioner.provisioned).toEqual([]);
  });

  it('create_app prueft zuerst das Recht: ohne write auf app:* bleibt es permission_denied', async () => {
    const harness = disconnected();
    await expect(
      createApp(harness.ctx, { actor: builder, name: 'crm', manifest: manifest('crm') }),
    ).rejects.toBeInstanceOf(PermissionDeniedError);
  });

  it('request_deploy antwortet not_connected und legt kein Deployment an', async () => {
    const harness = disconnected();
    await seedBootstrapGrants(harness);
    // Eine bestehende App aus der Zeit, als die Ablage noch angeschlossen war.
    const app = await harness.store.apps.create({
      name: 'crm',
      displayName: 'crm',
      category: 'test',
      manifest: manifest('crm'),
      source: { git: 'https://example.invalid/crm.git', tag: 'v1.0.0' },
      schemaName: 'app_crm',
      dbRole: 'app_crm',
      createdBy: 'user:u-admin',
      primaryDomain: 'apps.test',
    });

    await expect(
      requestDeploy(harness.ctx, {
        actor: admin,
        appIdOrName: 'crm',
        version: '1.0.1',
        gitSha: 'abcdef1',
      }),
    ).rejects.toMatchObject({ code: 'not_connected' });
    expect(await harness.ctx.deployments.listByApp(app.id)).toEqual([]);
    expect(harness.backend.calls).toEqual([]);

    // Alles andere arbeitet weiter: Liste und Freigaben.
    expect((await listApps(harness.ctx, { actor: admin })).map((a) => a.name)).toEqual(['crm']);
    await grantWrite(harness, builder);
  });
});

describe('Tag beim Live-Gang', () => {
  async function deploy(harness: Harness, version: string, gitSha: string) {
    return requestDeploy(harness.ctx, {
      actor: admin,
      appIdOrName: 'crm',
      version,
      gitSha,
      manifest: manifest('crm', version),
      codeFacts: { tables: ['items'], tools: ['crm.list'], envVars: [] },
    });
  }

  it('setzt v<version> auf den SHA, mit der Git-URL aus dem Register', async () => {
    const harness = await setup();
    const outcome = await deploy(harness, '1.2.0', 'abcdef1000000000000000000000000000000000');

    expect(outcome.deployment.status).toBe('live');
    const app = await harness.ctx.apps.findByName('crm');
    expect(harness.repositories.tags).toEqual([
      {
        gitUrl: app?.source.git,
        gitSha: 'abcdef1000000000000000000000000000000000',
        tag: 'v1.2.0',
      },
    ]);
    const entry = harness.store.auditEntries.find((e) => e.action === 'tag_release');
    expect(entry).toMatchObject({ outcome: 'allowed' });
    expect(entry?.detail).toMatchObject({
      tag: 'v1.2.0',
      gitSha: 'abcdef1000000000000000000000000000000000',
      state: 'tagged',
    });
  });

  it('bleibt live, wenn der Tag scheitert, und schreibt den Fehler ins Audit-Log', async () => {
    const harness = await setup({
      repositories: createRecordingRepositoryBackend({ failTagWith: 'refs API 403' }),
    });
    const outcome = await deploy(harness, '1.2.0', 'abcdef1000000000000000000000000000000000');

    expect(outcome.deployment.status).toBe('live');
    const app = await harness.ctx.apps.findByName('crm');
    expect(app?.currentDeploymentId).toBe(outcome.deployment.id);
    const entry = harness.store.auditEntries.find((e) => e.action === 'tag_release');
    expect(entry?.outcome).toBe('error');
    expect(entry?.reason).toContain('the deploy stays live');
    expect(entry?.reason).toContain('refs API 403');
    // Der Deploy selbst gilt als erfolgreich.
    const deployEntry = harness.store.auditEntries.find((e) => e.action === 'request_deploy');
    expect(deployEntry?.outcome).toBe('allowed');
  });

  it('ein schon vergebener Tag bleibt, der Deploy bleibt live, der Fehler steht im Log', async () => {
    const harness = await setup({
      repositories: createRecordingRepositoryBackend({
        failTagWith: 'tag v1.2.0 already exists on another commit; tags are never moved',
      }),
    });
    const outcome = await deploy(harness, '1.2.0', 'abcdef1000000000000000000000000000000000');
    expect(outcome.deployment.status).toBe('live');
    const entry = harness.store.auditEntries.find((e) => e.action === 'tag_release');
    expect(entry?.outcome).toBe('error');
    expect(entry?.reason).toContain('already exists on another commit');
  });

  it('setzt keinen Tag, wenn das Review-Gate blockiert', async () => {
    const harness = await setup();
    // Ein Scanner, der nicht laeuft, blockiert das Gate.
    const ctx: DomainContext = {
      ...harness.ctx,
      reviewGate: createDefaultPipeline({
        gatewaySettings: testGatewaySettings(),
        gitleaks: createBrokenScanner(),
        semgrep: createCleanScanner('semgrep'),
      }),
    };
    await expect(
      requestDeploy(ctx, {
        actor: admin,
        appIdOrName: 'crm',
        version: '2.0.0',
        gitSha: 'abcdef2000000000000000000000000000000000',
        manifest: manifest('crm', '2.0.0'),
        codeFacts: { tables: ['items'], tools: ['crm.list'], envVars: [] },
      }),
    ).rejects.toMatchObject({ code: 'review_blocked' });
    expect(harness.repositories.tags).toEqual([]);
  });
});

describe('get_repo_access (Domaene)', () => {
  it('nennt URL, Branch und Helper, nie ein Token, und nur mit write', async () => {
    const harness = await setup();
    await expect(getRepoAccess(harness.ctx, { actor: builder, app: 'crm' })).rejects.toBeInstanceOf(
      PermissionDeniedError,
    );
    await grantWrite(harness, builder);
    const issued = await issueGitCredential(harness.ctx, { actor: builder, app: 'crm' });

    const access = await getRepoAccess(harness.ctx, { actor: builder, app: 'crm' });

    expect(access.cloneUrl).toBe((await harness.ctx.apps.findByName('crm'))?.source.git);
    expect(access.branch).toBe('main');
    // Nur fuer den Host des App-Repos, nie fuer jeden Host (Submodule).
    const host = new URL(access.cloneUrl).host;
    expect(access.credentialHelper.host).toBe(host);
    expect(access.credentialHelper.configCommands).toEqual([
      `git config --local 'credential.https://${host}.helper' ''`,
      `git config --local --add 'credential.https://${host}.helper' 'openapps crm'`,
    ]);
    expect(access.credentialHelper.cloneCommand).toBe(
      `git -c 'credential.https://${host}.helper=' -c 'credential.https://${host}.helper=openapps crm' clone ${access.cloneUrl}`,
    );
    expect(access.credentialHelper.configCommands.join('\n')).not.toMatch(/credential\.helper/);
    expect(JSON.stringify(access)).not.toContain(issued.token);
    expect(JSON.stringify(access)).not.toMatch(/password|token-\d/);
  });
});

describe('POST /api/git/credentials', () => {
  async function withAgent() {
    const harness = await setup();
    const created = await createAgentIdentity(harness.ctx, { actor: admin, name: 'builder' });
    return { harness, token: created.token };
  }

  function post(token: string | null, body: unknown = { app: 'crm' }): Request {
    return new Request('https://control-plane.apps.test/api/git/credentials', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(token === null ? {} : { authorization: `Bearer ${token}` }),
      },
      body: JSON.stringify(body),
    });
  }

  it('steht auf der Allowlist der Forward-Auth, genau dieser Pfad', () => {
    expect(isPublicControlPlanePath('/api/git/credentials')).toBe(true);
    expect(isPublicControlPlanePath('/api/git')).toBe(false);
    expect(isPublicControlPlanePath('/api/git/credentials/../../grants')).toBe(false);
  });

  it('ohne oder mit falschem Token 401, und nichts wird ausgestellt', async () => {
    const { harness, token } = await withAgent();
    await grantWrite(harness, builder);

    expect((await handleGitCredentials(harness.ctx, post(null))).status).toBe(401);
    const wrong = `${token.split('.')[0] ?? ''}.falsch`;
    expect((await handleGitCredentials(harness.ctx, post(wrong))).status).toBe(401);
    expect(harness.repositories.issued).toEqual([]);
  });

  it('ein gesperrter Agent bekommt 401', async () => {
    const { harness, token } = await withAgent();
    await grantWrite(harness, builder);
    await disableAgentIdentity(harness.ctx, { actor: admin, name: 'builder' });
    expect((await handleGitCredentials(harness.ctx, post(token))).status).toBe(401);
    expect(harness.repositories.issued).toEqual([]);
  });

  it('ohne write 403, nichts ausgestellt', async () => {
    const { harness, token } = await withAgent();
    const response = await handleGitCredentials(harness.ctx, post(token));
    expect(response.status).toBe(403);
    expect(harness.repositories.issued).toEqual([]);
  });

  it('mit write: Benutzername, Token und Ablauf, nicht zwischenzuspeichern', async () => {
    const { harness, token } = await withAgent();
    await grantWrite(harness, builder);
    const response = await handleGitCredentials(harness.ctx, post(token));
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const body = (await response.json()) as {
      username: string;
      password: string;
      expiresAt: string;
      host: string | null;
    };
    expect(body.username).toBe('x-test');
    // Der Host aus der Clone-URL: Der Helper gibt das Token nur fuer ihn heraus.
    const app = await harness.ctx.apps.findByName('crm');
    expect(body.host).toBe(new URL(app?.source.git ?? '').host);
    expect(body.password).toBe(harness.repositories.issued[0]?.token);
    expect(auditText(harness)).not.toContain(body.password);
  });

  it('lehnt einen Koerper ohne App ab', async () => {
    const { harness, token } = await withAgent();
    expect((await handleGitCredentials(harness.ctx, post(token, { repo: 'x' }))).status).toBe(422);
  });

  it('ohne Ablage 503 not_connected', async () => {
    const { harness, token } = await withAgent();
    await grantWrite(harness, builder);
    const ctx: DomainContext = {
      ...harness.ctx,
      repositories: notConnectedRepositoryBackend({
        storageDetail: 'x',
        writeAccess: 'missing',
        writeAccessDetail: 'y',
      }),
    };
    const response = await handleGitCredentials(ctx, post(token));
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: 'not_connected' });
  });
});
