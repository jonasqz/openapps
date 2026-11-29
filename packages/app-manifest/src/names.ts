/**
 * Die eine Regel fuer App- und Tool-Namen, geteilt von Manifest, SDK und
 * Control Plane. Ohne zod und ohne andere Abhaengigkeit, damit das SDK sie
 * ueber `@openapps/app-manifest/names` laden kann, ohne das Manifest-Schema
 * mitzuziehen.
 *
 * Vorher gab es drei Regeln (Manifest: 1 bis 64 Zeichen, Ziffer am Anfang
 * erlaubt; SDK: Buchstabe am Anfang, 1 bis 64; Control Plane: 3 bis 40). Ein
 * Name, den eine Stelle annimmt und eine andere ablehnt, ist entweder eine App,
 * die sich nicht ansprechen laesst, oder eine Pruefung, die an der falschen
 * Stelle nachgibt. Massgeblich ist die Regel der Control Plane
 * (`apps/control-plane/src/domain/naming.ts`), weil sie die Namen vergibt.
 */

/**
 * App-Name: Kleinbuchstaben, Ziffern, Bindestrich; Buchstabe am Anfang, kein
 * Bindestrich am Ende, 3 bis 40 Zeichen. Gleich `APP_NAME` der Control Plane.
 */
export const APP_NAME_PATTERN = /^[a-z][a-z0-9-]{1,38}[a-z0-9]$/;

/** Kuerzeste und laengste Laenge eines App-Namens. */
export const APP_NAME_LIMITS = Object.freeze({ min: 3, max: 40 });

/**
 * Tool-Name: Segmente aus `[a-z0-9]`, getrennt durch genau einen `.`, `_` oder
 * `-`, etwa `contacts.list` oder `search-sync`. Hoechstens 128 Zeichen.
 */
export const TOOL_NAME_PATTERN = /^[a-z0-9]+(?:[._-][a-z0-9]+)*$/;

export const TOOL_NAME_MAX_LENGTH = 128;

/** Ist das ein App-Name nach der Regel der Control Plane? Gesperrte Namen zaehlen mit. */
export function isAppName(value: unknown): value is string {
  return typeof value === 'string' && APP_NAME_PATTERN.test(value);
}

/** Ist das ein Tool-Name? */
export function isToolName(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= TOOL_NAME_MAX_LENGTH &&
    TOOL_NAME_PATTERN.test(value)
  );
}
