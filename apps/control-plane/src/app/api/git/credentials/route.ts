/**
 * `POST /api/git/credentials` — Git-Zugang fuer den Credential Helper des
 * Plugins (ADR 0026, 5). Ausweis, Pruefung und Antwort in `lib/git-http.ts`.
 */

import { handleGitCredentials } from '../../../../lib/git-http';
import { domainContext } from '../../../../lib/runtime';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function POST(request: Request): Promise<Response> {
  return handleGitCredentials(domainContext(), request);
}
