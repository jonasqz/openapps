import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  GROUPS_HEADER,
  ISSUED_AT_HEADER,
  SIGNATURE_HEADER,
  signatureFor,
  USER_EMAIL_HEADER,
  USER_ID_HEADER,
} from '../src/index.js';

/**
 * `requireUser` ist die Pruefung jeder Seite (Befund: Seiten lieferten Daten
 * ohne gepruefte Signatur). Riskant ist jeder Weg, auf dem sie ohne gueltige
 * Signatur etwas anderes tut als werfen.
 */

let current = new Headers();
vi.mock('next/headers', () => ({ headers: async () => current }));

const { requireUser, UntrustedRequestError, SdkConfigurationError } = await import(
  '../src/next.js'
);

const SECRET = 'n'.repeat(48);
const APP_ID = 'tasks';
const APP_HOST = 'apps.example.test';
const NOW_SECONDS = 1_794_387_600;
const OPTIONS = { secret: SECRET, appId: APP_ID, appHost: APP_HOST, now: () => NOW_SECONDS * 1000 };

function signed(overrides: Partial<Record<string, string>> = {}): Headers {
  const values = {
    userId: 'usr_1',
    email: 'lena@example.com',
    groups: 'team',
    issuedAt: String(NOW_SECONDS),
  };
  return new Headers({
    host: APP_HOST,
    [USER_ID_HEADER]: values.userId,
    [USER_EMAIL_HEADER]: values.email,
    [GROUPS_HEADER]: values.groups,
    [ISSUED_AT_HEADER]: values.issuedAt,
    [SIGNATURE_HEADER]: signatureFor({ secret: SECRET, appId: APP_ID, host: APP_HOST, ...values }),
    ...overrides,
  });
}

describe('requireUser', () => {
  beforeEach(() => {
    current = new Headers();
  });

  it('wirft 401 ohne Identitaets-Header, statt anonym weiterzumachen', async () => {
    current = new Headers({ host: APP_HOST });
    const error = await requireUser(OPTIONS).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(UntrustedRequestError);
    expect((error as InstanceType<typeof UntrustedRequestError>).status).toBe(401);
  });

  it('wirft 401 bei selbst gesetzten Headern mit falscher Signatur', async () => {
    current = signed({ [SIGNATURE_HEADER]: 'a'.repeat(64) });
    await expect(requireUser(OPTIONS)).rejects.toBeInstanceOf(UntrustedRequestError);
  });

  it('wirft 401 bei einer abgelaufenen Signatur', async () => {
    current = signed();
    await expect(
      requireUser({ ...OPTIONS, now: () => (NOW_SECONDS + 120) * 1000 }),
    ).rejects.toBeInstanceOf(UntrustedRequestError);
  });

  it('wirft 500 ohne Secret, statt die Seite ungeprueft zu bedienen', async () => {
    current = signed();
    const previous = process.env.OPENAPPS_AUTH_SECRET;
    delete process.env.OPENAPPS_AUTH_SECRET;
    try {
      await expect(
        requireUser({ appId: APP_ID, appHost: APP_HOST, now: OPTIONS.now }),
      ).rejects.toBeInstanceOf(SdkConfigurationError);
    } finally {
      if (previous !== undefined) process.env.OPENAPPS_AUTH_SECRET = previous;
    }
  });

  it('liefert die gepruefte Person', async () => {
    current = signed();
    const user = await requireUser(OPTIONS);
    expect(user).toMatchObject({ id: 'usr_1', email: 'lena@example.com', groups: ['team'] });
  });
});
