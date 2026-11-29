/**
 * Nachweis zu DoD 5: Rollback auf die Vorversion mit einem Befehl.
 *
 * Geprueft wird, was wir selbst verantworten: dass der Zeiger-Tausch stimmt,
 * dass das Backend genau einmal gerufen wird und dass ein zweiter Rollback
 * zurueckfuehrt statt im Kreis. Die Stoppuhr-Haelfte ("unter 2 Minuten")
 * braucht eine Demo und steht als `it.todo`.
 */

import { describe, expect, it } from 'vitest';
import { createApp, requestDeploy, rollback } from '../src/domain';
import { ConflictError, ValidationError } from '../src/domain/errors';
import type { DomainContext } from '../src/domain';
import { createDefaultPipeline } from '../src/domain/review-gate';
import {
  createCleanScanner,
  createRecordingBackend,
  createRecordingRepositoryBackend,
} from '../src/infra/memory/doubles';
import {
  admin,
  createHarness,
  manifest,
  seedBootstrapGrants,
  testGatewaySettings,
} from './helpers';

/** Volle Commit-Hashes; kurze nimmt `requestDeploy` nicht mehr an. */
const SHA_A = 'a'.repeat(39) + '1';
const SHA_B = 'b'.repeat(39) + '2';

describe('Rollback', () => {
  it('setzt auf die Vorversion zurueck und tauscht die Zeiger', async () => {
    const harness = await setup();
    const app = await createApp(harness.ctx, {
      actor: admin,
      name: 'projektliste',
      manifest: manifest('projektliste'),
    });

    const erste = await deploy(harness, app.name, '1.0.0', SHA_A);
    const zweite = await deploy(harness, app.name, '1.1.0', SHA_B);

    const vorher = await harness.ctx.apps.findById(app.id);
    expect(vorher?.currentDeploymentId).toBe(zweite.deployment.id);
    expect(vorher?.previousDeploymentId).toBe(erste.deployment.id);

    const restored = await rollback(harness.ctx, { actor: admin, appIdOrName: app.name });

    expect(restored.id).toBe(erste.deployment.id);
    expect(restored.status).toBe('live');

    const nachher = await harness.ctx.apps.findById(app.id);
    expect(nachher?.currentDeploymentId).toBe(erste.deployment.id);
    // Die abgeloeste Version ist jetzt die Vorversion: ein zweiter Rollback
    // fuehrt zurueck, nicht im Kreis.
    expect(nachher?.previousDeploymentId).toBe(zweite.deployment.id);

    const abgeloest = await harness.ctx.deployments.findById(zweite.deployment.id);
    expect(abgeloest?.status).toBe('rolled_back');

    expect(harness.backend.calls.filter((c) => c.method === 'rollback')).toHaveLength(1);
  });

  it('lehnt den Rollback ab, wenn es keine Vorversion gibt', async () => {
    const harness = await setup();
    const app = await createApp(harness.ctx, {
      actor: admin,
      name: 'einmalig',
      manifest: manifest('einmalig'),
    });
    await deploy(harness, app.name, '1.0.0', SHA_A);

    await expect(
      rollback(harness.ctx, { actor: admin, appIdOrName: app.name }),
    ).rejects.toBeInstanceOf(ConflictError);
  });

  it('protokolliert den Rollback', async () => {
    const harness = await setup();
    const app = await createApp(harness.ctx, {
      actor: admin,
      name: 'notizen',
      manifest: manifest('notizen'),
    });
    await deploy(harness, app.name, '1.0.0', SHA_A);
    await deploy(harness, app.name, '1.1.0', SHA_B);
    await rollback(harness.ctx, { actor: admin, appIdOrName: app.name });

    const eintrag = harness.store.auditEntries.find((e) => e.action === 'rollback');
    expect(eintrag?.outcome).toBe('allowed');
    expect(eintrag?.detail.version).toBe('1.0.0');
  });

  it.todo('Rollback dauert auf einer echten Instanz unter 2 Minuten (Demo mit Mitschnitt)');
});

describe('Deploy ohne Arbeitskopie des Aufrufers', () => {
  it('holt den Commit aus dem Repo im Register und raeumt danach auf', async () => {
    const harness = await setup();
    const app = await createApp(harness.ctx, {
      actor: admin,
      name: 'headless',
      manifest: manifest('headless'),
    });

    const outcome = await requestDeploy(harness.ctx, {
      actor: admin,
      appIdOrName: app.name,
      version: '1.0.0',
      gitSha: SHA_A,
      manifest: manifest('headless', '1.0.0'),
      codeFacts: { tables: ['items'], tools: ['headless.list'], envVars: [] },
    });

    expect(outcome.deployment.status).toBe('live');
    // Die URL stammt aus dem Register — der Aufrufer kann keine andere nennen.
    expect(harness.repositories.checkouts).toEqual([{ gitUrl: app.source.git, gitSha: SHA_A }]);
    expect(harness.repositories.disposed).toEqual([`/checkout.test/${SHA_A}`]);
  });

  it('holt nichts, wenn der lokale Anschluss eine Arbeitskopie erlaubt und eine mitgegeben ist', async () => {
    const harness = await setup();
    const app = await createApp(harness.ctx, {
      actor: admin,
      name: 'lokal',
      manifest: manifest('lokal'),
    });
    const outcome = await requestDeploy(localCtx(harness), {
      ...deployInput(app.name, '1.0.0', SHA_A),
      repoDir: '/tmp/lokal',
    });

    expect(outcome.deployment.status).toBe('live');
    expect(harness.repositories.checkouts).toEqual([]);
  });

  it('deployt nicht, wenn der Commit nicht zu holen ist', async () => {
    const harness = await setup();
    const app = await createApp(harness.ctx, {
      actor: admin,
      name: 'ungepusht',
      manifest: manifest('ungepusht'),
    });
    const ctx = {
      ...harness.ctx,
      repositories: createRecordingRepositoryBackend({ failCheckoutWith: '404 vom Repo-Backend' }),
    };

    await expect(
      requestDeploy(ctx, {
        actor: admin,
        appIdOrName: app.name,
        version: '1.0.0',
        gitSha: SHA_A,
        manifest: manifest('ungepusht', '1.0.0'),
      }),
    ).rejects.toThrow(/could not be fetched/);

    // Ohne Arbeitskopie hat das Gate nichts geprueft — also laeuft auch nichts.
    expect(harness.backend.calls.filter((call) => call.method === 'deploy')).toEqual([]);
    const [versuch] = await harness.ctx.deployments.listByApp(app.id);
    expect(versuch?.status).toBe('failed');
  });
});

describe('Arbeitskopie des Aufrufers', () => {
  it('weist repoDir ab, wenn der Repo-Anschluss nicht der lokale ist, und legt nichts an', async () => {
    const harness = await setup();
    const app = await createApp(harness.ctx, {
      actor: admin,
      name: 'fremdpfad',
      manifest: manifest('fremdpfad'),
    });

    await expect(
      requestDeploy(harness.ctx, {
        ...deployInput(app.name, '1.0.0', SHA_A),
        repoDir: '/etc',
      }),
    ).rejects.toBeInstanceOf(ValidationError);

    // Kein Versuch im Register, nichts geholt, nichts gestartet.
    expect(await harness.ctx.deployments.listByApp(app.id)).toEqual([]);
    expect(harness.repositories.checkouts).toEqual([]);
    expect(harness.backend.calls.filter((c) => c.method === 'deploy')).toEqual([]);
    const entry = harness.store.auditEntries.find((e) => e.action === 'request_deploy');
    expect(entry?.outcome).toBe('error');
  });

  it('weist repoDir auch ab, wenn der Anschluss es nicht ausdruecklich erlaubt', async () => {
    const harness = await setup();
    const app = await createApp(harness.ctx, {
      actor: admin,
      name: 'unklar',
      manifest: manifest('unklar'),
    });
    const ctx: DomainContext = {
      ...harness.ctx,
      repositories: { ...harness.repositories, acceptsCallerWorkingCopy: false },
    };
    await expect(
      requestDeploy(ctx, { ...deployInput(app.name, '1.0.0', SHA_A), repoDir: '/tmp/x' }),
    ).rejects.toThrow(/repoDir is only accepted when the platform runs locally/);
  });
});

describe('Commit-Hash und Version', () => {
  it('nimmt nur den vollen Hash an, keinen kurzen und keinen Branch', async () => {
    const harness = await setup();
    const app = await createApp(harness.ctx, {
      actor: admin,
      name: 'kurz',
      manifest: manifest('kurz'),
    });

    for (const gitSha of ['abcdef1', 'main', `${SHA_A}0`, `../${SHA_A.slice(3)}`, '']) {
      await expect(
        requestDeploy(harness.ctx, deployInput(app.name, '1.0.0', gitSha)),
      ).rejects.toBeInstanceOf(ValidationError);
    }
    expect(await harness.ctx.deployments.listByApp(app.id)).toEqual([]);
    expect(harness.repositories.checkouts).toEqual([]);
  });

  it('speichert den Hash in Kleinbuchstaben, wie Git ihn schreibt', async () => {
    const harness = await setup();
    const app = await createApp(harness.ctx, {
      actor: admin,
      name: 'gross',
      manifest: manifest('gross'),
    });
    const outcome = await deploy(harness, app.name, '1.0.0', SHA_A.toUpperCase());
    expect(outcome.deployment.gitSha).toBe(SHA_A);
    expect(harness.repositories.checkouts[0]?.gitSha).toBe(SHA_A);
  });

  it('nimmt nur eine exakte Semver-Version an', async () => {
    const harness = await setup();
    const app = await createApp(harness.ctx, {
      actor: admin,
      name: 'version',
      manifest: manifest('version'),
    });
    for (const version of ['latest', 'v1.0.0', '1.0', '^1.0.0', '']) {
      await expect(
        requestDeploy(harness.ctx, deployInput(app.name, version, SHA_A)),
      ).rejects.toBeInstanceOf(ValidationError);
    }
    expect(await harness.ctx.deployments.listByApp(app.id)).toEqual([]);
  });
});

describe('Fehler des Anbieters erreichen den Aufrufer nicht', () => {
  it('nennt beim gescheiterten Checkout keinen fremden Text, das Audit-Log schon', async () => {
    const harness = await setup();
    const app = await createApp(harness.ctx, {
      actor: admin,
      name: 'geheim',
      manifest: manifest('geheim'),
    });
    const ctx: DomainContext = {
      ...harness.ctx,
      repositories: createRecordingRepositoryBackend({
        failCheckoutWith: 'upstream said: <html>internal detail</html>',
      }),
    };

    const error = await requestDeploy(ctx, deployInput(app.name, '1.0.0', SHA_A)).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(ConflictError);
    expect((error as Error).message).not.toContain('internal detail');

    const entry = harness.store.auditEntries.find((e) => e.action === 'repository_checkout');
    expect(entry?.outcome).toBe('error');
    expect(entry?.reason).toContain('internal detail');
  });
});

describe('Backend-Fehler beim Start', () => {
  it('setzt den Versuch auf failed, wenn deploy wirft, und schreibt es ins Audit-Log', async () => {
    const harness = await setup();
    const app = await createApp(harness.ctx, {
      actor: admin,
      name: 'wackel',
      manifest: manifest('wackel'),
    });
    const ctx: DomainContext = {
      ...harness.ctx,
      backend: {
        ...harness.backend,
        deploy: () => Promise.reject(new Error('socket hang up, body: token=geheim')),
      },
    };

    const error = await deploy(harness, app.name, '1.0.0', SHA_A, ctx).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ConflictError);
    expect((error as Error).message).not.toContain('geheim');

    const [versuch] = await harness.ctx.deployments.listByApp(app.id);
    expect(versuch?.status).toBe('failed');
    expect(versuch?.backendRef).toBe(`ref-${app.name}`);
    const entry = harness.store.auditEntries.find((e) => e.action === 'backend_deploy');
    expect(entry?.outcome).toBe('error');
    expect(entry?.reason).toContain('socket hang up');
    // Nichts zeigt auf den gescheiterten Versuch.
    expect((await harness.ctx.apps.findById(app.id))?.currentDeploymentId).toBeNull();
  });

  it('merkt sich die Backend-Referenz sofort: ein zweiter Versuch legt keine zweite App an', async () => {
    const harness = await setup();
    const app = await createApp(harness.ctx, {
      actor: admin,
      name: 'einmal',
      manifest: manifest('einmal'),
    });
    const failing = createRecordingBackend();
    const ctx: DomainContext = {
      ...harness.ctx,
      backend: { ...failing, setEnv: () => Promise.reject(new Error('env API down')) },
    };

    await expect(deploy(harness, app.name, '1.0.0', SHA_A, ctx)).rejects.toThrow('env API down');
    const [erster] = await harness.ctx.deployments.listByApp(app.id);
    expect(erster?.status).toBe('failed');
    expect(erster?.backendRef).toBe(`ref-${app.name}`);

    // Zweiter Versuch mit gesundem Backend: kein createApp, aber die ganze
    // Env mit DATABASE_URL, weil unter der Referenz nie etwas lief.
    const outcome = await deploy(harness, app.name, '1.0.1', SHA_B);
    expect(outcome.deployment.status).toBe('live');
    expect(harness.backend.calls.filter((c) => c.method === 'createApp')).toEqual([]);
    const setEnv = harness.backend.calls.filter((c) => c.method === 'setEnv');
    expect(setEnv).toHaveLength(1);
    expect(setEnv[0]?.args[0]).toBe(`ref-${app.name}`);
    expect(setEnv[0]?.args[1]).toContain('DATABASE_URL');
    expect(harness.backend.calls.filter((c) => c.method === 'mergeEnv')).toEqual([]);
  });
});

async function setup() {
  const harness = createHarness({
    appsDomain: 'apps.test',
    pipeline: createDefaultPipeline({
      gatewaySettings: testGatewaySettings(),
      gitleaks: createCleanScanner('gitleaks'),
      semgrep: createCleanScanner('semgrep'),
    }),
  });
  await seedBootstrapGrants(harness);
  return harness;
}

function deployInput(appName: string, version: string, gitSha: string) {
  return {
    actor: admin,
    appIdOrName: appName,
    version,
    gitSha,
    manifest: manifest(appName, version),
    codeFacts: { tables: ['items'], tools: [`${appName}.list`], envVars: [] },
  };
}

async function deploy(
  harness: Awaited<ReturnType<typeof setup>>,
  appName: string,
  version: string,
  gitSha: string,
  ctx: DomainContext = harness.ctx,
) {
  return requestDeploy(ctx, deployInput(appName, version, gitSha));
}

/** Derselbe Kontext mit einem Repo-Anschluss, der wie der lokale Arbeitskopien annimmt. */
function localCtx(harness: Awaited<ReturnType<typeof setup>>): DomainContext {
  return {
    ...harness.ctx,
    repositories: { ...harness.repositories, acceptsCallerWorkingCopy: true },
  };
}
