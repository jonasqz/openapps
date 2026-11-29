/**
 * Code-Ablage und Git-Zugang fuer Agents (ADR 0026, Punkte 2, 5 und 6).
 *
 * Drei Dinge stehen hier, und alle drei gehen durch das eine Rechtemodell:
 *
 *  1. **Ohne Ablage laeuft die Plattform.** `notConnectedRepositoryBackend`
 *     ist der Anschluss, wenn keiner konfiguriert ist; `requireCodeStorage`
 *     ist die eine Pruefung, die `create_app` und `request_deploy` davor
 *     setzen. Alles andere braucht keine Ablage und merkt nichts davon.
 *  2. **Pushen haengt an `write` auf die App.** `issueGitCredential` stellt
 *     nur mit dieser Freigabe aus, merkt sich den Zugang (versiegelt, damit
 *     der Widerruf beim Anbieter moeglich bleibt) und schreibt einen
 *     Audit-Eintrag ohne Token. Wird die Freigabe widerrufen, widerruft
 *     `revokeGitCredentialsWithoutWrite` die ausgestellten Zugaenge aktiv.
 *  3. **Der Tag beim Live-Gang.** `tagLiveRelease` setzt `v<version>` mit
 *     dem Zugang der Plattform. Scheitert das, bleibt der Deploy live; der
 *     Fehler steht im Audit-Log.
 *
 * Kein Anbietername: was GitHub heisst, steht nur im Adapter.
 */

import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from 'node:crypto';
import { audited, record } from './audit';
import { canAccessApp, requireAppPermission } from './apps';
import { NotConnectedError, NotFoundError } from './errors';
import type { DomainContext } from './context';
import type { RepositoryBackend, RepositorySetup, StoredGitCredential } from './ports';
import type { Actor, App, Deployment, SubjectRef } from './types';

/** Laenger lebt kein Git-Zugang (ADR 0026, 5). */
export const GIT_CREDENTIAL_MAX_MINUTES = 60;

/**
 * Der Branch, auf den Agents pushen. Die Plattform baut aus einem SHA, nicht
 * aus einem Branch; der Name ist eine Absprache, damit alle Assistenten an
 * dieselbe Stelle pushen. Das Starter-Template legt `main` an.
 */
export const DEFAULT_PUSH_BRANCH = 'main';

/** Name des Credential Helpers im Plugin: `git credential-openapps`. */
export const GIT_CREDENTIAL_HELPER = 'git-credential-openapps';

/* -------------------------------------------------------------------------- */
/* Ohne Ablage                                                                 */
/* -------------------------------------------------------------------------- */

/**
 * Der Anschluss, wenn keine Code-Ablage konfiguriert ist. Jede Methode
 * antwortet mit `NotConnectedError`; `setup()` sagt, was fehlt. So startet
 * die Control Plane auch ohne Ablage, und nur was sie braucht, scheitert.
 */
export function notConnectedRepositoryBackend(
  setup: Omit<RepositorySetup, 'connected'>,
): RepositoryBackend {
  const fail = (): never => {
    throw new NotConnectedError(`code storage is not connected. ${setup.storageDetail}`);
  };
  return {
    setup: () => ({ ...setup, connected: false }),
    createFromTemplate: async () => fail(),
    checkout: async () => fail(),
    issueWriteAccess: async () => fail(),
    // Ohne Ablage wurde nie ein Zugang ausgestellt; es gibt nichts zu widerrufen.
    revokeWriteAccess: async () => undefined,
    tagRelease: async () => fail(),
  };
}

/** Die eine Pruefung vor allem, was ein Repo braucht. */
export function requireCodeStorage(ctx: Pick<DomainContext, 'repositories'>): void {
  const setup = ctx.repositories.setup();
  if (!setup.connected) {
    throw new NotConnectedError(`code storage is not connected. ${setup.storageDetail}`);
  }
}

/* -------------------------------------------------------------------------- */
/* Versiegeln                                                                  */
/* -------------------------------------------------------------------------- */

/**
 * Der Schluessel fuer versiegelte Git-Tokens, abgeleitet aus dem
 * Master-Secret mit eigenem Zweck. Er steht nirgends, er wird gerechnet.
 */
function sealKey(masterSecret: string): Buffer {
  return createHmac('sha256', masterSecret).update('openapps:git-credential-seal:v1').digest();
}

/** AES-256-GCM: `v1.<iv>.<tag>.<ciphertext>`, je base64url. */
export function sealToken(masterSecret: string, token: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', sealKey(masterSecret), iv);
  const body = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()]);
  return ['v1', iv, cipher.getAuthTag(), body]
    .map((part) => (typeof part === 'string' ? part : part.toString('base64url')))
    .join('.');
}

export function unsealToken(masterSecret: string, sealed: string): string {
  const [version, iv, tag, body] = sealed.split('.');
  if (version !== 'v1' || iv === undefined || tag === undefined || body === undefined) {
    throw new Error('sealed git credential has an unknown format');
  }
  // Volle 16 Byte Tag, sonst liesse GCM einen gekuerzten Tag zu.
  const authTag = Buffer.from(tag, 'base64url');
  if (authTag.length !== 16) throw new Error('sealed git credential has an unknown format');
  const decipher = createDecipheriv(
    'aes-256-gcm',
    sealKey(masterSecret),
    Buffer.from(iv, 'base64url'),
    { authTagLength: 16 },
  );
  decipher.setAuthTag(authTag);
  return Buffer.concat([
    decipher.update(Buffer.from(body, 'base64url')),
    decipher.final(),
  ]).toString('utf8');
}

export function gitTokenHash(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/* -------------------------------------------------------------------------- */
/* Ausstellen                                                                  */
/* -------------------------------------------------------------------------- */

export interface IssuedGitCredential {
  readonly username: string;
  /** Geht nur an den Credential Helper, nie in ein MCP-Tool. */
  readonly token: string;
  readonly expiresAt: Date;
  /**
   * Der Host aus der Clone-URL der App (`github.com`, mit Port, wenn einer
   * dasteht). Der Helper gibt das Token nur heraus, wenn Git genau fuer
   * diesen Host fragt; `null`, wenn die URL keine https-URL ist.
   */
  readonly host: string | null;
}

/**
 * Host einer https-Clone-URL in Kleinbuchstaben, wie Git ihn dem Helper
 * nennt (`host=<name>[:<port>]`), oder `null`. Andere Protokolle bekommen
 * vom Helper ohnehin keinen Zugang.
 */
export function gitHostOf(cloneUrl: string): string | null {
  let url: URL;
  try {
    url = new URL(cloneUrl);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.host === '') return null;
  return url.host.toLowerCase();
}

/**
 * Stellt einen Schreibzugang fuer das Repo einer App aus. Nur mit `write` auf
 * `app:<name>`; der Audit-Eintrag nennt Zugang und Ablauf, nie das Token.
 *
 * Reihenfolge: erst pruefen, dann beim Anbieter ausstellen, dann merken. Laesst
 * sich der Zugang nicht merken, wird er sofort wieder widerrufen und nicht
 * ausgegeben: Ein Zugang, den die Plattform nicht kennt, liesse sich beim
 * Entzug der Freigabe nicht widerrufen.
 */
export async function issueGitCredential(
  ctx: DomainContext,
  input: { actor: Actor; app: string; correlationId?: string },
): Promise<IssuedGitCredential> {
  return audited(
    ctx,
    {
      actor: input.actor,
      action: 'issue_git_credential',
      resource: { kind: 'app', id: input.app },
      ...(input.correlationId === undefined ? {} : { correlationId: input.correlationId }),
    },
    async () => {
      const app = await resolveApp(ctx, input.app);
      await requireAppPermission(ctx, input.actor, 'write', app);
      requireCodeStorage(ctx);
      const setup = ctx.repositories.setup();
      if (setup.writeAccess !== 'done') {
        throw new NotConnectedError(
          `git write access for agents is not set up. ${setup.writeAccessDetail}`,
        );
      }
      const store = ctx.gitCredentials;
      if (store === undefined) {
        throw new NotConnectedError(
          'git write access is not available: the platform has no store for issued credentials',
        );
      }

      const issuedAt = ctx.clock.now();
      const issued = await ctx.repositories.issueWriteAccess(app.source.git);
      // Was der Anbieter laenger gelten laesst, merkt sich die Plattform mit
      // ihrer Grenze; widerrufen wird ohnehin aktiv.
      const latest = new Date(issuedAt.getTime() + GIT_CREDENTIAL_MAX_MINUTES * 60_000);
      const expiresAt = issued.expiresAt.getTime() > latest.getTime() ? latest : issued.expiresAt;

      let stored: StoredGitCredential;
      try {
        await store.forgetExpired(issuedAt);
        stored = await store.insert({
          appId: app.id,
          holder: { kind: input.actor.kind, id: input.actor.id },
          tokenHash: gitTokenHash(issued.token),
          sealedToken: sealToken(ctx.authMasterSecret, issued.token),
          issuedAt,
          expiresAt,
        });
      } catch (cause) {
        await ctx.repositories.revokeWriteAccess(issued.token).catch(() => undefined);
        throw cause;
      }

      return {
        value: {
          username: issued.username,
          token: issued.token,
          expiresAt,
          host: gitHostOf(app.source.git),
        },
        detail: {
          appName: app.name,
          credentialId: stored.id,
          expiresAt: expiresAt.toISOString(),
        },
      };
    },
  );
}

/* -------------------------------------------------------------------------- */
/* Zugang beschreiben (MCP-Tool, ohne Token)                                   */
/* -------------------------------------------------------------------------- */

export interface RepoAccess {
  readonly app: string;
  readonly cloneUrl: string;
  readonly branch: string;
  readonly writeAccess: {
    readonly state: RepositorySetup['writeAccess'];
    readonly detail: string;
  };
  readonly credentialHelper: {
    readonly name: string;
    /**
     * Fuer diesen Host gilt der Helper, und nur fuer ihn (`credential.https://<host>.helper`).
     * `null` ohne https-Clone-URL; dann gibt der Helper keinen Zugang heraus.
     */
    readonly host: string | null;
    /** Klonen mit dem Helper, ohne andere Helper, die das Token speichern wuerden. */
    readonly cloneCommand: string;
    /** In einem bestehenden Klon: nur fuer dieses Repo. */
    readonly configCommands: readonly string[];
    readonly env: readonly string[];
  };
}

/**
 * Clone-URL, Branch und die Zeilen zum Einrichten des Helpers. **Nie** das
 * Token: Die Antwort geht in den Kontext eines Modells (ADR 0026, 5). Nur
 * mit `write` auf die App, wie das Ausstellen selbst.
 */
export async function getRepoAccess(
  ctx: DomainContext,
  input: { actor: Actor; app: string; correlationId?: string },
): Promise<RepoAccess> {
  return audited(
    ctx,
    {
      actor: input.actor,
      action: 'get_repo_access',
      resource: { kind: 'app', id: input.app },
      ...(input.correlationId === undefined ? {} : { correlationId: input.correlationId }),
    },
    async () => {
      const app = await resolveApp(ctx, input.app);
      await requireAppPermission(ctx, input.actor, 'write', app);
      requireCodeStorage(ctx);
      const setup = ctx.repositories.setup();
      const helper = `openapps ${app.name}`;
      const url = app.source.git;
      const host = gitHostOf(url);
      // Der Helper gilt nur fuer den Host des App-Repos. Ein Submodul oder ein
      // Fetch auf einen anderen Host fragt ihn gar nicht erst; der Helper
      // prueft den Host zusaetzlich selbst. Das leere `helper` davor haelt
      // andere Helper (etwa den Schluesselbund) fuer diesen Host fern, damit
      // niemand das kurzlebige Token speichert.
      const key = host === null ? 'credential.helper' : `credential.https://${host}.helper`;
      return {
        value: {
          app: app.name,
          cloneUrl: url,
          branch: DEFAULT_PUSH_BRANCH,
          writeAccess: { state: setup.writeAccess, detail: setup.writeAccessDetail },
          credentialHelper: {
            name: GIT_CREDENTIAL_HELPER,
            host,
            cloneCommand: `git -c '${key}=' -c '${key}=${helper}' clone ${url}`,
            configCommands: [
              `git config --local '${key}' ''`,
              `git config --local --add '${key}' '${helper}'`,
            ],
            env: ['OPENAPPS_MCP_URL', 'OPENAPPS_TOKEN'],
          },
        },
        detail: { appName: app.name },
      };
    },
  );
}

/* -------------------------------------------------------------------------- */
/* Widerrufen                                                                  */
/* -------------------------------------------------------------------------- */

/**
 * Widerruft jeden offenen Zugang, dessen Halter kein `write` mehr auf seine
 * App hat. Laeuft nach jedem Widerruf einer `write`-Freigabe auf Apps.
 *
 * Wirft nie: Die Freigabe ist zu diesem Zeitpunkt schon widerrufen, und das
 * soll nicht an einem Anbieter scheitern. Was nicht klappt, steht als
 * `error` im Audit-Log und bleibt offen, damit der naechste Lauf es erneut
 * versucht; ablaufen tut der Zugang ohnehin nach hoechstens 60 Minuten.
 *
 * Der Halter wird ohne Gruppen geprueft. Git-Zugaenge holen Agents, und die
 * haben keine; fuer einen Menschen ist das die strengere Richtung.
 */
export async function revokeGitCredentialsWithoutWrite(
  ctx: DomainContext,
  input: { actor: Actor; appId?: string; reason: string; correlationId?: string },
): Promise<number> {
  const store = ctx.gitCredentials;
  if (store === undefined) return 0;
  let revoked = 0;
  try {
    const now = ctx.clock.now();
    const active = await store.listActive(
      now,
      input.appId === undefined ? {} : { appId: input.appId },
    );
    for (const credential of active) {
      const app = await ctx.apps.findById(credential.appId);
      const holder: Actor = { kind: credential.holder.kind, id: credential.holder.id };
      if (app !== null && (await canAccessApp(ctx, holder, 'write', app))) continue;
      if (await revokeOne(ctx, credential, input)) revoked += 1;
    }
  } catch (cause) {
    await recordRevokeFailure(ctx, input, null, cause);
  }
  return revoked;
}

/** Widerruft alle offenen Zugaenge eines Halters, etwa beim Sperren eines Agents. */
export async function revokeGitCredentialsOf(
  ctx: DomainContext,
  input: { actor: Actor; holder: SubjectRef; reason: string; correlationId?: string },
): Promise<number> {
  const store = ctx.gitCredentials;
  if (store === undefined) return 0;
  let revoked = 0;
  try {
    for (const credential of await store.listActive(ctx.clock.now(), { holder: input.holder })) {
      if (await revokeOne(ctx, credential, input)) revoked += 1;
    }
  } catch (cause) {
    await recordRevokeFailure(ctx, input, null, cause);
  }
  return revoked;
}

async function revokeOne(
  ctx: DomainContext,
  credential: StoredGitCredential,
  input: { actor: Actor; reason: string; correlationId?: string },
): Promise<boolean> {
  const store = ctx.gitCredentials;
  if (store === undefined) return false;
  try {
    if (credential.sealedToken !== null) {
      await ctx.repositories.revokeWriteAccess(
        unsealToken(ctx.authMasterSecret, credential.sealedToken),
      );
    }
    await store.markRevoked(credential.id, ctx.clock.now());
    await record(ctx, {
      actor: input.actor,
      action: 'revoke_git_credential',
      resource: { kind: 'app', id: credential.appId },
      outcome: 'allowed',
      detail: {
        credentialId: credential.id,
        holder: `${credential.holder.kind}:${credential.holder.id}`,
        reason: input.reason,
      },
      ...(input.correlationId === undefined ? {} : { correlationId: input.correlationId }),
    });
    return true;
  } catch (cause) {
    await recordRevokeFailure(ctx, input, credential, cause);
    return false;
  }
}

async function recordRevokeFailure(
  ctx: DomainContext,
  input: { actor: Actor; reason: string; correlationId?: string },
  credential: StoredGitCredential | null,
  cause: unknown,
): Promise<void> {
  await record(ctx, {
    actor: input.actor,
    action: 'revoke_git_credential',
    resource: credential === null ? null : { kind: 'app', id: credential.appId },
    outcome: 'error',
    reason: cause instanceof Error ? cause.message : String(cause),
    detail: {
      ...(credential === null ? {} : { credentialId: credential.id }),
      reason: input.reason,
    },
    ...(input.correlationId === undefined ? {} : { correlationId: input.correlationId }),
  }).catch(() => undefined);
}

/* -------------------------------------------------------------------------- */
/* Tag beim Live-Gang                                                          */
/* -------------------------------------------------------------------------- */

/** Was als Tag taugt: eine Version mit `v` davor, ohne Leerzeichen und `..`. */
const RELEASE_TAG = /^v[0-9A-Za-z][0-9A-Za-z.+_-]{0,99}$/;

export function releaseTagFor(version: string): string {
  return version.startsWith('v') ? version : `v${version}`;
}

/**
 * Setzt `v<version>` auf den SHA der Version, die gerade live gegangen ist.
 * Wirft nie: Der Deploy ist schon live und bleibt es. Jeder Ausgang steht im
 * Audit-Log, der Fehler mit `error`.
 */
export async function tagLiveRelease(
  ctx: DomainContext,
  input: { actor: Actor; app: App; deployment: Deployment; correlationId?: string },
): Promise<'tagged' | 'skipped' | 'failed'> {
  const tag = releaseTagFor(input.deployment.version);
  const base = {
    actor: input.actor,
    action: 'tag_release',
    resource: { kind: 'app' as const, id: input.app.id },
    ...(input.correlationId === undefined ? {} : { correlationId: input.correlationId }),
  };
  const detail = { deploymentId: input.deployment.id, tag, gitSha: input.deployment.gitSha };
  try {
    if (!RELEASE_TAG.test(tag) || tag.includes('..')) {
      throw new Error(`"${tag}" is not a valid tag name`);
    }
    const result = await ctx.repositories.tagRelease({
      gitUrl: input.app.source.git,
      gitSha: input.deployment.gitSha,
      tag,
    });
    await record(ctx, {
      ...base,
      outcome: 'allowed',
      detail: {
        ...detail,
        state: result.state,
        ...(result.state === 'skipped' ? { reason: result.reason } : {}),
      },
    });
    return result.state;
  } catch (cause) {
    await record(ctx, {
      ...base,
      outcome: 'error',
      reason: `the deploy stays live, but tag ${tag} could not be set: ${
        cause instanceof Error ? cause.message : String(cause)
      }`,
      detail,
    }).catch(() => undefined);
    return 'failed';
  }
}

async function resolveApp(ctx: DomainContext, appIdOrName: string): Promise<App> {
  const app = (await ctx.apps.findById(appIdOrName)) ?? (await ctx.apps.findByName(appIdOrName));
  if (app === null) throw new NotFoundError(`App "${appIdOrName}" does not exist`);
  return app;
}
