/** `POST /api/apps/:app/deploys` — Deploy anfragen. Laeuft immer durch das Gate. */

import { listDeployments, requestDeploy, ValidationError } from '../../../../../domain';
import type { CodeFacts } from '../../../../../domain/review-gate/types';
import type { AppManifest } from '../../../../../domain/types';
import { currentActor } from '../../../../../lib/actor';
import {
  errorResponse,
  jsonResponse,
  optionalString,
  readJsonObject,
  requiredString,
  withSessionWriteGuard,
} from '../../../../../lib/http';
import { domainContext } from '../../../../../lib/runtime';

interface RouteParams {
  readonly params: Promise<{ readonly app: string }>;
}

export async function GET(request: Request, { params }: RouteParams): Promise<Response> {
  try {
    const actor = await currentActor(request);
    const { app } = await params;
    const deployments = await listDeployments(domainContext(), { actor, appIdOrName: app });
    return jsonResponse({ deployments });
  } catch (error) {
    return errorResponse(error);
  }
}

export const POST = withSessionWriteGuard(
  async (request: Request, { params }: RouteParams): Promise<Response> => {
    try {
      const actor = await currentActor(request);
      const { app } = await params;
      const body = await readJsonObject(request);
      const version = requiredString(body, 'version');
      const gitSha = requiredString(body, 'gitSha');
      // Ohne `repoDir` holt die Control Plane den Commit selbst.
      const repoDir = optionalString(body, 'repoDir');
      const manifest = optionalObject(body, 'manifest') as AppManifest | undefined;
      const codeFacts = optionalObject(body, 'codeFacts') as CodeFacts | undefined;
      const uiActions = optionalStringList(body, 'uiActions');
      const outcome = await requestDeploy(domainContext(), {
        actor,
        appIdOrName: app,
        version,
        gitSha,
        ...(repoDir === undefined ? {} : { repoDir }),
        ...(manifest === undefined ? {} : { manifest }),
        ...(uiActions === undefined ? {} : { uiActions }),
        ...(codeFacts === undefined ? {} : { codeFacts }),
      });
      return jsonResponse(outcome, 201);
    } catch (error) {
      return errorResponse(error);
    }
  },
);

function optionalObject(
  body: Readonly<Record<string, unknown>>,
  field: string,
): object | undefined {
  const value = body[field];
  if (value === undefined) return undefined;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new ValidationError(`${field} must be a JSON object`);
  }
  return value;
}

function optionalStringList(
  body: Readonly<Record<string, unknown>>,
  field: string,
): readonly string[] | undefined {
  const value = body[field];
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string')) {
    throw new ValidationError(`${field} must be a list of strings`);
  }
  return value as readonly string[];
}
