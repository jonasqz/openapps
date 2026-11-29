/**
 * Postgres-Fehler, die eine Bedeutung in der Domaene haben.
 *
 * Bisher kam eine Unique-Verletzung (SQLSTATE 23505) als roher `pg`-Fehler
 * nach oben und wurde zu einem 500 — obwohl sie genau das ist, was die
 * Domaene `ConflictError` nennt: zwei gleichzeitige Anlagen mit demselben
 * Namen, ein zweiter Deploy derselben Version, eine Freigabe, die zwischen
 * Pruefung und Einfuegen schon jemand anders gesetzt hat.
 */

import { ConflictError } from '../../domain/errors';

const UNIQUE_VIOLATION = '23505';

/** Ist das ein `pg`-Fehler mit SQLSTATE 23505? */
export function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { code?: unknown }).code === UNIQUE_VIOLATION
  );
}

/**
 * Fuehrt `run` aus und macht aus einer Unique-Verletzung einen
 * `ConflictError` mit `message`. Alles andere geht unveraendert weiter. Die
 * Meldung ist Produktsprache (englisch) und nennt keine Constraint-Namen,
 * damit kein Schema-Detail nach aussen dringt.
 */
export async function conflictOnUnique<T>(message: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (isUniqueViolation(error)) throw new ConflictError(message);
    throw error;
  }
}
