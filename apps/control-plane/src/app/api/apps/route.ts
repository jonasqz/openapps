/**
 * `GET /api/apps` und `POST /api/apps`.
 *
 * Diese Handler enthalten keine Logik. Sie bestimmen den Aufrufer, rufen die
 * Domaenenfunktion und bilden Fehler ab — nichts sonst. Dieselben Funktionen
 * ruft der Plattform-MCP, damit Tool und Endpunkt nie auseinanderlaufen.
 */

import { createApp, listApps, ValidationError } from '../../../domain';
import type { AppManifest, ManifestSource } from '../../../domain/types';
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
    const apps = await listApps(domainContext(), { actor });
    return jsonResponse({ apps });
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
    // Manifest und Quelle prueft die Domaene Feld fuer Feld; hier nur, dass
    // es Objekte sind und kein Absturz beim ersten Zugriff.
    const manifest = objectField(body, 'manifest', true) as AppManifest | undefined;
    // Nur fuer ein bestehendes Repo; ohne Angabe legt die Control Plane eines an.
    const source = objectField(body, 'source', false) as ManifestSource | undefined;
    if (manifest === undefined) throw new ValidationError('manifest is required');
    const app = await createApp(domainContext(), {
      actor,
      name,
      manifest,
      ...(source === undefined ? {} : { source }),
      ...(displayName === undefined ? {} : { displayName }),
    });
    return jsonResponse({ app }, 201);
  } catch (error) {
    return errorResponse(error);
  }
});

function objectField(
  body: Readonly<Record<string, unknown>>,
  field: string,
  required: boolean,
): object | undefined {
  const value = body[field];
  if (value === undefined && !required) return undefined;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new ValidationError(`${field} must be a JSON object`);
  }
  return value;
}
