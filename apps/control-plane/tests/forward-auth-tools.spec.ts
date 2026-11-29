/**
 * Forward-Auth: Tools einer App, Cookie und Audit (Nachtrag zum Audit-Befund).
 *
 * Die riskanten Faelle zuerst:
 *
 * - Ein Mensch mit `read` auf die App ruft `/<app>/api/tools/<tool>` aus dem
 *   Browser: 403, mit Audit-Zeile. Erst `execute` auf `tool:<app>.<tool>`
 *   oeffnet den Pfad — dieselbe Ressource wie auf dem Weg ueber den MCP.
 * - Pfade, die nach Tool aussehen, aber keinen eindeutigen Namen tragen
 *   (Kodierung, Gross-/Kleinschreibung, weitere Segmente): 403.
 * - Das Session-Cookie geht fuer Apps nie in der Antwort zurueck (Traefik
 *   loescht es dann), fuer die Control Plane immer.
 * - Ins Audit geht der Pfad ohne Query.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp, grant } from '../src/domain';
import { resetSessionReader, setSessionReader } from '../src/lib/actor';
import { setDomainContext } from '../src/lib/runtime';
import { createBetterAuthSessionReader, denyAllSessions } from '../src/lib/session';
import { admin, createHarness, manifest, seedBootstrapGrants, type Harness } from './helpers';
import { GET } from '../src/app/api/authz/forward/route';

const CONTROL_PLANE_HOST = 'control-plane.example.com';
const APPS_DOMAIN = 'apps.example.com';
const COOKIE = 'better-auth.session_token=abc';

const ENV: Record<string, string> = {
  DATABASE_URL: 'postgres://unused@localhost:1/none',
  APP_DATABASE_HOST: 'localhost:1/none',
  APPS_DOMAIN,
  CONTROL_PLANE_HOST,
  CONTROL_PLANE_SERVICE_URL: 'http://openapps-control-plane:3000',
  OPENAPPS_AUTH_MASTER_SECRET: 'master-secret-nur-fuer-tests-0123456789',
};

function asLena(groups: readonly string[] = []): void {
  setSessionReader(
    createBetterAuthSessionReader({
      auth: {
        api: {
          getSession(context: { headers: Headers }) {
            if (context.headers.get('cookie') === null) return Promise.resolve(null);
            return Promise.resolve({ user: { id: 'u-lena', email: 'lena@example.com' } });
          },
        },
      },
      groups: { groupsFor: () => Promise.resolve(groups) },
    }),
  );
}

function forward(host: string, uri: string, cookie: string | null = COOKIE): Promise<Response> {
  const headers = new Headers({
    'x-forwarded-host': host,
    'x-forwarded-uri': uri,
    'x-forwarded-method': 'POST',
  });
  if (cookie !== null) headers.set('cookie', cookie);
  return GET(new Request(`http://openapps-control-plane:3000/api/authz/forward`, { headers }));
}

describe('Forward-Auth: Tools, Cookie, Audit', () => {
  let harness: Harness;
  let appId: string;
  const previousEnv = new Map<string, string | undefined>();

  beforeEach(async () => {
    for (const [key, value] of Object.entries(ENV)) {
      previousEnv.set(key, process.env[key]);
      process.env[key] = value;
    }
    harness = createHarness({ appsDomain: APPS_DOMAIN });
    await seedBootstrapGrants(harness);
    setDomainContext(harness.ctx);
    setSessionReader(denyAllSessions);
    await createApp(harness.ctx, { actor: admin, name: 'crm', manifest: manifest('crm') });
    const app = await harness.ctx.apps.findByName('crm');
    if (app === null) throw new Error('App crm wurde nicht angelegt');
    appId = app.id;
    // Lena darf die App lesen — und nur das.
    await grant(harness.ctx, {
      actor: admin,
      subject: { kind: 'user', id: 'u-lena' },
      verb: 'read',
      resource: { kind: 'app', id: appId },
    });
    asLena();
  });

  afterEach(() => {
    setDomainContext(undefined);
    resetSessionReader();
    for (const [key, value] of previousEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  function toolAudits() {
    return harness.store.auditEntries.filter((entry) => entry.action === 'forward_auth_tool');
  }

  it('sperrt ein Tool fuer jemanden, der die App nur lesen darf, und protokolliert es', async () => {
    const response = await forward(APPS_DOMAIN, '/crm/api/tools/contacts.delete');
    expect(response.status).toBe(403);
    expect(response.headers.get('x-auth-signature')).toBeNull();

    const audits = toolAudits();
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      actor: { kind: 'user', id: 'u-lena' },
      resource: { kind: 'tool', id: 'crm.contacts.delete' },
      outcome: 'denied',
      reason: 'no grant on the tool',
    });
  });

  it('oeffnet das Tool mit execute auf genau dieses Tool, kein anderes', async () => {
    await grant(harness.ctx, {
      actor: admin,
      subject: { kind: 'user', id: 'u-lena' },
      verb: 'execute',
      resource: { kind: 'tool', id: 'crm.contacts.list' },
    });

    const allowed = await forward(APPS_DOMAIN, '/crm/api/tools/contacts.list');
    expect(allowed.status).toBe(200);
    expect(allowed.headers.get('x-auth-user-id')).toBe('u-lena');

    const other = await forward(APPS_DOMAIN, '/crm/api/tools/contacts.delete');
    expect(other.status).toBe(403);

    expect(toolAudits().map((entry) => [entry.resource?.id, entry.outcome])).toEqual([
      ['crm.contacts.list', 'allowed'],
      ['crm.contacts.delete', 'denied'],
    ]);
  });

  it('wirkt ueber eine Gruppe wie jede andere Freigabe', async () => {
    await grant(harness.ctx, {
      actor: admin,
      subject: { kind: 'group', id: 'vertrieb' },
      verb: 'execute',
      resource: { kind: 'tool', id: 'crm.contacts.list' },
    });
    expect((await forward(APPS_DOMAIN, '/crm/api/tools/contacts.list')).status).toBe(403);
    asLena(['vertrieb']);
    expect((await forward(APPS_DOMAIN, '/crm/api/tools/contacts.list')).status).toBe(200);
  });

  it('sperrt Tool-Pfade mit Kodierung, anderer Schreibweise oder ohne eindeutigen Namen', async () => {
    // Selbst mit execute auf alle Tools der Plattform: Ein Pfad ohne
    // eindeutigen Tool-Namen ist keine Freigabe wert.
    await grant(harness.ctx, {
      actor: admin,
      subject: { kind: 'user', id: 'u-lena' },
      verb: 'execute',
      resource: { kind: 'tool', id: 'crm.contacts.list' },
    });
    for (const uri of [
      '/crm/api/tools',
      '/crm/api/tools/',
      '/crm/api/tools/a/b',
      '/crm/api/tools/contacts.list/extra',
      '/crm/api/tools/%2e%2e',
      '/crm/api/tools/Contacts.List',
      '/crm/api/tools/%ZZ',
      '/crm/api/%74ools/contacts.delete',
      '/crm/API/Tools/contacts.delete',
      '/crm//api//tools/contacts.delete',
      '/crm/./api/tools/contacts.delete',
      '/crm/x/../api/tools/contacts.delete',
    ]) {
      const response = await forward(APPS_DOMAIN, uri);
      expect(response.status, uri).toBe(403);
    }
  });

  it('laesst Seiten und andere Pfade der App beim Leserecht', async () => {
    for (const uri of ['/crm', '/crm/', '/crm/contacts/1', '/crm/api/health', '/crm/toolsx']) {
      expect((await forward(APPS_DOMAIN, uri)).status, uri).toBe(200);
    }
    expect(toolAudits()).toHaveLength(0);
  });

  it('gibt fuer Apps nie einen Cookie zurueck, fuer die Control Plane immer', async () => {
    const app = await forward(APPS_DOMAIN, '/crm/contacts');
    expect(app.status).toBe(200);
    // Traefik loescht `Cookie` aus der Anfrage an den Dienst, wenn die Antwort
    // ihn nicht traegt (`FORWARD_AUTH_REPLACED_HEADERS`).
    expect(app.headers.get('cookie')).toBeNull();

    const controlPlane = await forward(CONTROL_PLANE_HOST, '/grants');
    expect(controlPlane.status).toBe(200);
    expect(controlPlane.headers.get('cookie')).toBe(COOKIE);

    // Oeffentliche Pfade brauchen ihn auch: der OAuth-Rueckweg liest den
    // State-Cookie.
    const callback = await forward(CONTROL_PLANE_HOST, '/api/auth/callback/google?code=x');
    expect(callback.status).toBe(200);
    expect(callback.headers.get('cookie')).toBe(COOKIE);

    const platform = await forward(APPS_DOMAIN, '/_platform/search');
    expect(platform.status).toBe(200);
    expect(platform.headers.get('cookie')).toBe(COOKIE);
  });

  it('schreibt den Pfad ohne Query ins Audit', async () => {
    await forward(APPS_DOMAIN, '/crm/contacts?q=geheimer-kunde&token=abc');
    const entry = harness.store.auditEntries.find((e) => e.action === 'forward_auth');
    expect(entry?.detail).toEqual({ host: APPS_DOMAIN, path: '/crm/contacts' });
    expect(JSON.stringify(harness.store.auditEntries)).not.toContain('geheimer-kunde');
  });
});
