/** `PUT /api/agents/:agent/profile` — Profil eines Plattform-Agents pflegen (`configure_agent`, ADR 0024 E). */

import { handleConfigureAgent } from '../../../../../lib/agents-http';
import { readEnv } from '../../../../../lib/env';
import { withSessionWriteGuard } from '../../../../../lib/http';
import { domainContext } from '../../../../../lib/runtime';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

interface RouteParams {
  readonly params: Promise<{ readonly agent: string }>;
}

export const PUT = withSessionWriteGuard(
  async (request: Request, { params }: RouteParams): Promise<Response> => {
    const { agent } = await params;
    return handleConfigureAgent(domainContext(), request, decodeURIComponent(agent), {
      controlPlaneHost: readEnv().controlPlaneHost,
    });
  },
);
