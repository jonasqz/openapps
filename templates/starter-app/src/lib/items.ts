import { z } from 'zod';
import { query } from './db';

export const ItemInput = z.object({
  title: z.string().trim().min(1).max(200),
});
export type ItemInput = z.infer<typeof ItemInput>;

export interface Item {
  id: string;
  title: string;
  createdAt: string;
}

interface ItemRow extends Record<string, unknown> {
  id: string;
  title: string;
  created_at: Date;
}

const toItem = (row: ItemRow): Item => ({
  id: row.id,
  title: row.title,
  createdAt: row.created_at.toISOString(),
});

/** Hoechstlaenge des Freitext-Filters. Dieselbe Grenze steht im Tool und in `openapi.yaml`. */
export const ITEMS_QUERY_MAX = 200;

/**
 * Maskiert `%`, `_` und `\` fuer ein `like`/`ilike` mit `escape '\'`. Ohne das
 * waere `%` im Suchtext ein Platzhalter: `q = '%'` faende alles, und ein
 * Muster wie `%_%_%_%…` kostet die Datenbank unnoetig Zeit.
 */
export function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (char) => `\\${char}`);
}

/**
 * Liest Eintraege aus dem eigenen Schema. `q` filtert als Freitext im Titel,
 * woertlich (kein Muster), hoechstens `ITEMS_QUERY_MAX` Zeichen.
 */
export async function listItems(q?: string): Promise<Item[]> {
  const term = q?.trim() ?? '';
  if (term.length > ITEMS_QUERY_MAX) {
    throw new RangeError(`q is longer than ${ITEMS_QUERY_MAX} characters`);
  }
  const rows =
    term === ''
      ? await query<ItemRow>(
          'select id, title, created_at from items order by created_at desc limit 200',
        )
      : await query<ItemRow>(
          "select id, title, created_at from items where title ilike $1 escape '\\' order by created_at desc limit 200",
          [`%${escapeLike(term)}%`],
        );
  return rows.map(toItem);
}

export async function createItem(input: ItemInput): Promise<Item> {
  const rows = await query<ItemRow>(
    'insert into items (title) values ($1) returning id, title, created_at',
    [input.title],
  );
  const row = rows[0];
  if (row === undefined) throw new Error('insert returned no row');
  return toItem(row);
}
