/**
 * CSRF-Schutz der schreibenden Routen mit Session (`withSessionWriteGuard`).
 *
 * Zwei Schichten:
 *
 * 1. **Jede Route-Datei**, gelesen als Text: Jeder exportierte Handler fuer
 *    `POST`, `PUT`, `PATCH` oder `DELETE` muss `withSessionWriteGuard(...)`
 *    sein. Ausnahmen stehen unten mit Grund, und eine Ausnahme, die es nicht
 *    mehr gibt, laesst den Test ebenfalls scheitern. Eine neue Route ohne
 *    Schutz faellt damit hier auf, nicht erst im Betrieb.
 * 2. **Jeder geschuetzte Handler**, wirklich aufgerufen: fremde Herkunft →
 *    403, falscher Inhaltstyp → 415, und zwar bevor die Session gelesen wird.
 */

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resetSessionReader, setSessionReader } from '../src/lib/actor';
import { isSameOriginRequest, sessionWriteRejection } from '../src/lib/http';
import type { SessionReader } from '../src/lib/session';

const APP_DIR = join(__dirname, '..', 'src', 'app');
const CONTROL_PLANE_HOST = 'control-plane.example.com';
const APPS_DOMAIN = 'apps.example.com';
const WRITE_METHODS = ['POST', 'PUT', 'PATCH', 'DELETE'] as const;

/**
 * Routen, die schreibende Methoden ohne den Schutz exportieren duerfen. Jede
 * mit Grund: Sie lesen keine Session aus dem Cookie, oder sie haben einen
 * eigenen Schutz.
 */
const EXEMPT: Readonly<Record<string, string>> = {
  // Better Auth prueft `Origin` gegen `baseURL` selbst (originCheck) und
  // braucht fuer den OAuth-Rueckweg seine eigenen Regeln.
  'api/auth/[...all]/route.ts': 'Better Auth origin check',
  // Wird von Traefik gefragt, nicht vom Browser; entscheidet nur, schreibt
  // nur die eigene Audit-Zeile.
  'api/authz/forward/route.ts': 'forward auth, called by Traefik',
  // Nimmt nur die Signatur einer App an, nie eine Session (lib/app-call.ts).
  'api/apps/[app]/tools/[tool]/route.ts': 'app signature, no session',
  // Agent-Token im Authorization-Header, kein Cookie (lib/git-http.ts).
  'api/git/credentials/route.ts': 'agent bearer token, no session',
  // Reicht nur `Authorization` an den Plattform-MCP weiter, nie den Cookie.
  'mcp/route.ts': 'bearer token, cookie not forwarded',
};

function routeFiles(dir: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) found.push(...routeFiles(path));
    else if (entry === 'route.ts') found.push(path);
  }
  return found;
}

/** Die schreibenden Methoden, die eine Route-Datei exportiert, gleich in welcher Form. */
function exportedWriteMethods(source: string): string[] {
  const methods = new Set<string>();
  for (const method of WRITE_METHODS) {
    const patterns = [
      new RegExp(`export\\s+(?:async\\s+)?function\\s+${method}\\b`),
      new RegExp(`export\\s+(?:const|let|var)\\s+${method}\\b`),
      new RegExp(`export\\s*\\{[^}]*\\b${method}\\b[^}]*\\}`),
    ];
    if (patterns.some((pattern) => pattern.test(source))) methods.add(method);
  }
  return [...methods];
}

function isGuarded(source: string, method: string): boolean {
  return new RegExp(`export\\s+const\\s+${method}\\s*=\\s*withSessionWriteGuard\\(`).test(source);
}

const files = routeFiles(APP_DIR).map((path) => ({
  path,
  name: relative(APP_DIR, path).split('\\').join('/'),
  source: readFileSync(path, 'utf8'),
}));

const guarded = files.flatMap((file) =>
  EXEMPT[file.name] === undefined
    ? exportedWriteMethods(file.source).map((method) => ({ ...file, method }))
    : [],
);

describe('jede schreibende Route mit Session traegt den CSRF-Schutz', () => {
  it('findet Route-Dateien und schreibende Handler', () => {
    expect(files.length).toBeGreaterThan(10);
    expect(guarded.length).toBeGreaterThan(10);
  });

  for (const file of files) {
    const methods = exportedWriteMethods(file.source);
    if (methods.length === 0) continue;
    it(`${file.name}: ${methods.join(', ')}`, () => {
      if (EXEMPT[file.name] !== undefined) return;
      for (const method of methods) {
        expect(isGuarded(file.source, method), `${file.name} ${method}`).toBe(true);
      }
    });
  }

  it('fuehrt keine Ausnahme, die es nicht mehr gibt', () => {
    const names = new Set(files.map((file) => file.name));
    for (const name of Object.keys(EXEMPT)) {
      expect(names.has(name), name).toBe(true);
    }
  });
});

describe('der Schutz, aufgerufen', () => {
  const previousEnv = new Map<string, string | undefined>();
  const ENV: Record<string, string> = {
    DATABASE_URL: 'postgres://unused@localhost:1/none',
    APP_DATABASE_HOST: 'localhost:1/none',
    APPS_DOMAIN,
    CONTROL_PLANE_HOST,
    CONTROL_PLANE_SERVICE_URL: 'http://openapps-control-plane:3000',
    OPENAPPS_AUTH_MASTER_SECRET: 'master-secret-nur-fuer-tests-0123456789',
  };
  let sessionReads = 0;

  beforeEach(() => {
    for (const [key, value] of Object.entries(ENV)) {
      previousEnv.set(key, process.env[key]);
      process.env[key] = value;
    }
    sessionReads = 0;
    const counting: SessionReader = {
      read() {
        sessionReads += 1;
        return Promise.resolve({ userId: 'u-chef', email: 'chef@example.com', groups: [] });
      },
    };
    setSessionReader(counting);
  });

  afterEach(() => {
    resetSessionReader();
    for (const [key, value] of previousEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  function call(method: string, headers: Record<string, string>, body?: string): Request {
    return new Request(`https://${CONTROL_PLANE_HOST}/api/x`, {
      method,
      headers,
      ...(body === undefined ? {} : { body }),
    });
  }

  const params = {
    params: Promise.resolve({ app: 'crm', agent: 'a', grantId: 'g', group: 'g', memory: 'm' }),
  };

  for (const route of guarded) {
    it(`${route.name} ${route.method}: fremde Herkunft 403, Formular 415, vor der Session`, async () => {
      const module = (await import(route.path)) as Record<
        string,
        (request: Request, context: unknown) => Promise<Response>
      >;
      const handler = module[route.method];
      expect(handler, route.method).toBeTypeOf('function');
      if (handler === undefined) return;

      const foreign = await handler(
        call(
          route.method,
          {
            cookie: 'better-auth.session_token=abc',
            origin: `https://${APPS_DOMAIN}`,
            'content-type': 'application/json',
          },
          route.method === 'DELETE' ? undefined : '{}',
        ),
        params,
      );
      expect(foreign.status).toBe(403);
      expect(await foreign.json()).toMatchObject({ error: 'permission_denied' });

      const sameSite = await handler(
        call(
          route.method,
          {
            cookie: 'better-auth.session_token=abc',
            'sec-fetch-site': 'same-site',
            'content-type': 'application/json',
          },
          route.method === 'DELETE' ? undefined : '{}',
        ),
        params,
      );
      expect(sameSite.status).toBe(403);

      const form = await handler(
        call(
          route.method,
          {
            cookie: 'better-auth.session_token=abc',
            origin: `https://${CONTROL_PLANE_HOST}`,
            'content-type': 'application/x-www-form-urlencoded',
          },
          'a=1',
        ),
        params,
      );
      expect(form.status).toBe(415);

      // Nichts davon hat die Session auch nur gelesen.
      expect(sessionReads).toBe(0);
    });
  }
});

describe('die Regel im Einzelnen', () => {
  const json = { 'content-type': 'application/json; charset=utf-8' };
  const withCookie = { cookie: 'better-auth.session_token=abc' };
  const req = (method: string, headers: Record<string, string>): Request =>
    new Request(`https://${CONTROL_PLANE_HOST}/api/grants`, { method, headers });

  it('laesst eigene Herkunft mit JSON durch', () => {
    expect(
      sessionWriteRejection(
        req('POST', { ...withCookie, ...json, origin: `https://${CONTROL_PLANE_HOST}` }),
        CONTROL_PLANE_HOST,
      ),
    ).toBeNull();
    expect(
      sessionWriteRejection(
        req('POST', { ...withCookie, ...json, 'sec-fetch-site': 'same-origin' }),
        CONTROL_PLANE_HOST,
      ),
    ).toBeNull();
  });

  it('weist Origin null, unlesbar und fremd ab', () => {
    for (const origin of ['null', 'not a url', `https://${APPS_DOMAIN}`, 'https://evil.test']) {
      expect(
        sessionWriteRejection(req('POST', { ...withCookie, ...json, origin }), CONTROL_PLANE_HOST)
          ?.status,
        origin,
      ).toBe(403);
    }
  });

  it('verlangt JSON fuer POST, PUT und PATCH, auch ohne Rumpf', () => {
    for (const method of ['POST', 'PUT', 'PATCH']) {
      expect(sessionWriteRejection(req(method, withCookie), CONTROL_PLANE_HOST)?.status).toBe(415);
      for (const type of ['text/plain', 'multipart/form-data; boundary=x', 'application/jsonx']) {
        expect(
          sessionWriteRejection(
            req(method, { ...withCookie, 'content-type': type }),
            CONTROL_PLANE_HOST,
          )?.status,
          `${method} ${type}`,
        ).toBe(415);
      }
    }
  });

  it('laesst DELETE ohne Typ durch, mit fremdem Typ nicht', () => {
    expect(sessionWriteRejection(req('DELETE', withCookie), CONTROL_PLANE_HOST)).toBeNull();
    expect(
      sessionWriteRejection(
        req('DELETE', { ...withCookie, 'content-type': 'text/plain' }),
        CONTROL_PLANE_HOST,
      )?.status,
    ).toBe(415);
  });

  it('greift ohne Cookie nicht: ein Bearer-Aufruf bleibt bei seiner eigenen Pruefung', () => {
    expect(
      sessionWriteRejection(
        req('POST', { authorization: 'Bearer x.y', 'content-type': 'text/plain' }),
        CONTROL_PLANE_HOST,
      ),
    ).toBeNull();
  });

  it('laesst lesende Methoden unberuehrt', () => {
    for (const method of ['GET', 'HEAD', 'OPTIONS']) {
      expect(
        sessionWriteRejection(
          req(method, { ...withCookie, origin: 'https://evil.test' }),
          CONTROL_PLANE_HOST,
        ),
      ).toBeNull();
    }
  });

  it('isSameOriginRequest: Sec-Fetch-Site cross-site und same-site sind fremd', () => {
    expect(
      isSameOriginRequest(req('POST', { 'sec-fetch-site': 'cross-site' }), CONTROL_PLANE_HOST),
    ).toBe(false);
    expect(
      isSameOriginRequest(req('POST', { 'sec-fetch-site': 'same-site' }), CONTROL_PLANE_HOST),
    ).toBe(false);
    expect(isSameOriginRequest(req('POST', { 'sec-fetch-site': 'none' }), CONTROL_PLANE_HOST)).toBe(
      true,
    );
    expect(isSameOriginRequest(req('POST', {}), CONTROL_PLANE_HOST)).toBe(true);
  });
});
