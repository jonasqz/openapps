import { readdirSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { signatureFor } from '@openapps/sdk';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Jede Seite prueft die Signatur des Gateways, bevor sie Daten liest. Ein
 * Container im selben Netz erreicht die App auch ohne Gateway; ohne Pruefung
 * bekaeme er die Zeilen. Der Test ruft **jede** `page.tsx` ohne Signatur auf
 * und verlangt: 401, und keine einzige Abfrage an die Datenbank. Eine neue
 * Seite ohne `requireUser()` macht ihn rot.
 */

const state = vi.hoisted(() => ({
  headers: new Headers(),
  queries: [] as string[],
}));

vi.mock('next/headers', () => ({ headers: async () => state.headers }));

vi.mock('@openapps/sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@openapps/sdk')>();
  // Haette eine Seite trotzdem gefragt, bekaeme sie eine Zeile: Der Test
  // zaehlt die Abfragen, nicht nur das Ergebnis.
  const run = async (sql: string) => {
    state.queries.push(sql);
    return { rows: [] };
  };
  const pool = { query: run, connect: async () => ({ query: run, release: () => undefined }) };
  return { ...actual, createAppPool: () => pool };
});

const SECRET = 't'.repeat(48);
const APP_ID = 'knowledge';
const APP_HOST = 'apps.example.test';
process.env.OPENAPPS_AUTH_SECRET = SECRET;
process.env.OPENAPPS_APP_ID = APP_ID;
process.env.OPENAPPS_APP_HOST = APP_HOST;

const appDir = dirname(fileURLToPath(import.meta.url));
const pageFiles = readdirSync(appDir, { recursive: true, encoding: 'utf8' })
  .filter((file) => file.endsWith('page.tsx'))
  .map((file) => join(appDir, file));

type Page = (props: Record<string, unknown>) => unknown;

async function loadPage(file: string): Promise<Page> {
  const module = (await import(file)) as { default: Page };
  return module.default;
}

const props = () => ({
  params: Promise.resolve({ id: '00000000-0000-4000-8000-000000000001', slug: ['a'] }),
  searchParams: Promise.resolve({}),
});

const nowSeconds = () => String(Math.floor(Date.now() / 1000));

function signedHeaders(): Headers {
  const values = { userId: 'usr_1', email: 'lena@example.com', groups: '', issuedAt: nowSeconds() };
  return new Headers({
    host: APP_HOST,
    'x-auth-user-id': values.userId,
    'x-auth-user-email': values.email,
    'x-auth-groups': values.groups,
    'x-auth-issued-at': values.issuedAt,
    'x-auth-signature': signatureFor({ secret: SECRET, appId: APP_ID, host: APP_HOST, ...values }),
  });
}

const unsignedVariants = (): Headers[] => [
  new Headers({ host: APP_HOST }),
  // Selbst gesetzte Identitaet ohne passende Signatur.
  new Headers({
    host: APP_HOST,
    'x-auth-user-id': 'usr_admin',
    'x-auth-user-email': 'admin@example.com',
    'x-auth-groups': 'admins',
    'x-auth-issued-at': nowSeconds(),
    'x-auth-signature': 'f'.repeat(64),
  }),
];

describe('Seiten ohne gueltige Signatur', () => {
  beforeEach(() => {
    state.queries = [];
  });

  it('findet die Seiten', () => {
    expect(pageFiles.length).toBeGreaterThan(0);
  });

  it.each(pageFiles.map((file) => [relative(appDir, file), file]))(
    '%s antwortet 401 und fragt die Datenbank nicht ab',
    async (_name, file) => {
      const page = await loadPage(file);
      for (const headers of unsignedVariants()) {
        state.headers = headers;
        const error = await Promise.resolve()
          .then(() => page(props()))
          .catch((caught: unknown) => caught);
        expect(error).toMatchObject({ status: 401 });
        expect(state.queries).toEqual([]);
      }
    },
  );
});

describe('Seiten mit gueltiger Signatur', () => {
  it.each(pageFiles.map((file) => [relative(appDir, file), file]))(
    '%s laesst die gepruefte Person durch',
    async (_name, file) => {
      state.headers = signedHeaders();
      const page = await loadPage(file);
      const outcome = await Promise.resolve()
        .then(() => page(props()))
        .catch((caught: unknown) => caught);
      // Mit leerer Datenbank darf eine Seite `notFound()` werfen, aber nie 401.
      expect(outcome).not.toMatchObject({ status: 401 });
    },
  );
});
