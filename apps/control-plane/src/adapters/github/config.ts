/**
 * Konfiguration des GitHub-Adapters. Alles aus Env, nichts im Code.
 *
 * Dieser Ordner ist der einzige Ort im Repo, an dem „GitHub" vorkommen darf.
 * Die Domaene kennt nur `RepositoryBackend`.
 *
 * Seit ADR 0026 ist die Env nicht mehr Pflicht: Fehlt etwas, liefert
 * `readGitHubEnv` keine Konfiguration und sagt, welche Variablen fehlen —
 * nie ihre Werte. Die Control Plane startet dann ohne Code-Ablage.
 */

import { createPrivateKey, type KeyObject } from 'node:crypto';

/**
 * Die GitHub App der Organisation, aus der Agents kurzlebige Schreibzugaenge
 * bekommen (ADR 0026, 5). Ohne sie gibt es keinen Push ueber die Plattform;
 * alles andere geht.
 */
export interface GitHubAppConfig {
  readonly appId: string;
  readonly installationId: string;
  readonly privateKey: KeyObject;
}

export interface GitHubConfig {
  readonly apiBaseUrl: string;
  /**
   * Host der Git-URLs dieser Ablage, etwa `github.com`. Eine URL auf einem
   * anderen Host weist der Adapter ab, bevor etwas das Netz sieht. Fehlt der
   * Wert, gilt `github.com`.
   */
  readonly gitHost?: string;
  /**
   * Token mit Schreibrecht auf die Organisation. Welcher Typ und welcher
   * Umfang: siehe README. Der Adapter prueft den Umfang nicht — er meldet,
   * was GitHub antwortet.
   */
  readonly token: string;
  /** Organisation, in der die App-Repos entstehen. */
  readonly owner: string;
  /** Template-Repo, aus dem kopiert wird: `owner/name`. */
  readonly templateRepo: string;
  /** Neue Repos sind privat, solange nichts anderes gesagt ist. */
  readonly private: boolean;
  /** Tag, auf dem ein frisches Repo steht. */
  readonly initialTag: string;
  readonly requestTimeoutMs: number;
  /** Zeitgrenze fuer das Holen eines Commits (Review-Gate). */
  readonly checkoutTimeoutMs: number;
  /** Obergrenze fuer das Archiv eines Commits. Ein App-Repo ist klein. */
  readonly checkoutMaxBytes: number;
  /** Fehlt sie, stellt der Adapter keine Schreibzugaenge aus. */
  readonly app?: GitHubAppConfig;
}

export const STORAGE_VARIABLES = ['GITHUB_TOKEN', 'GITHUB_OWNER', 'GITHUB_TEMPLATE_REPO'] as const;
export const APP_VARIABLES = [
  'GITHUB_APP_ID',
  'GITHUB_APP_INSTALLATION_ID',
  'GITHUB_APP_PRIVATE_KEY',
] as const;

/** Die Env als einfache Liste; `process.env` passt, ein Objekt in Tests auch. */
export type GitHubEnv = Readonly<Record<string, string | undefined>>;

export interface GitHubEnvReading {
  /** `null`, wenn eine der Ablage-Variablen fehlt. */
  readonly config: GitHubConfig | null;
  readonly missingStorage: readonly string[];
  readonly missingApp: readonly string[];
  /** Ein Satz, wenn die App-Variablen da sind, aber nicht taugen. Ohne Wert. */
  readonly appProblem: string | null;
}

export function readGitHubEnv(env: GitHubEnv = process.env): GitHubEnvReading {
  const missingStorage = STORAGE_VARIABLES.filter((key) => !present(env, key));
  const missingApp = APP_VARIABLES.filter((key) => !present(env, key));

  let app: GitHubAppConfig | undefined;
  let appProblem: string | null = null;
  if (missingApp.length === 0) {
    const appId = (env.GITHUB_APP_ID ?? '').trim();
    const installationId = (env.GITHUB_APP_INSTALLATION_ID ?? '').trim();
    if (!/^\d{1,20}$/.test(appId) || !/^\d{1,20}$/.test(installationId)) {
      appProblem = 'GITHUB_APP_ID and GITHUB_APP_INSTALLATION_ID must be numbers.';
    } else {
      try {
        app = {
          appId,
          installationId,
          privateKey: createPrivateKey(pemFrom(env.GITHUB_APP_PRIVATE_KEY ?? '')),
        };
      } catch {
        // Nur der Name, nie der Inhalt: auch ein kaputter Schluessel ist einer.
        appProblem = 'GITHUB_APP_PRIVATE_KEY is not a readable PEM private key.';
      }
    }
  }

  if (missingStorage.length > 0) {
    return { config: null, missingStorage, missingApp, appProblem };
  }

  const apiBaseUrl = (env.GITHUB_API_BASE_URL ?? 'https://api.github.com').replace(/\/+$/, '');
  return {
    config: {
      apiBaseUrl,
      gitHost: gitHostFor(env.GITHUB_GIT_HOST),
      token: env.GITHUB_TOKEN ?? '',
      owner: env.GITHUB_OWNER ?? '',
      templateRepo: env.GITHUB_TEMPLATE_REPO ?? '',
      private: (env.GITHUB_REPO_PRIVATE ?? 'true') !== 'false',
      initialTag: env.GITHUB_INITIAL_TAG ?? 'v0.0.0',
      requestTimeoutMs: Number(env.GITHUB_TIMEOUT_MS ?? '30000'),
      checkoutTimeoutMs: Number(env.GITHUB_CHECKOUT_TIMEOUT_MS ?? '60000'),
      checkoutMaxBytes: Number(env.GITHUB_CHECKOUT_MAX_BYTES ?? String(100 * 1024 * 1024)),
      ...(app === undefined ? {} : { app }),
    },
    missingStorage,
    missingApp,
    appProblem,
  };
}

/** Wie bisher: wirft, wenn die Ablage-Variablen fehlen. Fuer Skripte und Tests. */
export function gitHubConfigFromEnv(env: GitHubEnv = process.env): GitHubConfig {
  const reading = readGitHubEnv(env);
  if (reading.config === null) {
    throw new Error(`env variable ${reading.missingStorage.join(', ')} is missing`);
  }
  return reading.config;
}

/**
 * Der Git-Host: aus `GITHUB_GIT_HOST`, sonst `github.com`. Absichtlich nicht
 * aus der API-Adresse geraten: Eine Instanz mit GitHub Enterprise setzt den
 * Host ausdruecklich, und bis dahin weist der Adapter fremde Hosts ab.
 */
export function gitHostFor(explicit: string | undefined): string {
  const configured = explicit?.trim().toLowerCase();
  return configured === undefined || configured === '' ? 'github.com' : configured;
}

function present(env: GitHubEnv, key: string): boolean {
  const value = env[key];
  return value !== undefined && value.trim() !== '';
}

/**
 * Ein PEM aus der Env. Coolify und `.env`-Dateien tragen Zeilenumbrueche oft
 * als `\n`; beides wird angenommen.
 */
function pemFrom(value: string): string {
  return value.includes('\\n') ? value.replace(/\\n/g, '\n') : value;
}
