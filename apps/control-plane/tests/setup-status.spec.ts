/**
 * `get_setup_status` (ADR 0026, 3): wer ihn sieht, was er meldet, und dass
 * nie ein Wert aus der Env darin steht.
 */

import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createConfiguredRepositoryBackend } from '../src/adapters/github';
import { getSetupStatus, PermissionDeniedError, type DomainContext } from '../src/domain';
import { createScriptedModelProvider, scriptedModelSetup } from '../src/infra/memory/doubles';
import { binaryAvailable } from '../src/infra/scanners';
import { createHarness, admin, seedBootstrapGrants } from './helpers';

async function adminHarness(overrides: Partial<DomainContext> = {}) {
  const harness = createHarness();
  await seedBootstrapGrants(harness);
  return { ...harness, ctx: { ...harness.ctx, ...overrides } };
}

describe('get_setup_status', () => {
  it('ist ohne read auf app:* gesperrt, und das steht im Audit-Log', async () => {
    const harness = await adminHarness();
    await expect(
      getSetupStatus(harness.ctx, { actor: { kind: 'user', id: 'u-ben', groups: [] } }),
    ).rejects.toBeInstanceOf(PermissionDeniedError);
    await expect(
      getSetupStatus(harness.ctx, { actor: { kind: 'agent', id: 'builder' } }),
    ).rejects.toBeInstanceOf(PermissionDeniedError);
    const entries = harness.store.auditEntries.filter((e) => e.action === 'get_setup_status');
    expect(entries.map((e) => e.outcome)).toEqual(['denied', 'denied']);
  });

  it('meldet ohne Ablage, ohne Modell und ohne Scanner, was fehlt, ohne Werte', async () => {
    const harness = await adminHarness({
      repositories: createConfiguredRepositoryBackend({ GITHUB_TOKEN: 'geheimer-wert-42' }),
      scanners: { available: () => Promise.resolve(false) },
    });

    const status = await getSetupStatus(harness.ctx, { actor: admin });

    expect(status.complete).toBe(false);
    expect(status.items.map((i) => [i.id, i.state])).toEqual([
      ['code_storage', 'missing'],
      ['agent_write_access', 'missing'],
      ['model_provider', 'optional'],
      ['scanner_gitleaks', 'missing'],
      ['scanner_semgrep', 'missing'],
    ]);
    const codeStorage = status.items[0];
    expect(codeStorage?.detail).toContain('Recommended: GitHub');
    expect(codeStorage?.detail).toContain('GITHUB_OWNER');
    expect(JSON.stringify(status)).not.toContain('geheimer-wert-42');
    for (const item of status.items) expect(item.detail.length).toBeGreaterThan(10);
  });

  it('ist vollstaendig, wenn nur Optionales offen ist', async () => {
    const harness = await adminHarness({
      scanners: { available: () => Promise.resolve(true) },
    });
    const status = await getSetupStatus(harness.ctx, { actor: admin });
    expect(status.items.find((i) => i.id === 'model_provider')?.state).toBe('optional');
    expect(status.complete).toBe(true);
  });

  it('zaehlt ein konfiguriertes Modell als erledigt und ohne Scanner-Anschluss als offen', async () => {
    const harness = createHarness({ models: scriptedModelSetup(createScriptedModelProvider()) });
    await seedBootstrapGrants(harness);
    const status = await getSetupStatus(harness.ctx, { actor: admin });
    expect(status.items.find((i) => i.id === 'model_provider')?.state).toBe('done');
    expect(status.items.find((i) => i.id === 'scanner_gitleaks')).toMatchObject({
      state: 'missing',
    });
    expect(status.items.find((i) => i.id === 'scanner_gitleaks')?.detail).toContain(
      'could not be checked',
    );
  });
});

describe('binaryAvailable', () => {
  it('findet ein ausfuehrbares Programm im PATH und nur dort', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'openapps-bin-'));
    try {
      const file = join(dir, 'gitleaks');
      writeFileSync(file, '#!/bin/sh\n');
      chmodSync(file, 0o755);
      expect(await binaryAvailable('gitleaks', dir)).toBe(true);
      expect(await binaryAvailable('semgrep', dir)).toBe(false);
      expect(await binaryAvailable(file, '')).toBe(true);
      // Relative Pfade zaehlen nicht: was gemeint ist, waere unklar.
      expect(await binaryAvailable('./gitleaks', dir)).toBe(false);
      chmodSync(file, 0o644);
      expect(await binaryAvailable('gitleaks', dir)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
