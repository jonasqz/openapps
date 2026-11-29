/**
 * `POST /api/inbox/summary` — KI-Zusammenfassung des eigenen Eingangs
 * (ADR 0022 Schritt 7, ADR 0024). Ohne Chat-Modell 503 `not_configured`.
 */

import { handleInboxSummary } from '../../../../lib/agents-http';
import { readEnv } from '../../../../lib/env';
import { withSessionWriteGuard } from '../../../../lib/http';
import { domainContext } from '../../../../lib/runtime';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export const POST = withSessionWriteGuard(
  async (request: Request): Promise<Response> =>
    handleInboxSummary(domainContext(), request, {
      controlPlaneHost: readEnv().controlPlaneHost,
    }),
);
