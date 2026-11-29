/**
 * Uebersetzung zwischen HTTP und Domaene. Die Route-Handler sollen nichts
 * anderes tun als: Aufrufer bestimmen, Domaenenfunktion rufen, Fehler abbilden.
 */

import {
  ConflictError,
  DomainError,
  NotFoundError,
  PermissionDeniedError,
  ReviewBlockedError,
  ValidationError,
} from '../domain/errors';
import type { ResourceKind, SubjectKind, Verb } from '../domain/types';
import { readEnv } from './env';

export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

export function errorResponse(error: unknown): Response {
  if (error instanceof PermissionDeniedError) {
    return jsonResponse({ error: error.code, message: error.message }, 403);
  }
  if (error instanceof NotFoundError) {
    return jsonResponse({ error: error.code, message: error.message }, 404);
  }
  if (error instanceof ConflictError) {
    return jsonResponse({ error: error.code, message: error.message }, 409);
  }
  if (error instanceof ValidationError) {
    return jsonResponse({ error: error.code, message: error.message }, 422);
  }
  if (error instanceof ReviewBlockedError) {
    return jsonResponse(
      { error: error.code, message: error.message, deploymentId: error.deploymentId },
      422,
    );
  }
  // ADR 0024: ohne Modell 503, Tagesgrenze 429, Anbieter weg 502.
  if (error instanceof DomainError && error.code === 'not_configured') {
    return jsonResponse({ error: error.code, message: error.message }, 503);
  }
  // ADR 0026: ohne Code-Ablage 503, wie ohne Modell.
  if (error instanceof DomainError && error.code === 'not_connected') {
    return jsonResponse({ error: error.code, message: error.message }, 503);
  }
  if (error instanceof DomainError && error.code === 'budget_exceeded') {
    return jsonResponse({ error: error.code, message: error.message }, 429);
  }
  if (error instanceof DomainError && error.code === 'model_error') {
    return jsonResponse({ error: error.code, message: error.message }, 502);
  }
  if (error instanceof DomainError) {
    return jsonResponse({ error: error.code, message: error.message }, 400);
  }
  // Nach aussen nichts ueber das Innere verraten.
  return jsonResponse({ error: 'internal_error', message: 'unexpected error' }, 500);
}

export async function readJson<T>(request: Request): Promise<T> {
  try {
    return (await request.json()) as T;
  } catch {
    throw new ValidationError('body is not valid JSON');
  }
}

/* -------------------------------------------------------------------------- */
/* Schutz schreibender Session-Routen (CSRF)                                   */
/* -------------------------------------------------------------------------- */

/**
 * Die Session steckt in einem Cookie, und der Browser legt ihn jeder Anfrage
 * bei, auch einer, die eine fremde Seite ausloest. Besonders nah ist die
 * Gefahr hier: Apps liegen auf einem Nachbar-Host derselben Site, ein
 * `SameSite=Lax`-Cookie schuetzt dagegen nicht. Deshalb prueft jede
 * schreibende Route mit Session zwei Dinge, bevor sie die Session liest:
 *
 * 1. **Herkunft.** `Origin` muss der Host der Control Plane sein; `null` oder
 *    unlesbar ist abgewiesen. `Sec-Fetch-Site` darf, wenn vorhanden, nur
 *    `same-origin` oder `none` sein. Ohne beide Header (kein Browser) zaehlt
 *    nur die Session.
 * 2. **Inhaltstyp.** `POST`, `PUT` und `PATCH` nur mit `application/json`.
 *    Ein HTML-Formular kann diesen Typ nicht senden, und ein fremdes `fetch`
 *    mit ihm loest einen Preflight aus, den keine dieser Routen beantwortet.
 *    `DELETE` loest den Preflight schon als Methode aus; ohne Rumpf braucht es
 *    keinen Typ, mit Typ muss es JSON sein.
 *
 * Ohne `Cookie`-Header greift der Schutz nicht: Ohne Cookie gibt es keine
 * Session, die man fremd ausloesen koennte, und ein Agent mit Bearer-Token
 * soll nicht an einer Browser-Regel scheitern. Die Session-Pruefung danach
 * bleibt unveraendert.
 *
 * `tests/write-guard.spec.ts` liest jede Route-Datei und schlaegt fehl, wenn
 * ein schreibender Handler ohne `withSessionWriteGuard` exportiert wird.
 */

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const BODY_METHODS = new Set(['POST', 'PUT', 'PATCH']);

/** Kommt die Anfrage nachweisbar vom Host der Control Plane (oder von keinem Browser)? */
export function isSameOriginRequest(request: Request, controlPlaneHost: string): boolean {
  const site = request.headers.get('sec-fetch-site');
  if (site !== null && site !== 'same-origin' && site !== 'none') return false;
  const origin = request.headers.get('origin');
  if (origin === null) return true;
  try {
    return new URL(origin).hostname.toLowerCase() === controlPlaneHost.trim().toLowerCase();
  } catch {
    // `Origin: null` und alles Unlesbare: im Zweifel fremd.
    return false;
  }
}

function isJsonContentType(value: string | null): boolean {
  if (value === null) return false;
  const mediaType = value.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  return mediaType === 'application/json';
}

/**
 * `null` heisst: Die Anfrage darf weiter zur Session-Pruefung. Sonst die
 * Antwort, mit der abgewiesen wird.
 */
export function sessionWriteRejection(request: Request, controlPlaneHost: string): Response | null {
  const method = request.method.toUpperCase();
  if (SAFE_METHODS.has(method)) return null;
  if (request.headers.get('cookie') === null) return null;

  if (!isSameOriginRequest(request, controlPlaneHost)) {
    return noStore(
      jsonResponse(
        { error: 'permission_denied', message: 'write request from another origin' },
        403,
      ),
    );
  }
  const contentType = request.headers.get('content-type');
  const needsJson = BODY_METHODS.has(method) || contentType !== null;
  if (needsJson && !isJsonContentType(contentType)) {
    return noStore(
      jsonResponse(
        { error: 'unsupported_media_type', message: 'send the request as application/json' },
        415,
      ),
    );
  }
  return null;
}

/**
 * Huellt einen schreibenden Route-Handler mit Session in die Pruefung oben.
 * Der Host der Control Plane kommt erst im Aufruf aus der Env: `next build`
 * wertet Route-Module ohne Env aus. Fehlt die Env, ist die Antwort ein
 * Fehler, kein Durchlass.
 */
export function withSessionWriteGuard<Rest extends unknown[]>(
  handler: (request: Request, ...rest: Rest) => Promise<Response>,
): (request: Request, ...rest: Rest) => Promise<Response> {
  return async (request: Request, ...rest: Rest): Promise<Response> => {
    let rejection: Response | null;
    try {
      rejection = sessionWriteRejection(request, readEnv().controlPlaneHost);
    } catch (error) {
      console.error('[http] write guard cannot decide', error);
      return noStore(errorResponse(error));
    }
    return rejection ?? handler(request, ...rest);
  };
}

function noStore(response: Response): Response {
  response.headers.set('cache-control', 'no-store');
  return response;
}

/* -------------------------------------------------------------------------- */
/* Eingaben an der Grenze pruefen                                              */
/* -------------------------------------------------------------------------- */

/**
 * Wie `readJson`, verlangt aber ein Objekt. `null`, eine Zahl oder eine Liste
 * als Rumpf sind eine falsche Eingabe (422), kein Absturz beim ersten Feld.
 */
export async function readJsonObject(request: Request): Promise<Readonly<Record<string, unknown>>> {
  const body = await readJson<unknown>(request);
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new ValidationError('body must be a JSON object');
  }
  return body as Readonly<Record<string, unknown>>;
}

/** Ein Pflichtfeld als nicht leere Zeichenkette, sonst 422 mit Feldname. */
export function requiredString(body: Readonly<Record<string, unknown>>, field: string): string {
  const value = body[field];
  if (typeof value !== 'string' || value.trim() === '') {
    throw new ValidationError(`${field} is required and must be a non-empty string`);
  }
  return value;
}

/** Ein optionales Feld: fehlt es, `undefined`; sonst muss es eine Zeichenkette sein. */
export function optionalString(
  body: Readonly<Record<string, unknown>>,
  field: string,
): string | undefined {
  const value = body[field];
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new ValidationError(`${field} must be a string`);
  return value;
}

/*
 * Die Listen stehen hier als Werte, weil die Domaene ihre Arten nur als Typen
 * kennt. `satisfies` plus die Gegenprobe unten halten sie mit `types.ts` gleich:
 * Kommt dort eine Art dazu, bricht der Typcheck hier.
 */
export const SUBJECT_KINDS = [
  'user',
  'group',
  'app',
  'agent',
] as const satisfies readonly SubjectKind[];
export const RESOURCE_KINDS = [
  'app',
  'table',
  'view',
  'tool',
  'group',
  'agent',
] as const satisfies readonly ResourceKind[];
export const VERBS = ['read', 'write', 'execute'] as const satisfies readonly Verb[];

type Missing<All, Listed> = Exclude<All, Listed> extends never ? true : Exclude<All, Listed>;
const subjectKindsComplete: Missing<SubjectKind, (typeof SUBJECT_KINDS)[number]> = true;
const resourceKindsComplete: Missing<ResourceKind, (typeof RESOURCE_KINDS)[number]> = true;
const verbsComplete: Missing<Verb, (typeof VERBS)[number]> = true;
void [subjectKindsComplete, resourceKindsComplete, verbsComplete];

function oneOf<T extends string>(value: unknown, allowed: readonly T[], field: string): T {
  if (typeof value === 'string' && (allowed as readonly string[]).includes(value)) {
    return value as T;
  }
  throw new ValidationError(`${field} must be one of: ${allowed.join(', ')}`);
}

export function parseSubjectKind(value: unknown, field = 'subjectKind'): SubjectKind {
  return oneOf(value, SUBJECT_KINDS, field);
}

export function parseResourceKind(value: unknown, field = 'resourceKind'): ResourceKind {
  return oneOf(value, RESOURCE_KINDS, field);
}

export function parseVerb(value: unknown, field = 'verb'): Verb {
  return oneOf(value, VERBS, field);
}

/* -------------------------------------------------------------------------- */
/* Fehlertext fuer Seiten                                                      */
/* -------------------------------------------------------------------------- */

/** Was eine Seite zeigt, wenn etwas schiefgeht, das kein Fehler der Domaene ist. */
export const GENERIC_PAGE_ERROR = 'Something went wrong. Try again later.';

/**
 * Text fuer eine Fehleranzeige auf einer Seite. Fehler der Domaene sind fuer
 * Menschen geschrieben und duerfen stehen; alles andere (Treiber, Netz,
 * Programmierfehler) kann Interna tragen und geht nur ins Server-Log.
 */
export function publicErrorMessage(error: unknown, where: string): string {
  if (error instanceof DomainError) return error.message;
  console.error(`[${where}]`, error);
  return GENERIC_PAGE_ERROR;
}
