/**
 * Der einzige Ausgang des Adapters. Wer von hier importiert, bekommt ein
 * `RepositoryBackend` — keinen Anbieternamen.
 */

import { notConnectedRepositoryBackend } from '../../domain/repo-access';
import { createGitHubRepositoryBackend, missingAppDetail } from './client';
import { APP_VARIABLES, readGitHubEnv, type GitHubEnv } from './config';
import type { RepositoryBackend } from '../../domain/ports';

/**
 * Einstieg fuer die Zusammensetzung in `src/lib/runtime.ts`. Wirft nicht
 * mehr (ADR 0026, 2): Fehlt die Env der Ablage, kommt ein Anschluss zurueck,
 * der „code storage is not connected“ sagt, und die Control Plane startet.
 */
export function createConfiguredRepositoryBackend(env: GitHubEnv = process.env): RepositoryBackend {
  const reading = readGitHubEnv(env);
  const appNote =
    reading.appProblem !== null
      ? `The GitHub App settings do not hold: ${reading.appProblem}`
      : reading.missingApp.length > 0
        ? missingAppDetail(reading.missingApp)
        : undefined;

  if (reading.config === null) {
    return notConnectedRepositoryBackend({
      storageDetail:
        `Recommended: GitHub. Set ${reading.missingStorage.join(', ')} in the env of the control plane ` +
        '(in Coolify: the openapps service, Environment Variables), then restart it. ' +
        'Until then creating and deploying apps is off; everything else works.',
      writeAccess: 'missing',
      writeAccessDetail: `Needs code storage first. ${missingAppDetail(reading.missingApp.length > 0 ? reading.missingApp : APP_VARIABLES)}`,
    });
  }
  return createGitHubRepositoryBackend(reading.config, appNote === undefined ? {} : { appNote });
}

export { appJwt, createGitHubRepositoryBackend, repositorySlug } from './client';
export {
  gitHubConfigFromEnv,
  readGitHubEnv,
  type GitHubAppConfig,
  type GitHubConfig,
} from './config';
