/**
 * Die Verwaltungs-Routen an ihrer Grenze (Nachtrag zum Audit-Befund):
 *
 * - `/api/grants` prueft Arten und Verb, bevor die Domaene sie sieht. Eine
 *   unbekannte Art scheiterte vorher erst am Audit-Eintrag in Postgres; der
 *   Versuch hinterliess keine Zeile und kam als 500 zurueck.
 * - Die Geschwister-Routen (Gruppen, Mitglieder, Agents, Apps, Deploys)
 *   beantworten falsche Rumpf-Formen mit 422, nicht mit einem Absturz.
 * - `/healthz` sagt oeffentlich nur `ok` und ob ein Alarm offen ist.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GET as healthz } from '../src/app/healthz/route';
import { POST as createAgentRoute } from '../src/app/api/agents/route';
import { POST as createAppRoute } from '../src/app/api/apps/route';
import { POST as deployRoute } from '../src/app/api/apps/[app]/deploys/route';
import { GET as listGrantsRoute, POST as grantRoute } from '../src/app/api/grants/route';
import { POST as addMemberRoute } from '../src/app/api/groups/[group]/members/route';
import { POST as createGroupRoute } from '../src/app/api/groups/route';
import { createAlarmSink, resetPlatformAlarms } from '../src/infra/alarms';
import { resetSessionReader, setSessionReader } from '../src/lib/actor';
import { GENERIC_PAGE_ERROR, publicErrorMessage } from '../src/lib/http';
import { setDomainContext } from '../src/lib/runtime';
import { PermissionDeniedError } from '../src/domain/errors';
import { createHarness, seedBootstrapGrants, type Harness } from './helpers';

const CONTROL_PLANE_HOST = 'control-plane.example.com';
const ENV: Record<string, string> = {
  DATABASE_URL: 'postgres://unused@localhost:1/none',
  APP_DATABASE_HOST: 'localhost:1/none',
  APPS_DOMAIN: 'apps.example.com',
  CONTROL_PLANE_HOST,
  CONTROL_PLANE_SERVICE_URL: 'http://openapps-control-plane:3000',
  OPENAPPS_AUTH_MASTER_SECRET: 'master-secret-nur-fuer-tests-0123456789',
};

function post(path: string, body: string): Request {
  return new Request(`https://${CONTROL_PLANE_HOST}${path}`, {
    method: 'POST',
    headers: {
      cookie: 'better-auth.session_token=abc',
      origin: `https://${CONTROL_PLANE_HOST}`,
      'content-type': 'application/json',
    },
    body,
  });
}

describe('Verwaltungs-Routen: Eingaben an der Grenze', () => {
  let harness: Harness;
  const previousEnv = new Map<string, string | undefined>();

  beforeEach(async () => {
    for (const [key, value] of Object.entries(ENV)) {
      previousEnv.set(key, process.env[key]);
      process.env[key] = value;
    }
    harness = createHarness({ appsDomain: 'apps.example.com' });
    await seedBootstrapGrants(harness);
    setDomainContext(harness.ctx);
    setSessionReader({
      read: () =>
        Promise.resolve({
          userId: 'u-admin',
          email: 'admin@example.com',
          groups: ['platform-admins'],
        }),
    });
  });

  afterEach(() => {
    setDomainContext(undefined);
    resetSessionReader();
    for (const [key, value] of previousEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const valid = {
    subjectKind: 'user',
    subjectId: 'u-lena',
    verb: 'read',
    resourceKind: 'app',
    resourceId: '*',
  };

  it('weist unbekannte Arten und Verben mit 422 ab, ohne die Domaene zu fragen', async () => {
    const before = harness.store.auditEntries.length;
    for (const body of [
      { ...valid, subjectKind: 'robot' },
      { ...valid, resourceKind: 'database' },
      { ...valid, verb: 'admin' },
      { ...valid, verb: 7 },
      { ...valid, subjectId: '' },
      { ...valid, resourceId: ['*'] },
      { ...valid, subjectKind: undefined },
    ]) {
      const response = await grantRoute(post('/api/grants', JSON.stringify(body)));
      expect(response.status, JSON.stringify(body)).toBe(422);
      expect(await response.json()).toMatchObject({ error: 'validation_failed' });
    }
    // Abgewiesen an der Grenze: kein halber Versuch in der Domaene.
    expect(harness.store.auditEntries.length).toBe(before);
  });

  it('weist einen Rumpf ab, der kein Objekt ist', async () => {
    for (const body of ['null', '[]', '"x"', '3', 'kein json']) {
      const response = await grantRoute(post('/api/grants', body));
      expect(response.status, body).toBe(422);
    }
  });

  it('legt eine gueltige Freigabe an und protokolliert sie', async () => {
    const response = await grantRoute(post('/api/grants', JSON.stringify(valid)));
    expect(response.status).toBe(201);
    const entry = harness.store.auditEntries.find((e) => e.action === 'grant');
    expect(entry?.outcome).toBe('allowed');
  });

  it('prueft resourceKind auch beim Lesen', async () => {
    const response = await listGrantsRoute(
      new Request(`https://${CONTROL_PLANE_HOST}/api/grants?resourceKind=database&resourceId=x`, {
        headers: { cookie: 'better-auth.session_token=abc' },
      }),
    );
    expect(response.status).toBe(422);
  });

  it('beantwortet falsche Formen in den Geschwister-Routen mit 422', async () => {
    const params = <T>(value: T) => ({ params: Promise.resolve(value) });
    const cases: [string, Promise<Response>][] = [
      ['groups name', createGroupRoute(post('/api/groups', JSON.stringify({ name: 5 })))],
      ['groups null', createGroupRoute(post('/api/groups', 'null'))],
      [
        'groups description',
        createGroupRoute(post('/api/groups', JSON.stringify({ name: 'x', description: 1 }))),
      ],
      [
        'members email',
        addMemberRoute(
          post('/api/groups/team/members', JSON.stringify({ email: ['a@b.c'] })),
          params({ group: 'team' }),
        ),
      ],
      ['agents name', createAgentRoute(post('/api/agents', JSON.stringify({ name: {} })))],
      [
        'apps manifest',
        createAppRoute(post('/api/apps', JSON.stringify({ name: 'x', manifest: 'y' }))),
      ],
      [
        'deploy version',
        deployRoute(
          post('/api/apps/crm/deploys', JSON.stringify({ version: 1, gitSha: 'abc' })),
          params({ app: 'crm' }),
        ),
      ],
      [
        'deploy uiActions',
        deployRoute(
          post(
            '/api/apps/crm/deploys',
            JSON.stringify({ version: '1', gitSha: 'abc', uiActions: [1] }),
          ),
          params({ app: 'crm' }),
        ),
      ],
    ];
    for (const [name, pending] of cases) {
      expect((await pending).status, name).toBe(422);
    }
  });
});

describe('Seiten: Fehlertext', () => {
  it('zeigt Meldungen der Domaene, sonst einen allgemeinen Text', () => {
    expect(publicErrorMessage(new PermissionDeniedError('no session'), 'test')).toBe('no session');
    const original = console.error;
    console.error = () => undefined;
    try {
      expect(
        publicErrorMessage(new Error('connect ECONNREFUSED 10.0.0.5:5432 user=cp'), 'test'),
      ).toBe(GENERIC_PAGE_ERROR);
      expect(publicErrorMessage('string', 'test')).toBe(GENERIC_PAGE_ERROR);
    } finally {
      console.error = original;
    }
  });
});

describe('/healthz', () => {
  afterEach(() => {
    resetPlatformAlarms();
  });

  it('sagt ohne Alarm nur ok', async () => {
    const response = healthz();
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('ok\n');
    expect(response.headers.get('x-openapps-gateway')).toBeNull();
  });

  it('sagt mit Alarm nur ok und alarm, ohne Art, App oder Befund', async () => {
    const logged: string[] = [];
    const sink = createAlarmSink({
      error: (line: string) => logged.push(line),
      info: () => undefined,
    });
    sink.raise({ kind: 'gateway_config', subject: 'app:geheim-projekt', problems: ['Zeile 12'] });

    const original = console.error;
    const serverLog: string[] = [];
    console.error = (...args: unknown[]) => {
      serverLog.push(args.join(' '));
    };
    let text: string;
    let header: string | null;
    try {
      const response = healthz();
      expect(response.status).toBe(200);
      text = await response.text();
      header = response.headers.get('x-openapps-gateway');
    } finally {
      console.error = original;
    }
    expect(text).toBe('ok\nalarm\n');
    expect(header).toBe('alarm');
    expect(text).not.toContain('geheim-projekt');
    expect(text).not.toContain('gateway_config');
    // Die Einzelheiten stehen im Server-Log.
    expect(serverLog.join('\n')).toContain('geheim-projekt');
  });
});
