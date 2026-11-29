/**
 * `POST /api/git/credentials {app}` — der einzige Weg, auf dem ein
 * Git-Token die Control Plane verlaesst (ADR 0026, 5).
 *
 * Gerufen wird die Route vom Credential Helper des Plugins
 * (`plugins/openapps/bin/git-credential-openapps`), nicht vom Modell: Git
 * fragt den Helper beim Push selbst, und der Helper reicht die Antwort nur an
 * Git weiter. Das MCP-Tool `get_repo_access` nennt dafuer URL, Branch und die
 * Zeile zum Einrichten, nie das Token.
 *
 * Wer ruft, steht **nur** im `Authorization`-Header, wie bei `/mcp`:
 * `Bearer <clientId>.<secret>` eines Agents, bei jedem Aufruf gegen die
 * Datenbank geprueft. Keine Session, kein Cookie: Ein Browser kann diese
 * Route nicht im Namen einer Person rufen. Die Rechtepruefung (`write` auf
 * die App) und der Audit-Eintrag ohne Token stehen in der Domaene.
 */

import {
  authenticateAgent,
  issueGitCredential,
  parseAgentToken,
  type DomainContext,
} from '../domain';
import { ValidationError } from '../domain/errors';
import { errorResponse, jsonResponse, readJson } from './http';

function noStore(response: Response): Response {
  response.headers.set('cache-control', 'no-store');
  response.headers.set('x-content-type-options', 'nosniff');
  return response;
}

function unauthenticated(): Response {
  return noStore(
    new Response(JSON.stringify({ error: 'unauthenticated', message: 'not authenticated' }), {
      status: 401,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'www-authenticate': 'Bearer realm="openapps"',
      },
    }),
  );
}

/** Nur `Bearer <clientId>.<secret>`. Alles andere ist kein Ausweis. */
function bearerOf(request: Request): { clientId: string; secret: string } | null {
  const header = request.headers.get('authorization');
  if (header === null) return null;
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header);
  if (match?.[1] === undefined) return null;
  return parseAgentToken(match[1]);
}

export async function handleGitCredentials(
  ctx: DomainContext,
  request: Request,
): Promise<Response> {
  const credentials = bearerOf(request);
  if (credentials === null) return unauthenticated();
  try {
    const actor = await authenticateAgent(ctx, credentials.clientId, credentials.secret);
    if (actor === null) return unauthenticated();

    const body = await readJson<unknown>(request);
    const app =
      typeof body === 'object' && body !== null && 'app' in body
        ? (body as { app: unknown }).app
        : undefined;
    if (typeof app !== 'string' || !/^[a-z0-9-]{1,64}$/i.test(app)) {
      throw new ValidationError('body must be {"app": "<app name>"}');
    }

    const correlationId = request.headers.get('x-correlation-id');
    const issued = await issueGitCredential(ctx, {
      actor,
      app,
      ...(correlationId === null ? {} : { correlationId }),
    });
    return noStore(
      jsonResponse({
        username: issued.username,
        password: issued.token,
        expiresAt: issued.expiresAt.toISOString(),
        // Fuer welchen Host das Token gilt; der Helper vergleicht ihn mit
        // dem, den Git nennt, und antwortet sonst nichts.
        host: issued.host,
      }),
    );
  } catch (error) {
    return noStore(errorResponse(error));
  }
}
