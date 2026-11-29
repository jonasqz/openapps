/**
 * `GET /api/agents` und `POST /api/agents` — Agent-Identitaeten ueber HTTP.
 *
 * Die Entscheidung liegt in der Domaene (`src/domain/agents.ts`). Wichtig an
 * der Antwort auf `POST`: Sie enthaelt das Secret und das fertige Token — und
 * es ist die **einzige** Antwort, die das je tut. Gespeichert wird nur der
 * Hash.
 */

import { createAgentIdentity, listAgentIdentities } from '../../../domain';
import { currentActor } from '../../../lib/actor';
import {
  errorResponse,
  jsonResponse,
  optionalString,
  readJsonObject,
  requiredString,
  withSessionWriteGuard,
} from '../../../lib/http';
import { domainContext } from '../../../lib/runtime';

export async function GET(request: Request): Promise<Response> {
  try {
    const actor = await currentActor(request);
    const agents = await listAgentIdentities(domainContext(), { actor });
    return jsonResponse({ agents });
  } catch (error) {
    return errorResponse(error);
  }
}

export const POST = withSessionWriteGuard(async (request: Request): Promise<Response> => {
  try {
    const actor = await currentActor(request);
    const body = await readJsonObject(request);
    const name = requiredString(body, 'name');
    const displayName = optionalString(body, 'displayName');
    const created = await createAgentIdentity(domainContext(), {
      actor,
      name,
      ...(displayName === undefined ? {} : { displayName }),
    });
    const response = jsonResponse(created, 201);
    // Die Antwort traegt ein Secret: kein Zwischenspeicher soll sie behalten.
    response.headers.set('cache-control', 'no-store');
    return response;
  } catch (error) {
    return errorResponse(error);
  }
});
