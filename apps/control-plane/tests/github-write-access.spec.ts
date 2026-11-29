/**
 * Der GitHub-Adapter fuer ADR 0026: Schreibzugang ueber die GitHub App, Tag
 * beim Live-Gang, und die Env ohne Pflicht.
 *
 * Riskant ist hier: **welches** Repo der Zugang oeffnet und mit **welchen**
 * Rechten, und dass kein Wert aus der Env in einer Meldung landet. Kein Netz:
 * `fetch` ist ein Double, das jeden Aufruf mitschreibt.
 */

import { generateKeyPairSync, verify } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createConfiguredRepositoryBackend,
  createGitHubRepositoryBackend,
  readGitHubEnv,
  type GitHubConfig,
} from '../src/adapters/github';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const PEM = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

const ENV = {
  GITHUB_TOKEN: 'platform-token-nur-im-test',
  GITHUB_OWNER: 'acme',
  GITHUB_TEMPLATE_REPO: 'acme/starter',
  GITHUB_API_BASE_URL: 'https://git.test',
  GITHUB_APP_ID: '12345',
  GITHUB_APP_INSTALLATION_ID: '67890',
  // So, wie es in Coolify oder einer .env steht: Umbrueche als \n.
  GITHUB_APP_PRIVATE_KEY: PEM.replace(/\n/g, '\\n'),
};

interface Call {
  url: string;
  method: string;
  authorization: string | null;
  body: unknown;
}

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

function fetchAnswering(answer: (call: Call) => Response): Call[] {
  const calls: Call[] = [];
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    const call: Call = {
      url: String(input),
      method: init?.method ?? 'GET',
      authorization: headers.get('authorization'),
      body: typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined,
    };
    calls.push(call);
    return answer(call);
  }) as typeof globalThis.fetch;
  return calls;
}

function configured(): GitHubConfig {
  const reading = readGitHubEnv(ENV);
  if (reading.config === null) throw new Error('test env incomplete');
  return reading.config;
}

describe('Env ohne Pflicht', () => {
  it('liefert ohne Ablage-Variablen keine Konfiguration und nennt nur Namen', () => {
    const reading = readGitHubEnv({ GITHUB_TOKEN: 'geheim-123', GITHUB_APP_ID: '1' });
    expect(reading.config).toBeNull();
    expect(reading.missingStorage).toEqual(['GITHUB_OWNER', 'GITHUB_TEMPLATE_REPO']);
    expect(reading.missingApp).toEqual(['GITHUB_APP_INSTALLATION_ID', 'GITHUB_APP_PRIVATE_KEY']);

    const setup = createConfiguredRepositoryBackend({ GITHUB_TOKEN: 'geheim-123' }).setup();
    expect(setup.connected).toBe(false);
    expect(JSON.stringify(setup)).not.toContain('geheim-123');
  });

  it('meldet einen kaputten Schluessel ohne seinen Inhalt', () => {
    const env = { ...ENV, GITHUB_APP_PRIVATE_KEY: 'kein-pem-schluessel-xyz' };
    const setup = createConfiguredRepositoryBackend(env).setup();
    expect(setup.connected).toBe(true);
    expect(setup.writeAccess).toBe('missing');
    expect(setup.writeAccessDetail).toContain('GITHUB_APP_PRIVATE_KEY');
    expect(JSON.stringify(setup)).not.toContain('kein-pem-schluessel-xyz');
    expect(JSON.stringify(setup)).not.toContain(ENV.GITHUB_TOKEN);
  });

  it('vollstaendig: Ablage und Schreibzugang eingerichtet', () => {
    const setup = createConfiguredRepositoryBackend(ENV).setup();
    expect(setup).toMatchObject({ connected: true, writeAccess: 'done' });
    expect(JSON.stringify(setup)).not.toContain(ENV.GITHUB_TOKEN);
    expect(JSON.stringify(setup)).not.toContain('67890');
  });
});

describe('issueWriteAccess', () => {
  it('fragt ein Installations-Token nur fuer dieses Repo und nur contents: write', async () => {
    const calls = fetchAnswering(
      () =>
        new Response(
          JSON.stringify({ token: 'ghs_nur_im_test', expires_at: '2026-11-29T12:00:00Z' }),
          { status: 201 },
        ),
    );

    const issued = await createGitHubRepositoryBackend(configured()).issueWriteAccess(
      'https://github.com/acme/crm.git',
    );

    expect(issued).toEqual({
      username: 'x-access-token',
      token: 'ghs_nur_im_test',
      expiresAt: new Date('2026-11-29T12:00:00Z'),
    });
    expect(calls).toHaveLength(1);
    const [call] = calls;
    expect(call?.url).toBe('https://git.test/app/installations/67890/access_tokens');
    expect(call?.method).toBe('POST');
    expect(call?.body).toEqual({ repositories: ['crm'], permissions: { contents: 'write' } });

    // Ausweis ist ein RS256-JWT der App, nicht das Token der Plattform.
    const jwt = (call?.authorization ?? '').replace(/^Bearer /, '');
    expect(jwt).not.toContain(ENV.GITHUB_TOKEN);
    const [header, payload, signature] = jwt.split('.');
    expect(JSON.parse(Buffer.from(header ?? '', 'base64url').toString())).toEqual({
      alg: 'RS256',
      typ: 'JWT',
    });
    const claims = JSON.parse(Buffer.from(payload ?? '', 'base64url').toString()) as {
      iss: string;
      iat: number;
      exp: number;
    };
    expect(claims.iss).toBe('12345');
    expect(claims.exp - claims.iat).toBeLessThanOrEqual(600);
    expect(
      verify(
        'sha256',
        Buffer.from(`${header ?? ''}.${payload ?? ''}`),
        publicKey,
        Buffer.from(signature ?? '', 'base64url'),
      ),
    ).toBe(true);
  });

  it('stellt fuer ein Repo einer fremden Organisation nichts aus', async () => {
    const calls = fetchAnswering(() => new Response('{}', { status: 201 }));
    await expect(
      createGitHubRepositoryBackend(configured()).issueWriteAccess(
        'https://github.com/evil/crm.git',
      ),
    ).rejects.toThrow(/not a repo of the configured organisation/);
    expect(calls).toEqual([]);
  });

  it('ohne GitHub App: not_connected, kein Aufruf', async () => {
    const calls = fetchAnswering(() => new Response('{}', { status: 201 }));
    const { app: _app, ...withoutApp } = configured();
    await expect(
      createGitHubRepositoryBackend(withoutApp).issueWriteAccess('https://github.com/acme/crm.git'),
    ).rejects.toMatchObject({ code: 'not_connected' });
    expect(calls).toEqual([]);
  });

  it('widerruft mit dem Token selbst; ein abgelaufenes ist erledigt', async () => {
    const calls = fetchAnswering(() => new Response(null, { status: 204 }));
    const backend = createGitHubRepositoryBackend(configured());
    await backend.revokeWriteAccess('ghs_nur_im_test');
    expect(calls[0]).toMatchObject({
      url: 'https://git.test/installation/token',
      method: 'DELETE',
      authorization: 'Bearer ghs_nur_im_test',
    });

    fetchAnswering(() => new Response(null, { status: 401 }));
    await expect(backend.revokeWriteAccess('ghs_abgelaufen')).resolves.toBeUndefined();
    fetchAnswering(() => new Response(null, { status: 500 }));
    await expect(backend.revokeWriteAccess('ghs_x')).rejects.toThrow(/did not revoke/);
  });
});

describe('tagRelease', () => {
  const FULL = 'a'.repeat(40);

  it('loest einen kurzen SHA auf und legt den Tag mit dem Token der Plattform an', async () => {
    const calls = fetchAnswering((call) =>
      call.method === 'GET'
        ? new Response(JSON.stringify({ sha: FULL }), { status: 200 })
        : new Response('{}', { status: 201 }),
    );

    const result = await createGitHubRepositoryBackend(configured()).tagRelease({
      gitUrl: 'https://github.com/acme/crm.git',
      gitSha: 'aaaaaaa',
      tag: 'v1.2.0',
    });

    expect(result).toEqual({ state: 'tagged' });
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      'GET https://git.test/repos/acme/crm/commits/aaaaaaa',
      'POST https://git.test/repos/acme/crm/git/refs',
    ]);
    expect(calls[1]?.body).toEqual({ ref: 'refs/tags/v1.2.0', sha: FULL });
    expect(calls[1]?.authorization).toBe(`Bearer ${ENV.GITHUB_TOKEN}`);
  });

  function existingTag(target: { sha: string; type: 'commit' | 'tag' }, annotatedTo?: string) {
    return fetchAnswering((call) => {
      if (call.method === 'POST') {
        return new Response('{"message":"Reference already exists"}', { status: 422 });
      }
      if (call.url.endsWith('/git/ref/tags/v1.2.0')) {
        return new Response(JSON.stringify({ object: target }), { status: 200 });
      }
      return new Response(JSON.stringify({ object: { sha: annotatedTo, type: 'commit' } }), {
        status: 200,
      });
    });
  }

  it('bewegt einen bestehenden Tag nie: anderer Commit ist ein Fehler', async () => {
    const calls = existingTag({ sha: 'b'.repeat(40), type: 'commit' });
    await expect(
      createGitHubRepositoryBackend(configured()).tagRelease({
        gitUrl: 'https://github.com/acme/crm.git',
        gitSha: FULL,
        tag: 'v1.2.0',
      }),
    ).rejects.toThrow(/tag v1.2.0 already exists on another commit/);
    expect(calls.map((c) => c.method)).toEqual(['POST', 'GET']);
    expect(calls.some((c) => c.method === 'PATCH' || c.method === 'DELETE')).toBe(false);
  });

  it('nimmt einen bestehenden Tag auf demselben Commit als Erfolg', async () => {
    const calls = existingTag({ sha: FULL, type: 'commit' });
    await expect(
      createGitHubRepositoryBackend(configured()).tagRelease({
        gitUrl: 'https://github.com/acme/crm.git',
        gitSha: FULL,
        tag: 'v1.2.0',
      }),
    ).resolves.toEqual({ state: 'tagged' });
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      'POST https://git.test/repos/acme/crm/git/refs',
      'GET https://git.test/repos/acme/crm/git/ref/tags/v1.2.0',
    ]);
  });

  it('loest einen annotierten Tag auf seinen Commit auf', async () => {
    const calls = existingTag({ sha: 'c'.repeat(40), type: 'tag' }, FULL);
    await expect(
      createGitHubRepositoryBackend(configured()).tagRelease({
        gitUrl: 'https://github.com/acme/crm.git',
        gitSha: FULL,
        tag: 'v1.2.0',
      }),
    ).resolves.toEqual({ state: 'tagged' });
    expect(calls[2]?.url).toBe(`https://git.test/repos/acme/crm/git/tags/${'c'.repeat(40)}`);
  });

  it('wirft, wenn GitHub den Tag ablehnt', async () => {
    fetchAnswering(() => new Response('forbidden', { status: 403 }));
    await expect(
      createGitHubRepositoryBackend(configured()).tagRelease({
        gitUrl: 'https://github.com/acme/crm.git',
        gitSha: FULL,
        tag: 'v1.2.0',
      }),
    ).rejects.toThrow(/did not set tag v1.2.0 \(403\)/);
  });

  it('nimmt keinen Hash, der keiner ist', async () => {
    const calls = fetchAnswering(() => new Response('{}', { status: 201 }));
    await expect(
      createGitHubRepositoryBackend(configured()).tagRelease({
        gitUrl: 'https://github.com/acme/crm.git',
        gitSha: '../../x',
        tag: 'v1',
      }),
    ).rejects.toThrow(/not a commit hash/);
    expect(calls).toEqual([]);
  });
});
