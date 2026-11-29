/**
 * `GET /api/groups` und `POST /api/groups` — Gruppen ueber HTTP.
 *
 * Gruppen sind Teil des Rechtemodells (Migration 0009 und 0011), also liegt
 * die Entscheidung in der Domaene und nicht hier: Diese Datei bestimmt den
 * Aufrufer, ruft die Domaenenfunktion und bildet den Fehler ab.
 */

import { createGroup, listGroups } from '../../../domain';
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
    const groups = await listGroups(domainContext(), { actor });
    return jsonResponse({ groups });
  } catch (error) {
    return errorResponse(error);
  }
}

export const POST = withSessionWriteGuard(async (request: Request): Promise<Response> => {
  try {
    const actor = await currentActor(request);
    const body = await readJsonObject(request);
    const name = requiredString(body, 'name');
    const description = optionalString(body, 'description');
    const group = await createGroup(domainContext(), {
      actor,
      name,
      ...(description === undefined ? {} : { description }),
    });
    return jsonResponse({ group }, 201);
  } catch (error) {
    return errorResponse(error);
  }
});
