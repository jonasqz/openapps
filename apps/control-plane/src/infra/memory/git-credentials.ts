/**
 * Ausgestellte Git-Zugaenge im Prozess, fuer Tests (ADR 0026). Dieselbe
 * Semantik wie `src/infra/pg/git-credentials.ts`: aktiv heisst nicht
 * widerrufen und nicht abgelaufen; Widerruf loescht das versiegelte Token.
 */

import type {
  GitCredentialRepository,
  NewGitCredential,
  StoredGitCredential,
} from '../../domain/ports';

export interface MemoryGitCredentials extends GitCredentialRepository {
  /** Alle Zeilen, auch widerrufene, fuer Tests. */
  readonly all: () => readonly StoredGitCredential[];
}

export function createMemoryGitCredentials(): MemoryGitCredentials {
  const rows = new Map<string, StoredGitCredential>();
  let counter = 0;
  return {
    all: () => [...rows.values()],
    async insert(credential: NewGitCredential) {
      if ([...rows.values()].some((row) => row.tokenHash === credential.tokenHash)) {
        throw new Error('git credential already stored');
      }
      counter += 1;
      const row: StoredGitCredential = {
        ...credential,
        id: `gitcred-${String(counter)}`,
        revokedAt: null,
      };
      rows.set(row.id, row);
      return row;
    },
    async listActive(now, filter) {
      return [...rows.values()].filter(
        (row) =>
          row.revokedAt === null &&
          row.expiresAt.getTime() > now.getTime() &&
          (filter?.appId === undefined || row.appId === filter.appId) &&
          (filter?.holder === undefined ||
            (row.holder.kind === filter.holder.kind && row.holder.id === filter.holder.id)),
      );
    },
    async markRevoked(id, at) {
      const row = rows.get(id);
      if (row === undefined || row.revokedAt !== null) return;
      rows.set(id, { ...row, revokedAt: at, sealedToken: null });
    },
    async forgetExpired(now) {
      let count = 0;
      for (const row of rows.values()) {
        if (row.sealedToken !== null && row.expiresAt.getTime() <= now.getTime()) {
          rows.set(row.id, { ...row, sealedToken: null });
          count += 1;
        }
      }
      return count;
    },
  };
}
