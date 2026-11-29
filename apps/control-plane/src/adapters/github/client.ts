/**
 * `RepositoryBackend` gegen die GitHub-REST-API.
 *
 * Ein neues App-Repo entsteht als Kopie des Starter-Templates
 * (`POST /repos/{template}/generate`). Kein Fork: ein Fork bleibt am Original
 * haengen, eine Kopie nicht — und die App soll ihr eigenes Repo haben.
 *
 * Der Adapter legt **nur** das Repo an. Was darin steht, bestimmt das Template;
 * was damit passiert, bestimmt die Control Plane.
 */

import { execFile } from 'node:child_process';
import { sign } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { NotConnectedError } from '../../domain/errors';
import type {
  CreatedRepository,
  IssuedWriteAccess,
  NewRepositorySpec,
  ReleaseTagRequest,
  ReleaseTagResult,
  RepositoryBackend,
  RepositoryCheckout,
  RepositoryCheckoutRequest,
  RepositorySetup,
} from '../../domain/ports';
import { APP_VARIABLES, type GitHubAppConfig, type GitHubConfig } from './config';

interface GitHubRepo {
  readonly clone_url?: string;
  readonly html_url?: string;
  readonly full_name?: string;
  readonly default_branch?: string;
}

/** Benutzername fuer Installations-Tokens einer GitHub App beim Push ueber HTTPS. */
const APP_TOKEN_USERNAME = 'x-access-token';

export interface GitHubBackendOptions {
  /**
   * Warum die GitHub App fehlt oder nicht taugt, als Satz ohne Wert
   * (`readGitHubEnv`). Nur fuer `setup()`.
   */
  readonly appNote?: string;
}

export function createGitHubRepositoryBackend(
  config: GitHubConfig,
  options: GitHubBackendOptions = {},
): RepositoryBackend {
  const gitHost = (config.gitHost ?? 'github.com').toLowerCase();
  /** `owner/name`, nur fuer URLs auf dem konfigurierten Host. */
  const slugOf = (gitUrl: string): string => repositorySlug(gitUrl, gitHost);

  async function send(
    path: string,
    init: { method: string; body?: unknown; bearer?: string },
  ): Promise<Response> {
    return fetch(`${config.apiBaseUrl}${path}`, {
      method: init.method,
      headers: {
        authorization: `Bearer ${init.bearer ?? config.token}`,
        accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
        'content-type': 'application/json',
      },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
      signal: AbortSignal.timeout(config.requestTimeoutMs),
    });
  }

  async function call<T>(path: string, init: { method: string; body?: unknown }): Promise<T> {
    const response = await send(path, init);

    if (!response.ok) {
      const reason = await upstreamReason(response);
      // Der haeufigste Fall im Betrieb: der Token hat nicht genug Rechte.
      // Die Meldung sagt das, statt „403" zu sein.
      const hint =
        response.status === 403 || response.status === 404
          ? ': does the token have write access to the organisation and read access to the template?'
          : '';
      throw new Error(`repo backend answered ${String(response.status)}${reason}${hint}`);
    }
    return (await response.json()) as T;
  }

  /** Voller SHA: Die Refs-API nimmt keinen kurzen. */
  async function fullSha(slug: string, gitSha: string): Promise<string> {
    if (/^[0-9a-f]{40}$/i.test(gitSha)) return gitSha.toLowerCase();
    const commit = await call<{ sha?: string }>(`/repos/${slug}/commits/${gitSha}`, {
      method: 'GET',
    });
    if (commit.sha === undefined || !/^[0-9a-f]{40}$/i.test(commit.sha)) {
      throw new Error(`repo backend returned no full hash for commit ${gitSha}`);
    }
    return commit.sha.toLowerCase();
  }

  /**
   * Auf welchen Commit zeigt ein bestehender Tag? Ein annotierter Tag zeigt
   * erst auf ein Tag-Objekt; das wird einmal aufgeloest. `null`, wenn es
   * sich nicht lesen laesst.
   */
  async function taggedCommit(slug: string, tag: string): Promise<string | null> {
    const ref = await send(`/repos/${slug}/git/ref/tags/${encodeURIComponent(tag)}`, {
      method: 'GET',
    });
    if (!ref.ok) return null;
    const body = (await ref.json()) as { object?: { sha?: unknown; type?: unknown } };
    let target = body.object;
    if (target?.type === 'tag' && typeof target.sha === 'string') {
      const annotated = await send(`/repos/${slug}/git/tags/${target.sha}`, { method: 'GET' });
      if (!annotated.ok) return null;
      target = ((await annotated.json()) as { object?: { sha?: unknown; type?: unknown } }).object;
    }
    return typeof target?.sha === 'string' ? target.sha.toLowerCase() : null;
  }

  return {
    /**
     * Nur Repos auf dem konfigurierten Host und in der konfigurierten
     * Organisation. Eine fremde Quelle wuerde die Plattform sonst mit ihrem
     * eigenen Token lesen und bauen.
     */
    ownsRepository(gitUrl: string): boolean {
      try {
        const [owner] = slugOf(gitUrl).split('/');
        return owner !== undefined && owner.toLowerCase() === config.owner.toLowerCase();
      } catch {
        return false;
      }
    },

    setup(): RepositorySetup {
      return {
        connected: true,
        storageDetail:
          'Connected to GitHub (GITHUB_TOKEN, GITHUB_OWNER and GITHUB_TEMPLATE_REPO are set). ' +
          'New apps get their own repo from the template.',
        writeAccess: config.app === undefined ? 'missing' : 'done',
        writeAccessDetail:
          config.app === undefined
            ? (options.appNote ?? missingAppDetail(APP_VARIABLES))
            : 'GitHub App is set (GITHUB_APP_ID, GITHUB_APP_INSTALLATION_ID, GITHUB_APP_PRIVATE_KEY). ' +
              'Agents with write on an app get a token for that one repo, contents write only, for at most 60 minutes.',
      };
    },

    /**
     * Ein Installations-Token der GitHub App, eingeschraenkt auf genau dieses
     * Repo und `contents: write`. GitHub laesst es nach 60 Minuten ablaufen.
     * Nur fuer Repos der eigenen Organisation.
     */
    async issueWriteAccess(gitUrl: string): Promise<IssuedWriteAccess> {
      const app = config.app;
      if (app === undefined) {
        throw new NotConnectedError(
          `git write access for agents is not set up. ${options.appNote ?? missingAppDetail(APP_VARIABLES)}`,
        );
      }
      const [owner, repo] = slugOf(gitUrl).split('/');
      if (
        owner === undefined ||
        repo === undefined ||
        owner.toLowerCase() !== config.owner.toLowerCase()
      ) {
        throw new Error(`"${gitUrl}" is not a repo of the configured organisation`);
      }
      const response = await send(`/app/installations/${app.installationId}/access_tokens`, {
        method: 'POST',
        bearer: appJwt(app, new Date()),
        body: { repositories: [repo], permissions: { contents: 'write' } },
      });
      if (!response.ok) {
        const reason = await upstreamReason(response);
        throw new Error(
          `repo backend did not issue write access (${String(response.status)})${reason}: ` +
            'is the GitHub App installed on this repo with Contents: read and write?',
        );
      }
      const body = (await response.json()) as { token?: unknown; expires_at?: unknown };
      if (
        typeof body.token !== 'string' ||
        body.token === '' ||
        typeof body.expires_at !== 'string'
      ) {
        throw new Error('repo backend returned no token');
      }
      const expiresAt = new Date(body.expires_at);
      if (Number.isNaN(expiresAt.getTime())) throw new Error('repo backend returned no expiry');
      return { username: APP_TOKEN_USERNAME, token: body.token, expiresAt };
    },

    /** `DELETE /installation/token` mit dem Token selbst. Abgelaufen (401) ist erledigt. */
    async revokeWriteAccess(token: string): Promise<void> {
      const response = await send('/installation/token', { method: 'DELETE', bearer: token });
      if (response.ok || response.status === 401) return;
      throw new Error(`repo backend did not revoke the token (${String(response.status)})`);
    },

    /**
     * Ein leichter Tag ueber die Refs-API, mit dem Token der Plattform. Tags
     * sind unveraenderlich: Steht der Tag schon (422), wird er nie bewegt.
     * Zeigt er auf denselben Commit, ist das ein Erfolg; sonst ein Fehler,
     * den die Domaene ins Audit-Log schreibt.
     */
    async tagRelease(input: ReleaseTagRequest): Promise<ReleaseTagResult> {
      const slug = slugOf(input.gitUrl);
      if (!/^[0-9a-f]{7,40}$/i.test(input.gitSha)) {
        throw new Error(`"${input.gitSha}" is not a commit hash`);
      }
      const sha = await fullSha(slug, input.gitSha);
      const created = await send(`/repos/${slug}/git/refs`, {
        method: 'POST',
        body: { ref: `refs/tags/${input.tag}`, sha },
      });
      if (created.ok) return { state: 'tagged' };
      if (created.status === 422) {
        const existing = await taggedCommit(slug, input.tag);
        if (existing === sha) return { state: 'tagged' };
        throw new Error(
          `tag ${input.tag} already exists on another commit` +
            (existing === null ? '' : ` (${existing.slice(0, 12)})`) +
            '; tags are never moved',
        );
      }
      const reason = await upstreamReason(created);
      throw new Error(
        `repo backend did not set tag ${input.tag} (${String(created.status)})${reason}`,
      );
    },

    async createFromTemplate(spec: NewRepositorySpec): Promise<CreatedRepository> {
      const created = await call<GitHubRepo>(`/repos/${config.templateRepo}/generate`, {
        method: 'POST',
        body: {
          owner: config.owner,
          name: spec.appName,
          description: `${spec.description} (created by ${spec.requestedBy})`,
          private: config.private,
          include_all_branches: false,
        },
      });

      if (created.clone_url === undefined) {
        throw new Error('repo backend returned no clone URL for the new repo');
      }

      return {
        gitUrl: created.clone_url,
        // Ein frisches Repo hat noch keinen Tag. Der Wert hier ist der
        // Startpunkt; der erste echte Deploy bringt seinen eigenen.
        tag: config.initialTag,
        ...(created.html_url === undefined ? {} : { webUrl: created.html_url }),
      };
    },

    /**
     * Ein Commit als Tarball, entpackt in ein eigenes Temp-Verzeichnis. Kein
     * `git clone`: Der Tarball braucht kein Git im Image, traegt keine
     * Historie und keinen Token in einer Remote-URL.
     */
    async checkout(request: RepositoryCheckoutRequest): Promise<RepositoryCheckout> {
      const slug = slugOf(request.gitUrl);
      if (!/^[0-9a-f]{7,40}$/i.test(request.gitSha)) {
        throw new Error(`"${request.gitSha}" is not a commit hash`);
      }

      const response = await fetch(`${config.apiBaseUrl}/repos/${slug}/tarball/${request.gitSha}`, {
        headers: {
          authorization: `Bearer ${config.token}`,
          accept: 'application/vnd.github+json',
          'x-github-api-version': '2022-11-28',
        },
        redirect: 'follow',
        signal: AbortSignal.timeout(config.checkoutTimeoutMs),
      });
      if (!response.ok) {
        const reason = await upstreamReason(response);
        throw new Error(
          `repo backend did not return commit ${request.gitSha} of ${slug} ` +
            `(${String(response.status)})${reason}: is the commit pushed, ` +
            'and does the token have read access to the repo contents?',
        );
      }

      const archive = Buffer.from(await response.arrayBuffer());
      if (archive.byteLength > config.checkoutMaxBytes) {
        throw new Error(
          `the commit archive is ${String(archive.byteLength)} bytes, the limit is ` +
            `${String(config.checkoutMaxBytes)} (GITHUB_CHECKOUT_MAX_BYTES)`,
        );
      }

      const root = await mkdtemp(join(tmpdir(), 'openapps-checkout-'));
      const dispose = async (): Promise<void> => {
        await rm(root, { recursive: true, force: true });
      };
      try {
        const file = join(root, 'source.tar.gz');
        const dir = join(root, 'src');
        await writeFile(file, archive);
        // GitHub legt alles unter einen Ordner `<owner>-<repo>-<sha>/`; der
        // faellt weg, damit `app.json` oben liegt.
        await run('mkdir', ['-p', dir]);
        await run('tar', ['-xzf', file, '-C', dir, '--strip-components=1', '--no-same-owner']);
        await rm(file, { force: true });
        return { dir, dispose };
      } catch (cause) {
        await dispose();
        throw cause;
      }
    },
  };
}

const run = promisify(execFile);

/** Der Satz fuer `setup()`, wenn die GitHub App fehlt. Nennt Variablen, nie Werte. */
export function missingAppDetail(missing: readonly string[]): string {
  return (
    'Agents cannot push through the platform yet. Create a GitHub App in the organisation with ' +
    'the repository permission Contents: read and write, install it on the app repos, and set ' +
    `${missing.join(', ')} in the env of the control plane, then restart it.`
  );
}

/**
 * Das JWT, mit dem sich die GitHub App ausweist: RS256, `iss` = App-Id,
 * 60 Sekunden zurueckdatiert gegen Uhrenversatz, 9 Minuten gueltig
 * (GitHub erlaubt hoechstens 10). Nur `node:crypto`, keine Bibliothek.
 */
export function appJwt(app: Pick<GitHubAppConfig, 'appId' | 'privateKey'>, now: Date): string {
  const seconds = Math.floor(now.getTime() / 1000);
  const encode = (value: unknown): string =>
    Buffer.from(JSON.stringify(value)).toString('base64url');
  const unsigned = `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode({
    iat: seconds - 60,
    exp: seconds + 9 * 60,
    iss: app.appId,
  })}`;
  const signature = sign('sha256', Buffer.from(unsigned), app.privateKey).toString('base64url');
  return `${unsigned}.${signature}`;
}

/**
 * `owner/name` aus einer Git-URL. Nur diese Form geht an die API — eine URL,
 * die auf einen anderen Host zeigt, wird nicht „irgendwie" aufgeloest. Mit
 * `expectedHost` wird jede URL abgewiesen, deren Host ein anderer ist; sonst
 * liefe `https://fremd.example/acme/crm` als `acme/crm` gegen unsere API.
 */
export function repositorySlug(gitUrl: string, expectedHost?: string): string {
  const match = /^(?:https:\/\/([^/@]+)\/|git@([^:/@]+):)([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(
    gitUrl.trim(),
  );
  const dots = (part: string | undefined): boolean => part === '.' || part === '..';
  const host = (match?.[1] ?? match?.[2])?.toLowerCase();
  const owner = match?.[3];
  const name = match?.[4];
  if (
    host === undefined ||
    owner === undefined ||
    name === undefined ||
    dots(owner) ||
    dots(name)
  ) {
    throw new Error(`"${gitUrl}" is not a repo URL of the form https://host/owner/name(.git)`);
  }
  if (expectedHost !== undefined && host !== expectedHost.toLowerCase()) {
    throw new Error(`"${gitUrl}" is not on the configured repo host ${expectedHost}`);
  }
  return `${owner}/${name}`;
}

/**
 * Was vom Fehlertext des Anbieters in eine Meldung darf: nur sein Feld
 * `message`, gekuerzt und ohne Steuerzeichen. Der Rest des Bodys bleibt
 * draussen, damit nichts Unerwartetes bis zum Aufrufer durchreicht.
 */
async function upstreamReason(response: Response): Promise<string> {
  const text = await response.text().catch(() => '');
  let message: unknown;
  try {
    message = (JSON.parse(text) as { message?: unknown }).message;
  } catch {
    return '';
  }
  if (typeof message !== 'string' || message.trim() === '') return '';
  // Steuerzeichen gezielt entfernen: eine Meldung bleibt eine Zeile.
  return `: ${message.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 200)}`;
}
