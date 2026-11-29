/**
 * Die Tools aus ADR 0026 im Plattform-MCP: `get_repo_access`,
 * `get_setup_status`, und `create_app` / `request_deploy` ohne Code-Ablage.
 *
 * Der riskanteste Satz zuerst: **Kein MCP-Tool gibt ein Git-Token aus.** Die
 * Antwort geht in den Kontext eines Modells; das Token geht nur ueber
 * `POST /api/git/credentials` an den Credential Helper.
 */

import { describe, expect, it } from 'vitest';
import {
  createApp,
  grant,
  issueGitCredential,
  notConnectedRepositoryBackend,
  type Actor,
  type AppManifest,
  type DomainContext,
} from '@openapps/control-plane/domain';
import {
  createAppTool,
  getRepoAccessTool,
  getSetupStatusTool,
  platformTools,
  requestDeployTool,
  runTool,
} from '../src/tools';
import { admin, createHarness, seedBootstrapGrants } from './helpers';

const builder: Actor = { kind: 'agent', id: 'builder' };

const manifest: AppManifest = {
  manifestVersion: 1,
  name: 'crm',
  displayName: 'crm',
  description: 'Test-App crm',
  category: 'test',
  version: '1.0.0',
  requiredTables: [],
  offeredTools: [],
  requestedGrants: [],
  env: [],
  egress: [],
  source: { git: 'https://example.invalid/crm.git', tag: 'v1.0.0' },
};

async function setup() {
  const harness = createHarness();
  await seedBootstrapGrants(harness);
  await createApp(harness.ctx, { actor: admin, name: 'crm', manifest });
  return harness;
}

describe('get_repo_access', () => {
  it('liefert URL, Branch und Helper-Zeilen, nie das Token', async () => {
    const harness = await setup();
    await grant(harness.ctx, {
      actor: admin,
      subject: { kind: 'agent', id: 'builder' },
      verb: 'write',
      resource: { kind: 'app', id: 'crm' },
    });
    // Ein Token ist schon ausgestellt; es darf trotzdem nirgends auftauchen.
    const issued = await issueGitCredential(harness.ctx, { actor: builder, app: 'crm' });

    const result = await runTool(
      getRepoAccessTool,
      { ctx: harness.ctx, actor: builder },
      { app: 'crm' },
    );

    expect(result.ok).toBe(true);
    const text = JSON.stringify(result);
    expect(text).not.toContain(issued.token);
    expect(text).not.toMatch(/test-git-token|password/);
    expect(result.value).toMatchObject({
      app: 'crm',
      branch: 'main',
      credentialHelper: { name: 'git-credential-openapps' },
    });
  });

  it('ohne write permission_denied', async () => {
    const harness = await setup();
    const result = await runTool(
      getRepoAccessTool,
      { ctx: harness.ctx, actor: builder },
      { app: 'crm' },
    );
    expect(result).toMatchObject({ ok: false, error: { code: 'permission_denied' } });
  });

  it('kein Plattform-Tool beschreibt sich als Ausgabe eines Tokens fuer Git', () => {
    const repo = platformTools.find((tool) => tool.name === 'get_repo_access');
    expect(repo?.description).toContain('never contains a token');
  });
});

describe('get_setup_status', () => {
  it('ist fuer einen Agent ohne read auf app:* gesperrt', async () => {
    const harness = await setup();
    const result = await runTool(getSetupStatusTool, { ctx: harness.ctx, actor: builder }, {});
    expect(result).toMatchObject({ ok: false, error: { code: 'permission_denied' } });
  });

  it('liefert die fuenf Punkte fuer Admins', async () => {
    const harness = await setup();
    const result = await runTool(getSetupStatusTool, { ctx: harness.ctx, actor: admin }, {});
    expect(result.ok).toBe(true);
    const value = result.value as { items: { id: string }[] };
    expect(value.items.map((i) => i.id)).toEqual([
      'code_storage',
      'agent_write_access',
      'model_provider',
      'scanner_gitleaks',
      'scanner_semgrep',
    ]);
  });
});

describe('Ohne Code-Ablage', () => {
  function disconnected(ctx: DomainContext): DomainContext {
    return {
      ...ctx,
      repositories: notConnectedRepositoryBackend({
        storageDetail: 'Recommended: set the variables.',
        writeAccess: 'missing',
        writeAccessDetail: 'Needs code storage first.',
      }),
    };
  }

  it('create_app antwortet not_connected mit klarer Meldung', async () => {
    const harness = createHarness();
    await seedBootstrapGrants(harness);
    const ctx = disconnected(harness.ctx);
    const result = await runTool(createAppTool, { ctx, actor: admin }, { name: 'crm', manifest });
    expect(result).toMatchObject({ ok: false, error: { code: 'not_connected' } });
    expect(result.error?.message).toMatch(/^code storage is not connected/);
    expect(await ctx.apps.listAll()).toEqual([]);
  });

  it('request_deploy antwortet not_connected', async () => {
    const harness = await setup();
    const ctx = disconnected(harness.ctx);
    const result = await runTool(
      requestDeployTool,
      { ctx, actor: admin },
      { app: 'crm', version: '1.0.1', gitSha: 'abcdef1' },
    );
    expect(result).toMatchObject({ ok: false, error: { code: 'not_connected' } });
  });
});
