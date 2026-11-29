/**
 * Lebenszeichen für Traefik und den Startup-Check.
 *
 * Bewusst **ohne** Datenbank und ohne Abhängigkeiten: Dieser Pfad steht in der
 * öffentlichen Allowlist der Forward-Auth (Spec 1.3), wird also ohne Session
 * beantwortet. Er sagt genau zwei Dinge — der Prozess läuft, und ob ein Alarm
 * offen ist — und verrät nichts darüber, welche Apps es gibt, welcher Alarm
 * es ist oder wie die Modelle eingerichtet sind. Die Einzelheiten stehen im
 * Server-Log, nicht in der Antwort. Eine Prüfung, die die Datenbank anfasst,
 * wäre ein ungeprüfter Pfad in die Datenbank.
 */
import { modelSetupFromEnv } from '../../adapters/models';
import { modelStatus } from '../../domain/models';
import { platformAlarms } from '../../infra/alarms';
import { gatewayAlarm } from '../../infra/gateway-guard';

export const dynamic = 'force-dynamic';

/**
 * Was zuletzt ins Log ging. Der Healthcheck laeuft alle paar Sekunden; ohne
 * diese Bremse stuende derselbe Befund tausendfach im Log. Ein neuer oder
 * veraenderter Befund wird sofort geschrieben.
 */
let lastLogged = '';

export function GET(): Response {
  // Der Alarm des Startup-Checks wird hier sichtbar, aber der Status bleibt
  // 200. Ein 503 waere hier die falsche Reaktion: Es ist der Orchestrator, der
  // einen roten Healthcheck beantwortet, indem er den Container neu startet —
  // und eine nicht antwortende Control Plane sperrt ueber die Forward-Auth
  // jede Domain, auch den Login, ueber den die Konfiguration repariert wird
  // (Nachweis Fall 7). Begruendung ausfuehrlich bei `runGatewayStartupCheck`.
  const problems = gatewayAlarm();
  // Dazu die Befunde des Konfigurations-Lints nach dem Deploy (eine Zeile je App).
  // Auch sie bleiben ein 200: Der Grund steht bei `createAlarmSink`.
  const alarms = platformAlarms();

  // Modelle (ADR 0024 A): ein Hinweis, nie ein Fehler, nie ein Wert. Nur noch
  // im Log, nicht in der oeffentlichen Antwort.
  const models = modelStatus({ models: modelSetupFromEnv() });

  const details = [
    `models: chat ${models.chat}, embedding ${models.embedding}`,
    ...models.problems.map((problem) => `models: NOTE ${problem}`),
    ...(problems === undefined ? [] : [`gateway: ALARM ${problems.join(' | ')}`]),
    ...alarms.map((alarm) => `${alarm.kind} ${alarm.subject}: ALARM ${alarm.problems.join(' | ')}`),
  ];
  const alarming = problems !== undefined || alarms.length > 0;
  logOnChange(details, alarming);

  return new Response(alarming ? 'ok\nalarm\n' : 'ok\n', {
    status: 200,
    headers: {
      'content-type': 'text/plain; charset=utf-8',
      'cache-control': 'no-store',
      ...(alarming ? { 'x-openapps-gateway': 'alarm' } : {}),
    },
  });
}

function logOnChange(details: readonly string[], alarming: boolean): void {
  const text = details.join('\n');
  if (text === lastLogged) return;
  lastLogged = text;
  if (alarming) console.error(`[healthz]\n${text}`);
  else console.info(`[healthz]\n${text}`);
}
