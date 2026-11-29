/**
 * Ausgestellte Git-Zugaenge in Postgres (Migration 0026, ADR 0026).
 */

import type {
  GitCredentialRepository,
  NewGitCredential,
  StoredGitCredential,
} from '../../domain/ports';
import type { SubjectRef } from '../../domain/types';
import type { Queryable } from './pool';

interface Row extends Record<string, unknown> {
  id: string;
  app_id: string;
  holder_kind: SubjectRef['kind'];
  holder_id: string;
  token_hash: string;
  sealed_token: string | null;
  issued_at: Date;
  expires_at: Date;
  revoked_at: Date | null;
}

const COLUMNS = `id, app_id, holder_kind, holder_id, token_hash, sealed_token, issued_at,
                 expires_at, revoked_at`;

function toCredential(row: Row): StoredGitCredential {
  return {
    id: row.id,
    appId: row.app_id,
    holder: { kind: row.holder_kind, id: row.holder_id },
    tokenHash: row.token_hash,
    sealedToken: row.sealed_token,
    issuedAt: row.issued_at,
    expiresAt: row.expires_at,
    revokedAt: row.revoked_at,
  };
}

export function createGitCredentialRepository(db: Queryable): GitCredentialRepository {
  return {
    async insert(credential: NewGitCredential) {
      const { rows } = await db.query<Row>(
        `INSERT INTO git_credentials (app_id, holder_kind, holder_id, token_hash, sealed_token,
                                      issued_at, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         RETURNING ${COLUMNS}`,
        [
          credential.appId,
          credential.holder.kind,
          credential.holder.id,
          credential.tokenHash,
          credential.sealedToken,
          credential.issuedAt,
          credential.expiresAt,
        ],
      );
      const row = rows[0];
      if (row === undefined) throw new Error('git credential was not stored');
      return toCredential(row);
    },

    async listActive(now, filter) {
      const conditions = ['revoked_at IS NULL', 'expires_at > $1'];
      const params: unknown[] = [now];
      if (filter?.appId !== undefined) {
        params.push(filter.appId);
        conditions.push(`app_id = $${String(params.length)}`);
      }
      if (filter?.holder !== undefined) {
        params.push(filter.holder.kind, filter.holder.id);
        conditions.push(
          `holder_kind = $${String(params.length - 1)} AND holder_id = $${String(params.length)}`,
        );
      }
      const { rows } = await db.query<Row>(
        `SELECT ${COLUMNS} FROM git_credentials WHERE ${conditions.join(' AND ')}
          ORDER BY issued_at`,
        params,
      );
      return rows.map(toCredential);
    },

    async markRevoked(id, at) {
      await db.query(
        `UPDATE git_credentials SET revoked_at = $2, sealed_token = NULL
          WHERE id = $1 AND revoked_at IS NULL`,
        [id, at],
      );
    },

    async forgetExpired(now) {
      const result = await db.query(
        `UPDATE git_credentials SET sealed_token = NULL
          WHERE sealed_token IS NOT NULL AND expires_at <= $1`,
        [now],
      );
      return result.rowCount ?? 0;
    },
  };
}
