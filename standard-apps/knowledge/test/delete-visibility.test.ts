import { ToolInputError, ToolNotFoundError } from '@openapps/sdk';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * `documents.delete` folgt derselben Sichtbarkeit wie `documents.get`
 * (ADR 0020). Ohne Datenbank: Die Abfrage ist gemockt, geprueft wird, dass
 * die Sichtbarkeit in die Abfrage geht und dass ein nicht sichtbares Dokument
 * weder geloescht noch mit seiner Quell-App genannt wird. Gegen eine echte
 * Datenbank prueft das `documents.db.test.ts`.
 */

const db = vi.hoisted(() => ({
  calls: [] as { sql: string; params: readonly unknown[] }[],
  answer: (_sql: string, _params: readonly unknown[]): Record<string, unknown>[] => [],
}));

vi.mock('@/lib/db', () => ({
  query: async (sql: string, params: readonly unknown[] = []) => {
    db.calls.push({ sql, params });
    return db.answer(sql, params);
  },
  withTransaction: async () => {
    throw new Error('not used');
  },
}));

const { deleteDocument } = await import('@/lib/documents');

const ID = '00000000-0000-4000-8000-000000000001';

/** Eine kleine Tabelle mit einem Dokument der Quell-App `wiki`. */
function documentOf(sourceApp: string | null) {
  db.answer = (sql, params) => {
    if (sql.trimStart().startsWith('select')) {
      const apps = (params[1] ?? []) as string[];
      const visible = sourceApp === null || apps.includes(sourceApp);
      return visible ? [{ source_app: sourceApp }] : [];
    }
    if (sql.trimStart().startsWith('update')) return [{ id: ID }];
    return [];
  };
}

beforeEach(() => {
  db.calls = [];
});

describe('documents.delete', () => {
  it('reicht die lesbaren Apps in die Abfrage', async () => {
    documentOf(null);
    await deleteDocument(ID, { readableApps: ['crm', 'tasks'] });
    expect(db.calls[0]?.params).toEqual([ID, ['crm', 'tasks']]);
    expect(db.calls[0]?.sql).toMatch(/source_app is null or d\.source_app = any\(\$2::text\[\]\)/);
  });

  it('antwortet fuer ein nicht sichtbares Dokument wie fuer ein unbekanntes, ohne die Quell-App', async () => {
    documentOf('wiki');
    for (const readableApps of [null, ['crm']]) {
      db.calls = [];
      const error = await deleteDocument(ID, { readableApps }).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(ToolNotFoundError);
      expect((error as Error).message).toBe(
        `Document ${ID} does not exist or has already been deleted`,
      );
      expect((error as Error).message).not.toContain('wiki');
      // Kein update: nichts geloescht.
      expect(db.calls.map((call) => call.sql.trimStart().split(/\s/)[0])).toEqual(['select']);
    }
  });

  it('nennt die Quell-App nur, wenn der Aufrufer sie lesen darf, und loescht nicht', async () => {
    documentOf('wiki');
    const error = await deleteDocument(ID, { readableApps: ['wiki'] }).catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(ToolInputError);
    expect((error as Error).message).toContain('"wiki"');
    expect(db.calls).toHaveLength(1);
  });

  it('loescht ein eigenes Dokument von Knowledge', async () => {
    documentOf(null);
    expect(await deleteDocument(ID, { readableApps: null })).toEqual({ id: ID, deleted: true });
    expect(db.calls.map((call) => call.sql.trimStart().split(/\s/)[0])).toEqual([
      'select',
      'update',
    ]);
  });
});
