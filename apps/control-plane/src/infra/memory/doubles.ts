/**
 * Test- und Entwicklungs-Doubles fuer die Anschluesse, hinter denen echte
 * Infrastruktur steht. Sie tun nichts, merken sich aber, was von ihnen verlangt
 * wurde — damit ein Test belegen kann, dass die Domaene sie ueberhaupt ruft.
 */

import type {
  AlarmSink,
  BackendDeployResult,
  BackendStatus,
  CreatedRepository,
  DeploymentBackend,
  AppGatewayFacts,
  AppGatewayFactsReading,
  GatewayConfigStore,
  GatewayConfigVerification,
  NewRepositorySpec,
  ReleaseTagRequest,
  RepositoryCheckout,
  RepositoryCheckoutRequest,
  PlatformAlarm,
  RepositoryBackend,
  SchemaProvisioner,
  ChatRequest,
  ChatResponse,
  EmbedRequest,
  ModelLimits,
  ModelProvider,
  ModelProviderKind,
  ModelSetup,
} from '../../domain/ports';
import type { GatewayDynamicConfig } from '../../domain/gateway-config';
import { MissingDatabaseExtensionError } from '../../domain/errors';
import type { ScannerOutput, ScannerProcess } from '../../domain/review-gate/types';

export interface RecordingBackend extends DeploymentBackend {
  readonly calls: readonly { method: string; args: readonly unknown[] }[];
}

export interface RecordingBackendOptions {
  readonly deployOk?: boolean;
  readonly rollbackOk?: boolean;
  /**
   * Was `readAppGatewayFacts` liefert. Default ist der gute Fall nach
   * ADR 0008: keine Labels, kein Host-Port, keine Domain. `'unreachable'`
   * steht fuer „wir wissen nichts".
   */
  readonly appGatewayFacts?: Partial<AppGatewayFacts> | 'unreachable';
  /** Soll das Nachziehen der Env scheitern? */
  readonly mergeEnvFailsWith?: string;
}

/** Der gute Fall: Coolify hat der App keinen eigenen Weg nach innen gegeben. */
export const NO_OWN_ROUTER: AppGatewayFacts = { labels: {}, portsMappings: '', domains: '' };

export function createRecordingBackend(options?: RecordingBackendOptions): RecordingBackend {
  const calls: { method: string; args: readonly unknown[] }[] = [];
  const deployOk = options?.deployOk ?? true;
  const rollbackOk = options?.rollbackOk ?? true;
  const note = (method: string, ...args: unknown[]): void => {
    calls.push({ method, args });
  };

  return {
    calls,
    async createApp(spec) {
      note('createApp', spec);
      return { backendRef: `ref-${spec.appName}` };
    },
    async setEnv(ref, env) {
      note('setEnv', ref, Object.keys(env));
    },
    async mergeEnv(ref, env) {
      note('mergeEnv', ref, Object.keys(env));
      if (options?.mergeEnvFailsWith !== undefined) throw new Error(options.mergeEnvFailsWith);
    },
    async deploy(request): Promise<BackendDeployResult> {
      note('deploy', request);
      return { backendRef: request.backendRef, ok: deployOk };
    },
    async status(ref): Promise<BackendStatus> {
      note('status', ref);
      return 'running';
    },
    async rollback(ref, gitSha): Promise<BackendDeployResult> {
      note('rollback', ref, gitSha);
      return { backendRef: ref, ok: rollbackOk };
    },
    async readAppGatewayFacts(ref): Promise<AppGatewayFactsReading> {
      note('readAppGatewayFacts', ref);
      const override = options?.appGatewayFacts;
      if (override === 'unreachable') {
        return { state: 'unreachable', reason: 'backend deliberately unreachable in the test' };
      }
      return { state: 'read', facts: { ...NO_OWN_ROUTER, ...(override ?? {}) } };
    },
  };
}

export interface RecordingAlarmSink extends AlarmSink {
  readonly raised: readonly PlatformAlarm[];
  readonly cleared: readonly { kind: string; subject: string }[];
  /** Die offenen Alarme — erhoben und nicht wieder aufgehoben. */
  open(): readonly PlatformAlarm[];
}

/** Merkt sich Alarme, statt sie ins Log zu schreiben. */
export function createRecordingAlarmSink(): RecordingAlarmSink {
  const raised: PlatformAlarm[] = [];
  const cleared: { kind: string; subject: string }[] = [];
  const key = (kind: string, subject: string): string => `${kind}\u0000${subject}`;
  const openAlarms = new Map<string, PlatformAlarm>();

  return {
    raised,
    cleared,
    open: () => [...openAlarms.values()],
    raise(alarm) {
      raised.push(alarm);
      openAlarms.set(key(alarm.kind, alarm.subject), alarm);
    },
    clear(kind, subject) {
      cleared.push({ kind, subject });
      openAlarms.delete(key(kind, subject));
    },
  };
}

export interface RecordingProvisioner extends SchemaProvisioner {
  /** Was in Postgres wirklich freigegeben waere: `<rolle>@<schema>.<objekt>`. */
  readonly selectGrants: ReadonlySet<string>;
  readonly provisioned: readonly string[];
  /** Rollen mit USAGE auf `extensions` (ADR 0025). */
  readonly extensionUsage: ReadonlySet<string>;
  /** Erweiterungen, die im Schema `extensions` lagen. Default: `vector`. */
  readonly installedExtensions: Set<string>;
}

export function createRecordingProvisioner(): RecordingProvisioner {
  const selectGrants = new Set<string>();
  const provisioned: string[] = [];
  const extensionUsage = new Set<string>();
  const installedExtensions = new Set<string>(['vector']);
  const key = (i: { grantee: string; schemaName: string; objectName: string }): string =>
    `${i.grantee}@${i.schemaName}.${i.objectName}`;

  return {
    selectGrants,
    provisioned,
    extensionUsage,
    installedExtensions,
    async syncExtensions({ dbRole, extensions }) {
      // Wie Migration 0025: erst pruefen, dann erteilen oder entziehen.
      for (const extension of extensions) {
        if (!installedExtensions.has(extension)) {
          throw new MissingDatabaseExtensionError(extension);
        }
      }
      if (extensions.length > 0) extensionUsage.add(dbRole);
      else extensionUsage.delete(dbRole);
    },
    async provision({ schemaName, dbRole }) {
      provisioned.push(`${dbRole}@${schemaName}`);
      return { dsn: `postgres://${dbRole}@localhost/openapps?schema=${schemaName}` };
    },
    async grantSelect(input) {
      selectGrants.add(key(input));
    },
    async revokeSelect(input) {
      selectGrants.delete(key(input));
    },
  };
}

export interface RecordingRepositoryBackend extends RepositoryBackend {
  readonly created: readonly NewRepositorySpec[];
  /** Jeder ausgestellte Schreibzugang, mit Repo und Token (nur im Test sichtbar). */
  readonly issued: readonly { readonly gitUrl: string; readonly token: string }[];
  /** Jedes widerrufene Token, in Reihenfolge. */
  readonly revokedTokens: readonly string[];
  /** Jeder gesetzte Tag. */
  readonly tags: readonly ReleaseTagRequest[];
  /** Jeder geholte Commit, in Reihenfolge. */
  readonly checkouts: readonly RepositoryCheckoutRequest[];
  /** Verzeichnisse, die wieder weggeraeumt wurden. */
  readonly disposed: readonly string[];
}

/**
 * Legt kein Repo an, merkt sich aber, dass es gefragt wurde — und kann auf
 * Verlangen scheitern. Damit laesst sich pruefen, dass `create_app` nichts
 * registriert, wenn das Repo nicht entsteht.
 */
export function createRecordingRepositoryBackend(options?: {
  failWith?: string;
  failCheckoutWith?: string;
  /** Soll das Setzen eines Tags scheitern? */
  failTagWith?: string;
  /** Soll das Widerrufen beim Anbieter scheitern? */
  failRevokeWith?: string;
  /** Zustand des Schreibzugangs. Default: eingerichtet. */
  writeAccess?: 'done' | 'missing' | 'optional';
}): RecordingRepositoryBackend {
  const created: NewRepositorySpec[] = [];
  const checkouts: RepositoryCheckoutRequest[] = [];
  const disposed: string[] = [];
  const issued: { gitUrl: string; token: string }[] = [];
  const revokedTokens: string[] = [];
  const tags: ReleaseTagRequest[] = [];
  let counter = 0;
  return {
    created,
    checkouts,
    disposed,
    issued,
    revokedTokens,
    tags,
    setup() {
      return {
        connected: true,
        storageDetail: 'test storage',
        writeAccess: options?.writeAccess ?? 'done',
        writeAccessDetail: 'test write access',
      };
    },
    async issueWriteAccess(gitUrl) {
      counter += 1;
      // Sichtbar ein Testwert; kein Muster, das ein Scanner fuer echt haelt.
      const token = `test-git-token-${String(counter)}`;
      issued.push({ gitUrl, token });
      return { username: 'x-test', token, expiresAt: new Date(Date.now() + 60 * 60_000) };
    },
    async revokeWriteAccess(token) {
      if (options?.failRevokeWith !== undefined) throw new Error(options.failRevokeWith);
      revokedTokens.push(token);
    },
    async tagRelease(request) {
      if (options?.failTagWith !== undefined) throw new Error(options.failTagWith);
      tags.push(request);
      return { state: 'tagged' };
    },
    async checkout(request): Promise<RepositoryCheckout> {
      if (options?.failCheckoutWith !== undefined) {
        throw new Error(options.failCheckoutWith);
      }
      checkouts.push(request);
      // Kein echtes Verzeichnis: Die Scanner sind in diesen Tests ebenfalls
      // Doubles und lesen nichts von der Platte.
      const dir = `/checkout.test/${request.gitSha}`;
      return {
        dir,
        async dispose() {
          disposed.push(dir);
        },
      };
    },
    async createFromTemplate(spec): Promise<CreatedRepository> {
      if (options?.failWith !== undefined) {
        throw new Error(options.failWith);
      }
      created.push(spec);
      return {
        gitUrl: `https://git.test/openapps/${spec.appName}.git`,
        tag: 'v0.0.0',
        webUrl: `https://git.test/openapps/${spec.appName}`,
      };
    },
  };
}

/** Ein Scanner, der eine feste Ausgabe liefert. Fuer Tests des Review-Gates. */
export function createFixedScanner(output: ScannerOutput): ScannerProcess {
  return {
    async run() {
      return output;
    },
  };
}

/** Ein Scanner, der sauber meldet: nichts gefunden. */
export function createCleanScanner(shape: 'gitleaks' | 'semgrep'): ScannerProcess {
  return createFixedScanner({
    exitCode: 0,
    stdout: shape === 'gitleaks' ? '[]' : '{"results": [], "errors": []}',
  });
}

/** Ein Scanner, der scheitert — damit ein Test "faellt zu" belegen kann. */
export function createBrokenScanner(): ScannerProcess {
  return createFixedScanner({ exitCode: 2, stdout: '', stderr: 'scanner not installed' });
}

/* -------------------------------------------------------------------------- */
/* Die Gateway-Konfiguration                                                   */
/* -------------------------------------------------------------------------- */

export interface RecordingGatewayConfigStore extends GatewayConfigStore {
  /** Jede veroeffentlichte Fassung, in der Reihenfolge der Aufrufe. */
  readonly published: readonly GatewayDynamicConfig[];
  /** Die letzte veroeffentlichte Fassung, oder `undefined`. */
  last(): GatewayDynamicConfig | undefined;
}

export interface RecordingGatewayConfigStoreOptions {
  /**
   * Was `verify` sagt. Default: Es stimmt, was veroeffentlicht wurde — dann
   * prueft der Test die Domaenenlogik und nicht den Vergleich.
   */
  readonly verification?: GatewayConfigVerification;
  /** Soll `publish` scheitern? Fuer den Fall „Datei nicht schreibbar". */
  readonly publishFailsWith?: string;
}

/**
 * Merkt sich die veroeffentlichte Konfiguration, statt sie zu schreiben. Damit
 * kann ein Test die **ganze** Ausgabe des Generators durchgehen, so wie sie im
 * Betrieb entsteht.
 */
export function createRecordingGatewayConfigStore(
  options: RecordingGatewayConfigStoreOptions = {},
): RecordingGatewayConfigStore {
  const published: GatewayDynamicConfig[] = [];
  return {
    published,
    last: () => published[published.length - 1],
    async publish(config) {
      if (options.publishFailsWith !== undefined) {
        throw new Error(options.publishFailsWith);
      }
      published.push(config);
    },
    async verify(config): Promise<GatewayConfigVerification> {
      if (options.verification !== undefined) return options.verification;
      const last = published[published.length - 1];
      if (last === undefined) {
        return { state: 'mismatch', problems: ['no configuration was ever published'] };
      }
      // Strukturell und nicht als Referenz: `gatewayConfigFor` erzeugt die
      // Konfiguration vor und nach dem Deploy neu, und zwei gleiche
      // Konfigurationen sind zwei verschiedene Objekte.
      return JSON.stringify(last) === JSON.stringify(config)
        ? { state: 'match' }
        : { state: 'mismatch', problems: ['the published version is a different one'] };
    },
  };
}

/* -------------------------------------------------------------------------- */
/* Modell-Anbieter (ADR 0024)                                                  */
/* -------------------------------------------------------------------------- */

export interface ScriptedModelProvider extends ModelProvider {
  /** Jede Anfrage, wie der Anbieter sie bekam. */
  readonly chats: ChatRequest[];
  readonly embeds: EmbedRequest[];
}

/**
 * Ein Anbieter mit festen Antworten, fuer Tests ohne Netz. Fehlen weitere
 * Antworten, antwortet er mit „done“ ohne Tool-Aufruf.
 */
export function createScriptedModelProvider(options?: {
  readonly kind?: ModelProviderKind;
  readonly local?: boolean;
  readonly replies?: readonly Partial<ChatResponse>[];
  readonly usage?: { readonly inputTokens: number; readonly outputTokens: number };
}): ScriptedModelProvider {
  const chats: ChatRequest[] = [];
  const embeds: EmbedRequest[] = [];
  const replies = [...(options?.replies ?? [])];
  const usage = options?.usage ?? { inputTokens: 10, outputTokens: 5 };
  return {
    kind: options?.kind ?? 'anthropic',
    local: options?.local ?? false,
    chats,
    embeds,
    async chat(request) {
      chats.push(request);
      const next = replies.shift() ?? {};
      return {
        text: next.text ?? 'done',
        toolCalls: next.toolCalls ?? [],
        stopReason: next.stopReason ?? ((next.toolCalls ?? []).length > 0 ? 'tool_use' : 'end'),
        usage: next.usage ?? usage,
      };
    },
    async embed(request) {
      embeds.push(request);
      return {
        vectors: request.texts.map((text) => [text.length, 1, 0]),
        usage: { inputTokens: request.texts.length * 3, outputTokens: 0 },
      };
    },
  };
}

/** Ein `ModelSetup` mit diesem Anbieter fuer Chat und Embeddings. */
export function scriptedModelSetup(
  provider: ModelProvider,
  options?: { readonly limits?: Partial<ModelLimits>; readonly localOnlyApps?: readonly string[] },
): ModelSetup {
  return {
    chat: { provider, model: 'test-chat-model' },
    embedding: { provider, model: 'test-embedding-model', dimensions: null },
    limits: {
      dailyTokens: options?.limits?.dailyTokens ?? 1_000_000,
      dailyTokensPerSubject: options?.limits?.dailyTokensPerSubject ?? 200_000,
    },
    localOnlyApps: options?.localOnlyApps ?? [],
    problems: [],
  };
}
