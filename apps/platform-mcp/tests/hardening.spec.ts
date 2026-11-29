/**
 * Haertung nach dem Audit des Plattform-MCP.
 *
 * Die riskanten Pfade zuerst:
 *
 * - Ein Lauf liest keine Laeufe: `get_agent_run` und `list_agent_runs` gibt
 *   es im Lauf nicht, auch nicht auf Zuruf, und damit weder Anfrage noch
 *   Ergebnis einer anderen Person.
 * - Ein Lauf startet keinen zweiten Modell-Aufruf ueber `summarize_inbox`.
 * - Rohe Fehlermeldungen (Treiber, Netz) erreichen weder Aufrufer noch
 *   Modell; das Detail geht ohne Secrets ins Log.
 * - `summarize_inbox` als MCP-Tool, mit derselben Pruefung wie die Route.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  claimAgentRun,
  configureAgent,
  contextForRun,
  createAgentIdentity,
  createApp,
  grant,
  RUN_EXCLUDED_TOOLS,
  startAgentRun,
  ValidationError,
  type Actor,
  type AppManifest,
  type AppToolInvoker,
  type DomainContext,
  type ModelSetup,
} from '@openapps/control-plane/domain';
import {
  createScriptedModelProvider,
  scriptedModelSetup,
} from '@openapps/control-plane/infra/memory/doubles';
import { createRunToolbox } from '../src/run-toolbox';
import {
  INTERNAL_ERROR_MESSAGE,
  platformTools,
  redactSecrets,
  runTool,
  summarizeInboxTool,
  type ToolDefinition,
} from '../src/tools';
import { admin, createCountingInvoker, createHarness, seedBootstrapGrants } from './helpers';

const ben: Actor = { kind: 'user', id: 'u-ben', groups: [] };
const anna: Actor = { kind: 'user', id: 'u-anna', groups: [] };
const helper: Actor = { kind: 'agent', id: 'helper' };

function app(name: string, tools: string[]): AppManifest {
  return {
    manifestVersion: 1,
    name,
    displayName: name.toUpperCase(),
    description: `Test-App ${name}`,
    category: 'test',
    version: '1.0.0',
    requiredTables: [],
    offeredTools: tools.map((tool) => ({
      name: tool,
      description: `${tool} of ${name}`,
      verb: 'read' as const,
      operationId: tool,
    })),
    requestedGrants: [],
    env: [],
    egress: [],
    source: { git: `https://example.invalid/${name}.git`, tag: 'v1.0.0' },
  };
}

async function setup(models?: ModelSetup): Promise<DomainContext> {
  const harness = createHarness();
  await seedBootstrapGrants(harness);
  const ctx: DomainContext = {
    ...harness.ctx,
    appsDomain: 'apps.example.com',
    ...(models === undefined ? {} : { models }),
  };
  harness.store.users.add({ id: 'u-ben', email: 'ben@example.com', name: 'Ben' });
  harness.store.users.add({ id: 'u-anna', email: 'anna@example.com', name: 'Anna' });
  await createApp(ctx, { actor: admin, name: 'crm', manifest: app('crm', ['contacts.list']) });
  await createAgentIdentity(ctx, { actor: admin, name: 'helper' });
  await configureAgent(ctx, { actor: admin, name: 'helper', instructions: 'Help.', maxSteps: 5 });
  const give = (
    subject: Actor,
    verb: 'read' | 'write' | 'execute',
    kind: 'app' | 'tool' | 'agent',
    id: string,
  ) => grant(ctx, { actor: admin, subject, verb, resource: { kind, id } });
  await give(helper, 'read', 'app', 'crm');
  await give(helper, 'execute', 'tool', 'crm.contacts.list');
  // helper darf sich selbst pflegen: ueber /mcp saehe er damit alle seine Laeufe.
  await give(helper, 'write', 'agent', 'helper');
  for (const user of [ben, anna]) {
    await give(user, 'read', 'app', 'crm');
    await give(user, 'execute', 'agent', 'helper');
    await give(user, 'write', 'agent', 'helper');
  }
  return ctx;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('ein Lauf liest keine Laeufe', () => {
  it('Bens Lauf bekommt weder get_agent_run noch list_agent_runs, auch nicht auf Zuruf', async () => {
    const ctx = await setup(scriptedModelSetup(createScriptedModelProvider()));
    const secret = 'Anna private request: salary of Ben';
    const annaRun = await startAgentRun(ctx, {
      actor: anna,
      email: 'anna@example.com',
      agent: 'helper',
      prompt: secret,
    });
    expect((await claimAgentRun(ctx))?.id).toBe(annaRun.id);
    await ctx.agentRuns!.update(annaRun.id, {
      status: 'succeeded',
      result: 'Anna private result',
      leaseUntil: null,
    });
    await startAgentRun(ctx, {
      actor: ben,
      email: 'ben@example.com',
      agent: 'helper',
      prompt: 'Hello',
    });
    const benRun = (await claimAgentRun(ctx))!;
    expect(benRun.trigger.id).toBe('u-ben');

    const toolbox = await createRunToolbox({
      ctx: contextForRun(ctx, benRun),
      scope: { runId: benRun.id, agentName: 'helper', usedApps: () => [] },
      invoker: createCountingInvoker(),
    });
    const names = toolbox.tools.map((tool) => tool.name);
    for (const name of ['get_agent_run', 'list_agent_runs', 'summarize_inbox']) {
      expect(RUN_EXCLUDED_TOOLS).toContain(name);
      expect(names).not.toContain(name);
    }
    const got = await toolbox.call('get_agent_run', { id: annaRun.id });
    const listed = await toolbox.call('list_agent_runs', {});
    for (const outcome of [got, listed]) {
      expect(outcome.ok).toBe(false);
      expect(outcome.content).not.toContain(secret);
      expect(outcome.content).not.toContain('Anna private result');
    }
    // Auch search_tools nennt sie nicht.
    const found = await toolbox.call('search_tools', { query: 'agent run' });
    expect(found.content).not.toContain('"list_agent_runs"');
    expect(found.content).not.toContain('"get_agent_run"');
    await toolbox.close?.();
  });
});

describe('Fehlermeldungen', () => {
  const failing = (error: unknown): ToolDefinition<z.ZodObject<z.ZodRawShape>> => ({
    name: 'failing_tool',
    title: 'Failing',
    description: 'Fails.',
    schema: z.object({}),
    async handler() {
      throw error;
    },
  });

  it('ein Fehler ausserhalb der Domaene: allgemeine Meldung, Detail ohne Secrets ins Log', async () => {
    const ctx = await setup();
    const written: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
      written.push(String(chunk));
      return true;
    });
    const raw = new Error(
      'connect ECONNREFUSED postgres://openapps:hunter2@db:5432/openapps (Bearer oac_abc.def)',
    );
    const result = await runTool(failing(raw), { ctx, actor: helper }, {});
    expect(result).toEqual({
      ok: false,
      error: { code: 'internal_error', message: INTERNAL_ERROR_MESSAGE },
    });
    expect(JSON.stringify(result)).not.toContain('hunter2');
    const log = written.join('');
    expect(log).toContain('failing_tool');
    expect(log).toContain('ECONNREFUSED');
    expect(log).not.toContain('hunter2');
    expect(log).not.toContain('oac_abc.def');
  });

  it('ein Fehler mit code-Feld, aber nicht aus der Domaene, gibt weder Code noch Meldung weiter', async () => {
    const ctx = await setup();
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const pgLike = Object.assign(new Error('duplicate key value violates "agents_secret_key"'), {
      code: '23505',
    });
    const result = await runTool(failing(pgLike), { ctx, actor: helper }, {});
    expect(result.error).toEqual({ code: 'internal_error', message: INTERNAL_ERROR_MESSAGE });
  });

  it('ein Fehler der Domaene behaelt Code und Meldung', async () => {
    const ctx = await setup();
    const result = await runTool(
      failing(new ValidationError('limit must be 1 to 50')),
      { ctx, actor: helper },
      {},
    );
    expect(result.error).toEqual({ code: 'validation_failed', message: 'limit must be 1 to 50' });
  });

  it('ein App-Tool, dessen Aufruf ausserhalb der App scheitert: allgemeine Meldung im Lauf', async () => {
    const ctx = await setup(scriptedModelSetup(createScriptedModelProvider()));
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const invoker: AppToolInvoker = {
      async invoke() {
        throw new Error('fetch failed: http://crm:3000?token=supersecret');
      },
    };
    await startAgentRun(ctx, {
      actor: ben,
      email: 'ben@example.com',
      agent: 'helper',
      prompt: 'x',
    });
    const run = (await claimAgentRun(ctx))!;
    const toolbox = await createRunToolbox({
      ctx: contextForRun(ctx, run),
      scope: { runId: run.id, agentName: 'helper', usedApps: () => [] },
      invoker,
    });
    const outcome = await toolbox.call('crm__contacts__list', {});
    expect(outcome.ok).toBe(false);
    expect(outcome.content).not.toContain('supersecret');
    expect(outcome.content).toContain(INTERNAL_ERROR_MESSAGE);
    await toolbox.close?.();
  });

  it('redactSecrets entfernt Tokens, Passwoerter in URLs und key=value', () => {
    const text = redactSecrets(
      'Bearer abc123 oac_x.y ghs_ABCdef123 https://u:pw@host/x password=geheim api_key: "k1"',
    );
    for (const secret of ['abc123', 'oac_x.y', 'ghs_ABCdef123', ':pw@', 'geheim', 'k1']) {
      expect(text).not.toContain(secret);
    }
  });
});

describe('summarize_inbox', () => {
  it('steht in platformTools; ohne Modell not_configured', async () => {
    expect(platformTools.map((tool) => tool.name)).toContain('summarize_inbox');
    const ctx = await setup();
    const result = await runTool(summarizeInboxTool, { ctx, actor: helper }, {});
    expect(result).toMatchObject({ ok: false, error: { code: 'not_configured' } });
  });

  it('mit Modell: der eigene Eingang, leer ohne Eintraege, ohne Modell-Aufruf', async () => {
    const provider = createScriptedModelProvider();
    const ctx = await setup(scriptedModelSetup(provider));
    const result = await runTool(summarizeInboxTool, { ctx, actor: helper }, {});
    expect(result).toEqual({ ok: true, value: { summary: null, items: 0, withheld: 0 } });
    expect(provider.chats).toHaveLength(0);
  });
});
