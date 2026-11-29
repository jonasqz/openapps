/**
 * Der Git Credential Helper des Plugins (`plugins/openapps/bin/
 * git-credential-openapps`, ADR 0026, 5) gegen eine gestellte Plattform.
 *
 * Geprueft wird, was schiefgehen kann: Das Agent-Token geht nur als
 * Bearer-Header an `/api/git/credentials`, nie auf stdout oder stderr; der
 * Git-Zugang geht nur auf stdout an Git; bei einer Ablehnung kommt nichts
 * heraus, was Git fuer einen Zugang halten koennte.
 */

import { spawn } from 'node:child_process';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const HELPER = join(
  __dirname,
  '..',
  '..',
  '..',
  'plugins',
  'openapps',
  'bin',
  'git-credential-openapps',
);
const AGENT_TOKEN = 'oac_test.agent-secret-nur-im-test';

interface Seen {
  path: string;
  authorization: string | undefined;
  body: string;
}

let server: Server | undefined;
afterEach(async () => {
  await new Promise<void>((resolve) => {
    if (server === undefined) resolve();
    else server.close(() => resolve());
  });
  server = undefined;
});

async function platform(status: number, body: unknown): Promise<{ url: string; seen: Seen[] }> {
  const seen: Seen[] = [];
  server = createServer((request: IncomingMessage, response) => {
    let data = '';
    request.on('data', (chunk: Buffer) => {
      data += chunk.toString('utf8');
    });
    request.on('end', () => {
      seen.push({
        path: request.url ?? '',
        authorization: request.headers.authorization,
        body: data,
      });
      response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    });
  });
  await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return { url: `http://127.0.0.1:${String(port)}/mcp`, seen };
}

function runHelper(
  args: readonly string[],
  env: Record<string, string>,
  input = 'protocol=https\nhost=github.com\n\n',
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [HELPER, ...args], {
      env: { NODE_ENV: 'test', PATH: process.env.PATH ?? '', ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString('utf8')));
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')));
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(input);
  });
}

describe('git-credential-openapps', () => {
  it('holt den Zugang fuer die App und gibt ihn nur im Git-Protokoll aus', async () => {
    const { url, seen } = await platform(200, {
      username: 'x-access-token',
      password: 'ghs_git_token_nur_im_test',
      expiresAt: '2026-11-29T12:00:00.000Z',
      host: 'github.com',
    });

    const result = await runHelper(['crm', 'get'], {
      OPENAPPS_MCP_URL: url,
      OPENAPPS_TOKEN: AGENT_TOKEN,
    });

    expect(result.code).toBe(0);
    expect(seen).toEqual([
      {
        path: '/api/git/credentials',
        authorization: `Bearer ${AGENT_TOKEN}`,
        body: '{"app":"crm"}',
      },
    ]);
    const expiry = Math.floor(Date.parse('2026-11-29T12:00:00.000Z') / 1000);
    expect(result.stdout).toBe(
      `username=x-access-token\npassword=ghs_git_token_nur_im_test\npassword_expiry_utc=${String(expiry)}\n`,
    );
    expect(result.stdout).not.toContain(AGENT_TOKEN);
    expect(result.stderr).toBe('');
  });

  it('bei Ablehnung: nichts auf stdout, kein Token auf stderr', async () => {
    const { url } = await platform(403, {
      error: 'permission_denied',
      message: 'agent:builder may not write on app:crm',
    });

    const result = await runHelper(['crm', 'get'], {
      OPENAPPS_MCP_URL: url,
      OPENAPPS_TOKEN: AGENT_TOKEN,
    });

    expect(result.code).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('403');
    expect(result.stderr).toContain('may not write');
    expect(result.stderr).not.toContain(AGENT_TOKEN);
  });

  it('schickt das Agent-Token nie per http an einen fremden Host', async () => {
    const result = await runHelper(['crm', 'get'], {
      OPENAPPS_MCP_URL: 'http://platform.example.com/mcp',
      OPENAPPS_TOKEN: AGENT_TOKEN,
    });
    expect(result.code).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('must be https');
    expect(result.stderr).not.toContain(AGENT_TOKEN);
  });

  it('ohne Token oder ohne App: Fehler, keine Anfrage', async () => {
    const { url, seen } = await platform(200, {});
    const ohneToken = await runHelper(['crm', 'get'], { OPENAPPS_MCP_URL: url });
    expect(ohneToken.code).toBe(1);
    expect(ohneToken.stderr).toContain('OPENAPPS_TOKEN is not set');
    const ohneApp = await runHelper(['get'], {
      OPENAPPS_MCP_URL: url,
      OPENAPPS_TOKEN: AGENT_TOKEN,
    });
    expect(ohneApp.code).toBe(1);
    expect(seen).toEqual([]);
  });

  it('store und erase tun nichts', async () => {
    const { url, seen } = await platform(200, {});
    for (const op of ['store', 'erase']) {
      const result = await runHelper(
        ['crm', op],
        {
          OPENAPPS_MCP_URL: url,
          OPENAPPS_TOKEN: AGENT_TOKEN,
        },
        'protocol=https\nhost=github.com\nusername=x\npassword=y\n\n',
      );
      expect(result).toEqual({ code: 0, stdout: '', stderr: '' });
    }
    expect(seen).toEqual([]);
  });

  it('fragt Git fuer einen anderen Host (Submodul, untergeschobener Fetch): kein Token', async () => {
    const { url } = await platform(200, {
      username: 'x-access-token',
      password: 'ghs_git_token_nur_im_test',
      host: 'github.com',
    });
    for (const input of [
      'protocol=https\nhost=evil.example.com\n\n',
      'protocol=https\nhost=github.com.evil.example.com\n\n',
      'protocol=https\nhost=github.com:8443\n\n',
    ]) {
      const result = await runHelper(
        ['crm', 'get'],
        { OPENAPPS_MCP_URL: url, OPENAPPS_TOKEN: AGENT_TOKEN },
        input,
      );
      expect(result.code).toBe(0);
      expect(result.stdout).toBe('');
      expect(result.stderr).not.toContain('ghs_git_token_nur_im_test');
      expect(result.stderr).not.toContain(AGENT_TOKEN);
      expect(result.stderr).toContain('no credential given');
    }
  });

  it('gleicher Host in anderer Schreibweise bekommt den Zugang', async () => {
    const { url } = await platform(200, {
      username: 'x-access-token',
      password: 'ghs_git_token_nur_im_test',
      host: 'github.com',
    });
    const result = await runHelper(
      ['crm', 'get'],
      { OPENAPPS_MCP_URL: url, OPENAPPS_TOKEN: AGENT_TOKEN },
      'protocol=https\nhost=GitHub.com\n\n',
    );
    expect(result.stdout).toContain('password=ghs_git_token_nur_im_test');
  });

  it('nennt die Plattform keinen Host, gibt der Helper nichts heraus', async () => {
    const { url } = await platform(200, {
      username: 'x-access-token',
      password: 'ghs_git_token_nur_im_test',
      host: null,
    });
    const result = await runHelper(['crm', 'get'], {
      OPENAPPS_MCP_URL: url,
      OPENAPPS_TOKEN: AGENT_TOKEN,
    });
    expect(result.stdout).toBe('');
    expect(result.stderr).not.toContain('ghs_git_token_nur_im_test');
  });

  it('ohne Host oder ohne Protokoll in der Anfrage von Git: keine Anfrage an die Plattform', async () => {
    const { url, seen } = await platform(200, {});
    for (const input of [
      'protocol=https\n\n',
      'host=github.com\n\n',
      'protocol=http\nhost=github.com\n\n',
    ]) {
      const result = await runHelper(
        ['crm', 'get'],
        { OPENAPPS_MCP_URL: url, OPENAPPS_TOKEN: AGENT_TOKEN },
        input,
      );
      expect(result).toEqual({ code: 0, stdout: '', stderr: '' });
    }
    expect(seen).toEqual([]);
  });

  it('weist eine Antwort mit Zeilenumbruch im Wert ab', async () => {
    const { url } = await platform(200, { username: 'x', password: 'a\nusername=evil' });
    const result = await runHelper(['crm', 'get'], {
      OPENAPPS_MCP_URL: url,
      OPENAPPS_TOKEN: AGENT_TOKEN,
    });
    expect(result.code).toBe(1);
    expect(result.stdout).toBe('');
  });
});
