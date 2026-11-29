/**
 * Befunde aus dem Audit der Persistenz, ohne Datenbank:
 *
 *  - Freigabe und Widerruf sind zwei Schritte (Zeile in `grants`, Recht in
 *    Postgres). Scheitert der zweite, muss der Zustand geschlossen bleiben und
 *    sich wiederholen lassen.
 *  - Der Speicher im Prozess verhaelt sich wie Postgres: Eindeutigkeit,
 *    zweiter Widerruf, Besitz einer Verweis-Quelle, Sortierung, unbekannte
 *    App, abgeschlossene Agent-Laeufe.
 *
 * Das Gegenstueck gegen Postgres steht in `persistence-postgres.spec.ts`.
 */

import { describe, expect, it } from 'vitest';
import { can, createApp, grant, revoke } from '../src/domain';
import { ConflictError, NotFoundError } from '../src/domain/errors';
import { GRANT_ROLLBACK_ACTOR } from '../src/domain/grants';
import type { DomainContext } from '../src/domain';
import { createMemoryStore } from '../src/infra/memory/repositories';
import { admin, createHarness, gitSource, manifest, seedBootstrapGrants } from './helpers';

const crm = { kind: 'app' as const, id: 'crm' };
const items = { kind: 'table' as const, id: 'projects.items' };
const KEY = 'app_crm@app_projects.items';

async function twoApps() {
  const harness = createHarness();
  await seedBootstrapGrants(harness);
  await createApp(harness.ctx, { actor: admin, name: 'projects', manifest: manifest('projects') });
  await createApp(harness.ctx, { actor: admin, name: 'crm', manifest: manifest('crm') });
  return harness;
}

/** Derselbe Kontext, aber der Provisioner scheitert bei `method`. */
function failingProvisioner(
  ctx: DomainContext,
  method: 'grantSelect' | 'revokeSelect',
): DomainContext {
  return {
    ...ctx,
    provisioner: {
      ...ctx.provisioner,
      [method]: async () => {
        throw new Error('postgres unreachable');
      },
    },
  };
}

describe('Freigabe zwischen Apps: Zeile und Postgres bleiben im Gleichschritt', () => {
  it('rollt die Zeile zurueck, wenn Postgres die Freigabe nicht setzt — und ein zweiter Versuch gelingt', async () => {
    const { ctx, store, provisioner } = await twoApps();

    await expect(
      grant(failingProvisioner(ctx, 'grantSelect'), {
        actor: admin,
        subject: crm,
        verb: 'read',
        resource: items,
      }),
    ).rejects.toThrow('postgres unreachable');

    // Geschlossen: weder Modell noch Postgres sagen ja.
    expect(await can(ctx, crm, 'read', items)).toBe(false);
    expect(provisioner.selectGrants.has(KEY)).toBe(false);
    // Die Zeile ist nicht weg, sondern als zurueckgerollt widerrufen.
    const rows = await store.grants.listForResource(items);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.revokedBy).toBe(GRANT_ROLLBACK_ACTOR);
    // Das Audit haelt den Fehlschlag fest.
    const audit = store.auditEntries.filter((e) => e.action === 'grant');
    expect(audit.at(-1)?.outcome).toBe('error');

    // Kein aktiver Rest blockiert den naechsten Versuch.
    const granted = await grant(ctx, { actor: admin, subject: crm, verb: 'read', resource: items });
    expect(granted.revokedAt).toBeNull();
    expect(provisioner.selectGrants.has(KEY)).toBe(true);
  });

  it('laesst die Zeile aktiv, wenn Postgres den Widerruf nicht schafft — der Widerruf laesst sich wiederholen', async () => {
    const { ctx, provisioner } = await twoApps();
    const granted = await grant(ctx, { actor: admin, subject: crm, verb: 'read', resource: items });

    await expect(
      revoke(failingProvisioner(ctx, 'revokeSelect'), { actor: admin, grantId: granted.id }),
    ).rejects.toThrow('postgres unreachable');

    // Zeile und Postgres stimmen weiter ueberein; nichts behauptet "widerrufen",
    // waehrend Postgres noch SELECT erlaubt.
    expect(await ctx.grants.findActiveById(granted.id)).not.toBeNull();
    expect(provisioner.selectGrants.has(KEY)).toBe(true);

    const revoked = await revoke(ctx, { actor: admin, grantId: granted.id });
    expect(revoked.revokedAt).not.toBeNull();
    expect(provisioner.selectGrants.has(KEY)).toBe(false);
    expect(await can(ctx, crm, 'read', items)).toBe(false);
  });

  it('nimmt das Recht in Postgres vor der Zeile zurueck', async () => {
    const { ctx, provisioner } = await twoApps();
    const granted = await grant(ctx, { actor: admin, subject: crm, verb: 'read', resource: items });
    const order: string[] = [];
    const observed: DomainContext = {
      ...ctx,
      provisioner: {
        ...provisioner,
        revokeSelect: async (input) => {
          order.push(
            `postgres:${(await ctx.grants.findActiveById(granted.id)) === null ? 'row-closed' : 'row-open'}`,
          );
          await provisioner.revokeSelect(input);
        },
      },
    };
    await revoke(observed, { actor: admin, grantId: granted.id });
    expect(order).toEqual(['postgres:row-open']);
  });
});

describe('Speicher im Prozess wie Postgres', () => {
  it('lehnt doppelte Namen, Versionen und aktive Freigaben mit ConflictError ab', async () => {
    const store = createMemoryStore();
    const app = await store.apps.create({
      name: 'crm',
      displayName: 'CRM',
      category: null,
      manifest: manifest('crm'),
      source: gitSource('crm'),
      schemaName: 'app_crm',
      dbRole: 'app_crm',
      createdBy: 'user:u-admin',
    });
    await expect(
      store.apps.create({
        name: 'crm-2',
        displayName: 'CRM',
        category: null,
        manifest: manifest('crm'),
        source: gitSource('crm'),
        // Andere Namen, aber dasselbe Schema: UNIQUE in Migration 0001.
        schemaName: 'app_crm',
        dbRole: 'app_crm_2',
        createdBy: 'user:u-admin',
      }),
    ).rejects.toBeInstanceOf(ConflictError);

    const deployment = { appId: app.id, version: '1.0.0', gitSha: 'abcdef1', requestedBy: 'x' };
    await store.deployments.create(deployment);
    // Auch nach einem Block: dieselbe Version ist dieselbe Zeile.
    await expect(store.deployments.create(deployment)).rejects.toBeInstanceOf(ConflictError);

    const agent = {
      name: 'helper',
      displayName: 'Helper',
      oauthClientId: 'c1',
      oauthClientSecretHash: 'h',
      ownerUserId: 'u-admin',
    };
    await store.agents.create(agent);
    await expect(store.agents.create({ ...agent, oauthClientId: 'c2' })).rejects.toBeInstanceOf(
      ConflictError,
    );

    const entry = { subject: crm, verb: 'read' as const, resource: items, grantedBy: 'x' };
    const first = await store.grants.insert(entry);
    await expect(store.grants.insert(entry)).rejects.toBeInstanceOf(ConflictError);
    // Nach dem Widerruf darf dieselbe Freigabe wieder entstehen (partieller Index).
    await store.grants.revoke(first.id, 'x', new Date());
    await expect(store.grants.insert(entry)).resolves.toBeDefined();
  });

  it('widerruft eine Freigabe nur einmal; der erste Widerruf bleibt stehen', async () => {
    const store = createMemoryStore();
    const entry = await store.grants.insert({
      subject: crm,
      verb: 'read',
      resource: items,
      grantedBy: 'x',
    });
    const first = await store.grants.revoke(entry.id, 'user:a', new Date('2026-01-01'));
    await expect(
      store.grants.revoke(entry.id, 'user:b', new Date('2026-02-02')),
    ).rejects.toBeInstanceOf(NotFoundError);
    expect((await store.grants.listAll(10))[0]?.revokedBy).toBe(first.revokedBy);
  });

  it('gibt eine Verweis-Quelle nicht an eine andere App weiter', async () => {
    const store = createMemoryStore();
    const target = { ref: 'tasks:task:1', kind: 'mention' as const, targetApp: 'tasks' };
    await store.refs.replace({
      source: 'wiki:page:1',
      app: 'wiki',
      updatedAt: new Date('2026-01-01'),
      targets: [target],
    });
    const result = await store.refs.replace({
      source: 'wiki:page:1',
      app: 'evil',
      updatedAt: new Date('2026-02-01'),
      targets: [],
    });
    expect(result.status).toBe('stale');
    expect(await store.refs.listOutgoing('wiki:page:1')).toHaveLength(1);
  });

  it('listet Apps nach Namen und kennt keine unbekannte App beim Setzen der Zeiger', async () => {
    const harness = createHarness();
    await seedBootstrapGrants(harness);
    for (const name of ['zeta', 'alpha', 'mitte']) {
      await createApp(harness.ctx, { actor: admin, name, manifest: manifest(name) });
    }
    expect((await harness.store.apps.listAll()).map((a) => a.name)).toEqual([
      'alpha',
      'mitte',
      'zeta',
    ]);
    await expect(
      harness.store.apps.setDeploymentPointers('app-unbekannt', null, null),
    ).rejects.toBeInstanceOf(NotFoundError);
  });

  it('ueberschreibt einen abgeschlossenen Agent-Lauf nicht', async () => {
    const store = createMemoryStore();
    const run = await store.agentRuns.create({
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
    const t0 = new Date('2026-01-01T00:00:00Z');
    await store.agentRuns.claimNext({ now: t0, leaseUntil: new Date(t0.getTime() + 1000) });

    // Der Sweep schliesst den Lauf, weil die Frist ablief ...
    expect(await store.agentRuns.failExpired(new Date(t0.getTime() + 5000), 'expired', 'x')).toBe(
      1,
    );
    // ... danach meldet sich der Worker doch noch als fertig.
    const late = await store.agentRuns.update(run.id, {
      status: 'succeeded',
      result: 'zu spaet',
      steps: 3,
    });
    expect(late.status).toBe('failed');
    expect(late.result).toBeNull();
    expect(late.errorCode).toBe('expired');
    // Auch ein Zwischenstand aendert einen abgeschlossenen Lauf nicht.
    expect((await store.agentRuns.update(run.id, { steps: 9 })).steps).toBe(0);
    // Ein Abschluss setzt `running` voraus: ein wartender Lauf wird nicht `succeeded`.
    const queued = await store.agentRuns.create({
      agentName: 'helper',
      triggerKind: 'manual',
      trigger: { kind: 'user', id: 'u-admin', email: null },
      source: null,
      sourceApp: null,
      sourcePath: null,
      prompt: 'zweiter',
      usedApps: [],
      dedupeKey: null,
    });
    if (queued === null) throw new Error('Lauf fehlt');
    expect((await store.agentRuns.update(queued.id, { status: 'succeeded' })).status).toBe(
      'queued',
    );
  });
});
