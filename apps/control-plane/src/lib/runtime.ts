/**
 * Hier wird die Domaene zusammengesteckt — und nur hier. Die Route-Handler
 * bekommen einen fertigen `DomainContext` und wissen nicht, was dahinter
 * steckt: Postgres, Coolify, echte Scanner.
 */

import { createConfiguredBackend } from '../adapters/coolify';
import { modelSetupFromEnv } from '../adapters/models';
import { createConfiguredRepositoryBackend } from '../adapters/github';
import {
  createLokalBackend,
  createLokalRepositoryBackend,
  lokalConfigFromEnv,
} from '../adapters/lokal';
import { systemClock, uuidIds, type DomainContext, type GatewaySettings } from '../domain';
import { createDefaultPipeline } from '../domain/review-gate';
import {
  createAgentIdentityRepository,
  createAgentProfileRepository,
  createAgentRunRepository,
  createGroupMembershipRepository,
  createGroupRepository,
  createAppRepository,
  createGitCredentialRepository,
  createAuditRepository,
  createDeploymentRepository,
  createEventRepository,
  createGrantRepository,
  createModelUsageRepository,
  createPgProvisioner,
  createRefRepository,
  createTeamMemoryStore,
  createUserDirectory,
  getPool,
} from '../infra/pg';
import { createAlarmSink } from '../infra/alarms';
import { createFileGatewayConfigStore } from '../infra/gateway-config-store';
import { createScannerAvailability, gitleaksScanner, semgrepScanner } from '../infra/scanners';
import { setSessionReaderFactory } from './actor';
import { getAuth } from './auth';
import { readEnv, type ControlPlaneEnv } from './env';
import { createBetterAuthSessionReader } from './session';

/**
 * Die Werte, mit denen die Gateway-Konfiguration erzeugt wird — aus der Env,
 * an einer Stelle. Sie gehen in zwei Richtungen in dieselbe Rechnung: ins
 * Review-Gate vor dem Deploy und in die veroeffentlichte Datei danach.
 */
function gatewaySettingsFromEnv(env: ControlPlaneEnv): GatewaySettings {
  return {
    forwardAuthAddress: env.forwardAuthAddress,
    denyBackendUrl: env.denyBackendUrl,
    entryPoint: env.gatewayEntryPoint,
    certResolver: env.gatewayCertResolver,
    controlPlane: { host: env.controlPlaneHost, url: env.controlPlaneUrl },
  };
}

let context: DomainContext | undefined;

export function domainContext(): DomainContext {
  if (context !== undefined) return context;

  const env = readEnv();
  const pool = getPool();
  // Einmal gelesen, zweimal gebraucht: im Review-Gate vor dem Deploy
  // (erzeugen und lesen) und in `requestDeploy` danach (schreiben und
  // vergleichen). Zwei Quellen waeren zwei Konfigurationen.
  const gatewaySettings = gatewaySettingsFromEnv(env);
  // Lokaler Betrieb ohne Coolify und GitHub (infra/lokal, ADR 0011). Nur auf
  // ausdruecklichen Wunsch; jeder andere Wert ist ein Fehler, kein Default.
  const backendKind = process.env.OPENAPPS_BACKEND ?? 'coolify';
  if (backendKind !== 'coolify' && backendKind !== 'lokal') {
    throw new Error(`OPENAPPS_BACKEND="${backendKind}": allowed values are coolify and lokal`);
  }
  const lokal = backendKind === 'lokal' ? lokalConfigFromEnv() : null;

  context = {
    apps: createAppRepository(pool),
    deployments: createDeploymentRepository(pool),
    grants: createGrantRepository(pool),
    groups: createGroupRepository(pool),
    audit: createAuditRepository(pool),
    agents: createAgentIdentityRepository(pool),
    clock: systemClock,
    ids: uuidIds,
    backend: lokal === null ? createConfiguredBackend() : createLokalBackend(lokal),
    gatewayConfig: createFileGatewayConfigStore({ directory: env.gatewayDynamicDir }),
    gatewaySettings,
    // Ohne GitHub-Env kein Startfehler mehr (ADR 0026, 2): Der Anschluss sagt
    // dann „code storage is not connected“, und nur Anlegen und Deployen
    // scheitern.
    repositories:
      lokal === null ? createConfiguredRepositoryBackend() : createLokalRepositoryBackend(lokal),
    gitCredentials: createGitCredentialRepository(pool),
    scanners: createScannerAvailability({
      gitleaks: env.gitleaksBinary,
      semgrep: env.semgrepBinary,
    }),
    reviewGate: createDefaultPipeline({
      gitleaks: gitleaksScanner(env.gitleaksBinary),
      semgrep: semgrepScanner(env.semgrepBinary),
      // Der Konfigurations-Lint vor dem Deploy. Nicht optional: ohne ihn
      // blockiert das Gate, statt einen Deploy ohne Gateway-Pruefung
      // durchzulassen.
      gatewaySettings,
      gatewayNetwork: env.gatewayNetwork,
      // UI-Linter-Regeln liefert der UI-Agent; bis dahin wird der Schritt
      // uebersprungen und blockiert nicht.
      // Claude-Report wird nachgezogen; das Gate bleibt ohne ihn gueltig.
    }),
    provisioner: createPgProvisioner(pool, {
      // Keine `options=`- und keine `search_path`-Angabe in der URL: das SDK
      // weist eine solche DSN ab (`assertAppConnectionString`) und setzt den
      // search_path selbst aus `DATABASE_SCHEMA`.
      appDsnTemplate: ({ role, password }) =>
        `postgres://${role}:${encodeURIComponent(password)}@${env.appDatabaseHost}`,
    }),
    authMasterSecret: env.authMasterSecret,
    alarms: createAlarmSink(),
    events: createEventRepository(pool),
    users: createUserDirectory(pool),
    refs: createRefRepository(pool),
    // Modelle nur aus der Env (ADR 0024). Ohne Konfiguration steht hier kein
    // Chat- und kein Embedding-Modell, und jede Funktion dafuer antwortet
    // `not_configured`. Gelesen einmal je Prozess: Ein neuer Schluessel
    // braucht einen Neustart.
    models: modelSetupFromEnv(),
    modelUsage: createModelUsageRepository(pool),
    agentProfiles: createAgentProfileRepository(pool),
    agentRuns: createAgentRunRepository(pool),
    memories: createTeamMemoryStore(pool),
    ...(env.appsDomain === undefined ? {} : { appsDomain: env.appsDomain }),
  };

  return context;
}

/**
 * Die echte Verdrahtung: Better Auth fuer die Session, die Datenbank fuer die
 * Gruppen. Registriert wird nur der **Weg** dorthin, nicht die Instanz — sie
 * entsteht beim ersten Aufruf, der eine Session braucht. Fehlt dann eine
 * Auth-Variable, wirft `readAuthEnv`; bis dahin gilt Default-Deny.
 *
 * Steht hier und nicht in `actor.ts`, damit die Tests ohne Auth laufen: sie
 * importieren `runtime.ts` nicht und bleiben bei `denyAllSessions`.
 */
setSessionReaderFactory(() =>
  createBetterAuthSessionReader({
    auth: getAuth(),
    groups: createGroupMembershipRepository(getPool()),
  }),
);

/** Fuer Tests und Skripte: einen eigenen Kontext einsetzen. */
export function setDomainContext(replacement: DomainContext | undefined): void {
  context = replacement;
}
