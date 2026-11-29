/**
 * `GET /api/grants` und `POST /api/grants` — das Rechtemodell ueber HTTP.
 *
 * GET: ohne Angabe die eigenen Freigaben, `?all=true` alle, mit
 * `resourceKind`/`resourceId` die auf eine Ressource. Gleich wie `list_grants`.
 *
 * Arten und Verb werden **hier** geprueft, bevor die Domaene sie sieht: Eine
 * unbekannte Art scheiterte sonst erst am Audit-Eintrag in Postgres, und der
 * Versuch hinterliesse keine Zeile (422 statt 500).
 */

import { grant, listGrants } from '../../../domain';
import { currentActor } from '../../../lib/actor';
import {
  errorResponse,
  jsonResponse,
  parseResourceKind,
  parseSubjectKind,
  parseVerb,
  readJsonObject,
  requiredString,
  withSessionWriteGuard,
} from '../../../lib/http';
import { domainContext } from '../../../lib/runtime';

export async function GET(request: Request): Promise<Response> {
  try {
    const actor = await currentActor(request);
    const url = new URL(request.url);
    const resourceKind = url.searchParams.get('resourceKind');
    const resourceId = url.searchParams.get('resourceId');
    // Wie `list_grants` im MCP: ohne Angabe die eigenen, `?all=true` alle
    // (braucht read auf app:*), mit Ressource die auf diese Ressource.
    const scope =
      resourceKind !== null && resourceId !== null
        ? { resource: { kind: parseResourceKind(resourceKind), id: resourceId } }
        : url.searchParams.get('all') === 'true'
          ? {}
          : { subject: { kind: actor.kind, id: actor.id } };
    const grants = await listGrants(domainContext(), { actor, ...scope });
    return jsonResponse({ grants });
  } catch (error) {
    return errorResponse(error);
  }
}

export const POST = withSessionWriteGuard(async (request: Request): Promise<Response> => {
  try {
    const actor = await currentActor(request);
    const body = await readJsonObject(request);
    const subject = {
      kind: parseSubjectKind(body.subjectKind),
      id: requiredString(body, 'subjectId'),
    };
    const verb = parseVerb(body.verb);
    const resource = {
      kind: parseResourceKind(body.resourceKind),
      id: requiredString(body, 'resourceId'),
    };
    const created = await grant(domainContext(), { actor, subject, verb, resource });
    return jsonResponse({ grant: created }, 201);
  } catch (error) {
    return errorResponse(error);
  }
});
