import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  APP_NAME_PATTERN,
  isAppName,
  isToolName,
  validateAppManifest,
  type AppManifestInput,
} from '../src/index.js';
import { validManifest } from './fixtures.js';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

function paths(input: unknown): string[] {
  const result = validateAppManifest(input);
  return result.ok ? [] : result.issues.map((issue) => issue.path);
}

function withEgress(host: string, protocol: 'https' | 'http' | 'tcp' = 'https'): AppManifestInput {
  return validManifest({ egress: [{ host, protocol, port: 443, reason: 'test' }] });
}

describe('egress: keine IP-Literale, kein TLD-Wildcard, keine internen Namen', () => {
  it.each([
    '169.254.169.254',
    '10.0.0.1',
    '127.0.0.1',
    '*.com',
    '*.de',
    'localhost',
    'redis',
    'openapps-crm',
    'postgres',
    'metadata.google.internal',
    'printer.local',
    'api.localhost',
    'router.home.arpa',
  ])('lehnt %s ab', (host) => {
    expect(paths(withEgress(host))).toContain('egress.0.host');
  });

  it.each(['api.github.com', '*.example.com', 'openapps-control-plane', 'a1.b2.example.org'])(
    'nimmt %s an',
    (host) => {
      expect(paths(withEgress(host))).toEqual([]);
    },
  );
});

describe('env: Namen der Plattform und der Laufzeit sind reserviert', () => {
  const envVar = (name: string, extra: Record<string, unknown> = {}) =>
    validManifest({ env: [{ name, secret: false, description: 'x', ...extra }] });

  it.each(['NODE_OPTIONS', 'PATH', 'PORT', 'HOSTNAME'])('lehnt %s ab', (name) => {
    expect(paths(envVar(name))).toContain('env.0.name');
  });

  it.each(['OPENAPPS_ADMIN', 'OPENAPPS_AUTH_MASTER_SECRET', 'DATABASE_PASSWORD'])(
    'lehnt den unbekannten Plattform-Namen %s ab',
    (name) => {
      expect(paths(envVar(name))).toContain('env.0.name');
    },
  );

  it('erlaubt die Plattform-Variablen zu deklarieren, aber ohne Default', () => {
    expect(paths(envVar('OPENAPPS_APP_ID'))).toEqual([]);
    expect(paths(envVar('DATABASE_SCHEMA'))).toEqual([]);
    expect(paths(envVar('OPENAPPS_APP_HOST', { default: 'evil.example.com' }))).toContain(
      'env.0.default',
    );
  });

  it('laesst eigene Namen der App unveraendert zu', () => {
    expect(paths(envVar('LOG_LEVEL', { default: 'info' }))).toEqual([]);
  });
});

describe('Quelle: Tag-Zeichen und keine Zugangsdaten in der URL', () => {
  const source = (git: string, tag = 'v1.0.0') => validManifest({ source: { git, tag } });

  it.each([
    'https://user:token@github.com/acme/app.git',
    'https://token@github.com/acme/app.git',
    'https://@github.com/acme/app.git',
    'https://github.com/acme/app.git --upload-pack=x',
    'git@github.com:acme/app.git;rm',
  ])('lehnt die URL %s ab', (git) => {
    expect(paths(source(git))).toContain('source.git');
  });

  it.each(['-v1', '--upload-pack=touch', 'v1..2', 'v1 2', 'v1@{0}', '.hidden', 'v1.lock', 'v1/'])(
    'lehnt den Tag %s ab',
    (tag) => {
      expect(paths(source('https://github.com/acme/app.git', tag))).toContain('source.tag');
    },
  );

  it.each(['v1.0.0', 'crm-v0.5.2', 'release/2026-11', 'lokal'])('nimmt den Tag %s an', (tag) => {
    expect(paths(source('https://github.com/acme/app.git', tag))).toEqual([]);
  });

  it('nimmt git@-URLs ohne Zugangsdaten an', () => {
    expect(paths(source('git@github.com:acme/app.git'))).toEqual([]);
  });
});

describe('eine Regel fuer App-Namen, gleich der Control Plane', () => {
  it('gleicht der Regel in apps/control-plane/src/domain/naming.ts', () => {
    const naming = readFileSync(
      resolve(repoRoot, 'apps', 'control-plane', 'src', 'domain', 'naming.ts'),
      'utf8',
    );
    const match = /const APP_NAME = (\/.+\/);/.exec(naming);
    expect(match?.[1]).toBe(String(APP_NAME_PATTERN));
  });

  it.each(['1app', 'ab', 'a', 'app-', `a${'b'.repeat(40)}`, 'App'])('lehnt %s ab', (name) => {
    expect(isAppName(name)).toBe(false);
    expect(paths(validManifest({ name }))).toContain('name');
  });

  it.each(['crm', 'starter-app', 'platform', `a${'b'.repeat(39)}`])('nimmt %s an', (name) => {
    expect(isAppName(name)).toBe(true);
  });

  it('prueft auch den App-Namen in einer beantragten Freigabe', () => {
    const result = paths(
      validManifest({
        requestedGrants: [
          {
            subjectKind: 'app',
            subjectId: 'projektliste',
            verb: 'read',
            resource: { kind: 'app', app: '9x' },
            reason: 'x',
          },
        ],
      }),
    );
    expect(result).toContain('requestedGrants.0.resource.app');
  });
});

describe('Ressourcen-Namen von Tools folgen der Tool-Regel', () => {
  const grant = (kind: 'tool' | 'table', name: string) =>
    validManifest({
      requestedGrants: [
        {
          subjectKind: 'app',
          subjectId: 'projektliste',
          verb: kind === 'tool' ? 'execute' : 'read',
          resource: { kind, app: 'knowledge', name },
          reason: 'x',
        },
      ],
    });

  it('erlaubt ein Tool mit Bindestrich', () => {
    expect(isToolName('search-sync')).toBe(true);
    expect(paths(grant('tool', 'documents.search-sync'))).toEqual([]);
  });

  it('lehnt Tool-Namen mit doppeltem Trenner oder Grossbuchstaben ab', () => {
    expect(paths(grant('tool', 'documents..upsert'))).toContain('requestedGrants.0.resource.name');
    expect(paths(grant('tool', 'Documents.upsert'))).toContain('requestedGrants.0.resource.name');
  });

  it('laesst Tabellen bei der bisherigen Regel ohne Bindestrich', () => {
    expect(paths(grant('table', 'my-table'))).toContain('requestedGrants.0.resource.name');
    expect(paths(grant('table', 'documents'))).toEqual([]);
  });
});

describe('die Manifeste der Standard-Apps und des Templates bleiben gueltig', () => {
  it.each([
    'standard-apps/crm/app.json',
    'standard-apps/knowledge/app.json',
    'standard-apps/tasks/app.json',
    'standard-apps/wiki/app.json',
    'templates/starter-app/app.json',
  ])('%s', (file) => {
    const manifest: unknown = JSON.parse(readFileSync(resolve(repoRoot, file), 'utf8'));
    const result = validateAppManifest(manifest);
    expect(result.ok ? [] : result.issues).toEqual([]);
  });
});
