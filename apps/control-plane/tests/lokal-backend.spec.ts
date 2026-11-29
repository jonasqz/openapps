/**
 * Der lokale Betrieb (ADR 0011). Riskant ist hier zweierlei: dass die Env der
 * App — DSN mit Passwort, App-Secret — lesbar herumliegt, und dass der
 * Checkout etwas anderes als eine registrierte lokale App holt.
 */

import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
  existsSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createLokalBackend, createLokalRepositoryBackend } from '../src/adapters/lokal';
import { readFileSync as readText } from 'node:fs';

let root: string;
let config: { runtimeDir: string; sourceDir: string; startTimeoutMs: number };

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'lokal-test-'));
  config = {
    runtimeDir: join(root, 'run'),
    sourceDir: join(root, 'quellen'),
    startTimeoutMs: 50,
  };
  mkdirSync(join(config.sourceDir, 'crm', 'src'), { recursive: true });
  mkdirSync(join(config.sourceDir, 'crm', 'node_modules', 'x'), { recursive: true });
  writeFileSync(join(config.sourceDir, 'crm', 'app.json'), '{}');
  writeFileSync(join(config.sourceDir, 'crm', 'src', 'a.ts'), 'export {}');
  writeFileSync(join(config.sourceDir, 'crm', 'node_modules', 'x', 'i.js'), '');
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  vi.unstubAllGlobals();
});

const spec = { appName: 'crm', gitUrl: 'x', gitRef: 'y', networkAlias: 'openapps-crm', port: 3000 };

describe('lokales Deploy-Backend', () => {
  it('legt die Env nur fuer den Eigentuemer lesbar ab', async () => {
    const backend = createLokalBackend(config);
    const { backendRef } = await backend.createApp(spec);
    await backend.setEnv(backendRef, { DATABASE_URL: 'postgres://app_crm:geheim@db/x' });
    const mode = statSync(join(config.runtimeDir, 'crm', 'env.json')).mode & 0o777;
    expect(mode).toBe(0o600);
  });

  it('schaltet lokal die Beispieldaten ein, und nur hier', async () => {
    const backend = createLokalBackend(config);
    const { backendRef } = await backend.createApp(spec);
    await backend.setEnv(backendRef, { DATABASE_URL: 'postgres://app_crm:geheim@db/x' });
    const env = JSON.parse(
      readFileSync(join(config.runtimeDir, 'crm', 'env.json'), 'utf8'),
    ) as Record<string, string>;
    expect(env.OPENAPPS_SAMPLE_DATA).toBe('1');
    expect(env.DATABASE_URL).toBe('postgres://app_crm:geheim@db/x');
  });

  it('zieht die Env nach: neue Schluessel dazu, DATABASE_URL und Beispieldaten bleiben (ADR 0020)', async () => {
    const backend = createLokalBackend(config);
    const { backendRef } = await backend.createApp(spec);
    await backend.setEnv(backendRef, {
      DATABASE_URL: 'postgres://app_crm:geheim@db/x',
      OPENAPPS_APP_ID: 'crm',
    });
    await backend.mergeEnv(backendRef, {
      OPENAPPS_APP_ID: 'crm',
      OPENAPPS_CALL_SECRET: 'c'.repeat(64),
    });
    const path = join(config.runtimeDir, 'crm', 'env.json');
    const env = JSON.parse(readFileSync(path, 'utf8')) as Record<string, string>;
    expect(env).toEqual({
      DATABASE_URL: 'postgres://app_crm:geheim@db/x',
      OPENAPPS_APP_ID: 'crm',
      OPENAPPS_SAMPLE_DATA: '1',
      OPENAPPS_CALL_SECRET: 'c'.repeat(64),
    });
    expect(statSync(path).mode & 0o777).toBe(0o600);
    // Ein zweiter Lauf mit derselben Env aendert nichts.
    await backend.mergeEnv(backendRef, { OPENAPPS_CALL_SECRET: 'c'.repeat(64) });
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual(env);
  });

  it('nimmt keine App ohne lokale Quelle an', async () => {
    const backend = createLokalBackend(config);
    await expect(backend.createApp({ ...spec, appName: 'gibtsnicht' })).rejects.toThrow();
  });

  it('weist fremde Referenzen ab (kein Pfad aus dem Aufrufer)', async () => {
    const backend = createLokalBackend(config);
    await expect(backend.setEnv('lokal:../../etc', {})).rejects.toThrow(/unknown local reference/);
    await expect(backend.setEnv('coolify:abc', {})).rejects.toThrow(/unknown local reference/);
    await expect(backend.mergeEnv('lokal:../../etc', {})).rejects.toThrow(
      /unknown local reference/,
    );
  });

  it('gilt erst als gestartet, wenn die App Unsigniertes mit 401 ablehnt', async () => {
    const backend = createLokalBackend(config);
    const { backendRef } = await backend.createApp(spec);

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('{}', { status: 200 })),
    );
    // 200 auf einen unsignierten Aufruf ist keine laufende App, sondern eine offene.
    expect((await backend.deploy({ backendRef, gitSha: 'a' })).ok).toBe(false);

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('{}', { status: 401 })),
    );
    expect((await backend.deploy({ backendRef, gitSha: 'a' })).ok).toBe(true);
    expect(existsSync(join(config.runtimeDir, 'crm', 'deploy.json'))).toBe(true);
  });

  it('meldet das Inventar als nicht erreichbar statt als sauber', async () => {
    const backend = createLokalBackend(config);
    expect((await backend.readAppGatewayFacts('lokal:crm')).state).toBe('unreachable');
  });
});

describe('lokales Repo-Backend', () => {
  it('erlaubt als einziger Anschluss eine Arbeitskopie des Aufrufers und kennt nur eigene Quellen', () => {
    const repos = createLokalRepositoryBackend(config);
    expect(repos.acceptsCallerWorkingCopy).toBe(true);
    expect(repos.ownsRepository?.('https://lokal.invalid/crm')).toBe(true);
    expect(repos.ownsRepository?.('https://lokal.invalid/../quellen')).toBe(false);
    expect(repos.ownsRepository?.('https://github.com/acme/crm')).toBe(false);
  });

  it('holt nur Quellen unter https://lokal.invalid/<app>', async () => {
    const repos = createLokalRepositoryBackend(config);
    await expect(
      repos.checkout({ gitUrl: 'https://github.com/acme/crm', gitSha: 'a' }),
    ).rejects.toThrow();
    await expect(
      repos.checkout({ gitUrl: 'https://lokal.invalid/../quellen', gitSha: 'a' }),
    ).rejects.toThrow();
  });

  it('kopiert den Quelltext ohne node_modules und raeumt wieder auf', async () => {
    const repos = createLokalRepositoryBackend(config);
    const created = await repos.createFromTemplate({
      appName: 'crm',
      description: '',
      requestedBy: 'x',
    });
    expect(created.gitUrl).toBe('https://lokal.invalid/crm');
    const checkout = await repos.checkout({ gitUrl: created.gitUrl, gitSha: 'a' });
    expect(existsSync(join(checkout.dir, 'src', 'a.ts'))).toBe(true);
    expect(existsSync(join(checkout.dir, 'node_modules'))).toBe(false);
    await checkout.dispose();
    expect(existsSync(checkout.dir)).toBe(false);
  });

  describe('neue App aus der Vorlage (ADR 0015)', () => {
    const vorlage = () => {
      const dir = join(root, 'vorlage');
      mkdirSync(join(dir, 'src'), { recursive: true });
      mkdirSync(join(dir, 'node_modules', 'x'), { recursive: true });
      writeFileSync(
        join(dir, 'app.json'),
        JSON.stringify({
          name: 'starter-app',
          displayName: 'Starter',
          description: 'alt',
          version: '9.9.9',
        }),
      );
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: '@openapps/starter-app' }));
      writeFileSync(join(dir, 'src', 'page.tsx'), 'export {}');
      writeFileSync(join(dir, 'tsconfig.tsbuildinfo'), '{}');
      return dir;
    };

    it('legt den Ordner aus der Vorlage an, mit Name und Beschreibung, ohne Bauartefakte', async () => {
      const repos = createLokalRepositoryBackend({ ...config, templateDir: vorlage() });
      const created = await repos.createFromTemplate({
        appName: 'urlaub',
        description: 'Urlaubsantraege',
        requestedBy: 'agent:operator',
      });
      expect(created.gitUrl).toBe('https://lokal.invalid/urlaub');

      const dir = join(config.sourceDir, 'urlaub');
      const manifest = JSON.parse(readText(join(dir, 'app.json'), 'utf8')) as Record<
        string,
        unknown
      >;
      expect(manifest).toMatchObject({
        name: 'urlaub',
        description: 'Urlaubsantraege',
        version: '0.1.0',
      });
      const pkg = JSON.parse(readText(join(dir, 'package.json'), 'utf8')) as { name: string };
      expect(pkg.name).toBe('@openapps/app-urlaub');
      expect(existsSync(join(dir, 'src', 'page.tsx'))).toBe(true);
      expect(existsSync(join(dir, 'node_modules'))).toBe(false);
      expect(existsSync(join(dir, 'tsconfig.tsbuildinfo'))).toBe(false);
    });

    it('ueberschreibt eine vorhandene App nie', async () => {
      const repos = createLokalRepositoryBackend({ ...config, templateDir: vorlage() });
      await repos.createFromTemplate({ appName: 'crm', description: 'neu', requestedBy: 'x' });
      expect(readText(join(config.sourceDir, 'crm', 'app.json'), 'utf8')).toBe('{}');
      expect(existsSync(join(config.sourceDir, 'crm', 'src', 'a.ts'))).toBe(true);
    });

    it('nimmt ohne Vorlage nur vorhandene Apps an, und keinen Pfad als Namen', async () => {
      const repos = createLokalRepositoryBackend(config);
      await expect(
        repos.createFromTemplate({ appName: 'neu', description: '', requestedBy: 'x' }),
      ).rejects.toThrow(/LOKAL_TEMPLATE_DIR/);
      const mitVorlage = createLokalRepositoryBackend({ ...config, templateDir: vorlage() });
      await expect(
        mitVorlage.createFromTemplate({
          appName: '../ausbruch',
          description: '',
          requestedBy: 'x',
        }),
      ).rejects.toThrow(/invalid app name/);
    });
  });
});
