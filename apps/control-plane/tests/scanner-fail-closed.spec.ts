/**
 * Die Scanner fallen zu, nicht auf.
 *
 * Drei Wege, auf denen ein Scanner bisher „nichts gefunden" melden konnte,
 * ohne gelaufen zu sein: Zeitgrenze (SIGKILL, `code` null wurde 1), Abbruch
 * durch ein Signal, und Code 1 mit leerem Bericht. Dazu der vierte: Das
 * gepruefte Repo bringt eine eigene Scanner-Konfiguration mit, die ihn zum
 * Schweigen bringt.
 *
 * Die Prozesstests laufen mit `node` als Stellvertreter des Scanners — echtes
 * gitleaks und semgrep sind hier nicht noetig, geprueft wird unser Aufruf.
 */

import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { gitleaksStep, semgrepStep } from '../src/domain/review-gate';
import type { ReviewInput, ScannerOutput } from '../src/domain/review-gate/types';
import { createFixedScanner } from '../src/infra/memory/doubles';
import { createCommandScanner, gitleaksScanner, semgrepScanner } from '../src/infra/scanners';
import { emptyManifest } from './helpers';

const dirs: string[] = [];
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function input(repoDir: string): ReviewInput {
  return {
    appId: 'a-1',
    deploymentId: 'd-1',
    version: '1.0.0',
    gitSha: 'a'.repeat(40),
    repoDir,
    manifest: emptyManifest('scan'),
    uiActions: [],
    codeFacts: { tables: [], tools: [], envVars: [] },
  };
}

/** Ein Programm, das seine Argumente und sein Arbeitsverzeichnis auf stderr schreibt. */
function echoBinary(stdout: string, exitCode = 0): string {
  const dir = tempDir('openapps-fake-scanner-');
  const file = join(dir, 'scanner');
  writeFileSync(
    file,
    `#!/bin/sh\necho "cwd=$(pwd) args=$*" >&2\nprintf '%s' '${stdout}'\nexit ${String(exitCode)}\n`,
  );
  chmodSync(file, 0o755);
  return file;
}

describe('Prozess: Zeitgrenze und Signal sind ein Fehler, kein Ergebnis', () => {
  it('meldet eine ueberschrittene Zeitgrenze als failure', async () => {
    const scanner = createCommandScanner({
      command: process.execPath,
      args: () => ['-e', 'setTimeout(() => {}, 10000)'],
      timeoutMs: 100,
    });
    const output = await scanner.run({ repoDir: tempDir('openapps-repo-') });
    expect(output.failure).toMatch(/aborted after 100 ms/);
    expect(output.exitCode).not.toBe(0);
    expect(output.exitCode).not.toBe(1);
  });

  it('meldet den Abbruch durch ein Signal als failure', async () => {
    const scanner = createCommandScanner({
      command: process.execPath,
      args: () => ['-e', "process.kill(process.pid, 'SIGTERM')"],
    });
    const output = await scanner.run({ repoDir: tempDir('openapps-repo-') });
    expect(output.failure).toMatch(/signal SIGTERM/);
  });

  it('meldet ein Programm, das nicht startet, als failure', async () => {
    const scanner = createCommandScanner({
      command: join(tempDir('openapps-none-'), 'gibt-es-nicht'),
      args: () => [],
    });
    const output = await scanner.run({ repoDir: tempDir('openapps-repo-') });
    expect(output.failure).toMatch(/could not start/);
  });

  it('laeuft nicht in der Arbeitskopie, damit der Scanner dort keine Dateien liest', async () => {
    const repo = tempDir('openapps-repo-');
    const output = await createCommandScanner({
      command: echoBinary('[]'),
      args: (repoDir) => [repoDir],
    }).run({ repoDir: repo });
    expect(output.failure).toBeUndefined();
    const cwd = /cwd=(\S+)/.exec(output.stderr ?? '')?.[1] ?? '';
    expect(cwd).not.toBe('');
    expect(cwd).not.toContain(repo);
  });
});

describe('Steps: ohne verwertbaren Bericht blockiert es', () => {
  const cases: readonly [string, ScannerOutput][] = [
    ['failure gesetzt', { exitCode: -1, stdout: '', failure: 'aborted after 120000 ms' }],
    ['Code 1 und leerer Bericht', { exitCode: 1, stdout: '' }],
    ['Code 1 und unlesbarer Bericht', { exitCode: 1, stdout: '{"trunc' }],
    ['Code 0 und kein Bericht', { exitCode: 0, stdout: '' }],
    ['Code 0 und unlesbarer Bericht', { exitCode: 0, stdout: 'not json' }],
  ];

  for (const [label, output] of cases) {
    it(`gitleaks: ${label}`, async () => {
      const result = await gitleaksStep(createFixedScanner(output))
        .run(input('/tmp/x'))
        .catch((e: unknown) => ({ error: String(e) }));
      expect(result.error).toBeDefined();
    });

    it(`semgrep: ${label}`, async () => {
      const result = await semgrepStep(createFixedScanner(output))
        .run(input('/tmp/x'))
        .catch((e: unknown) => ({ error: String(e) }));
      expect(result.error).toBeDefined();
    });
  }

  it('gitleaks: Code 1 mit leerer Liste ist ein Widerspruch und blockiert', async () => {
    const result = await gitleaksStep(createFixedScanner({ exitCode: 1, stdout: '[]' })).run(
      input('/tmp/x'),
    );
    expect(result.error).toMatch(/lists no findings/);
  });

  it('semgrep: Code 1 ohne Ergebnisse ist ein Widerspruch und blockiert', async () => {
    const result = await semgrepStep(
      createFixedScanner({ exitCode: 1, stdout: '{"results": [], "errors": []}' }),
    ).run(input('/tmp/x'));
    expect(result.error).toMatch(/lists no findings/);
  });

  it('ein sauberer Lauf bleibt sauber', async () => {
    const g = await gitleaksStep(createFixedScanner({ exitCode: 0, stdout: '[]' })).run(
      input('/tmp/x'),
    );
    const s = await semgrepStep(
      createFixedScanner({ exitCode: 0, stdout: '{"results": [], "errors": []}' }),
    ).run(input('/tmp/x'));
    expect(g.error).toBeUndefined();
    expect(s.error).toBeUndefined();
  });
});

describe('Das gepruefte Repo schaltet die Scanner nicht ab', () => {
  for (const [name, file, make] of [
    ['gitleaks', '.gitleaksignore', gitleaksScanner],
    ['gitleaks', '.gitleaks.toml', gitleaksScanner],
    ['semgrep', '.semgrepignore', semgrepScanner],
  ] as const) {
    it(`${name}: ${file} im Repo blockiert, bevor der Scanner startet`, async () => {
      const repo = tempDir('openapps-repo-');
      mkdirSync(join(repo, 'src', 'tief'), { recursive: true });
      writeFileSync(join(repo, 'src', 'tief', file), '*\n');
      // Ein Scanner, der „nichts gefunden" sagen wuerde, falls er liefe.
      const binary = echoBinary(name === 'gitleaks' ? '[]' : '{"results":[]}');

      const output = await make(binary).run({ repoDir: repo });
      expect(output.failure).toContain(join('src', 'tief', file));
      expect(output.stderr ?? '').not.toContain('args=');
    });
  }

  it('gitleaks laeuft mit Plattform-Konfiguration und ohne Ignore-Datei des Repos', async () => {
    const repo = tempDir('openapps-repo-');
    const output = await gitleaksScanner(echoBinary('[]')).run({ repoDir: repo });
    const args = /args=(.*)/.exec(output.stderr ?? '')?.[1] ?? '';
    expect(args).toMatch(/--config \S+gitleaks\.toml/);
    expect(args).toMatch(/--gitleaks-ignore-path \S+/);
    expect(args).not.toMatch(new RegExp(`--gitleaks-ignore-path ${repo}`));
    expect(args).toContain(`--source ${repo}`);
  });

  it('semgrep laeuft ohne nosemgrep-Kommentare und ohne Metriken', async () => {
    const repo = tempDir('openapps-repo-');
    const output = await semgrepScanner(echoBinary('{"results":[]}')).run({ repoDir: repo });
    const args = /args=(.*)/.exec(output.stderr ?? '')?.[1] ?? '';
    expect(args).toContain('--disable-nosem');
    expect(args).toContain('--metrics=off');
  });
});
