import { headers } from 'next/headers';
import { getUser, type GetUserOptions, type PlatformUser } from './gateway.js';
import { readShell, type ReadShellOptions, type ShellAppInfo, type ShellData } from './shell.js';

/**
 * Anbindung an Next.js (App Router), als eigener Unterpfad
 * `@openapps/sdk/next` (ADR 0019). Der Kern des SDK bleibt frei von Next:
 * Nur wer diesen Pfad importiert, braucht `next` (optionale peerDependency).
 *
 * Nur in Server-Komponenten (etwa `src/app/layout.tsx`) aufrufen. In einer
 * Client-Komponente bricht schon der Build ab, weil `next/headers` dort
 * nicht geht — so gelangt das Secret der App nie in den Browser.
 */

export {
  APP_BASE_PATH_ENV,
  appBasePath,
  readShell,
  type ReadShellOptions,
  type ShellAppInfo,
  type ShellData,
  type ShellPlatformAppData,
  type ShellPlatformData,
  type ShellUserData,
} from './shell.js';

/**
 * Die Daten der gemeinsamen Leiste fuer die laufende Anfrage:
 *
 * ```tsx
 * import manifest from '../../app.json';
 * const shell = await loadShell(manifest);
 * ```
 *
 * Wirft wegen ungueltiger Header nie (siehe `readShell`): ohne gueltige
 * Identitaet das Skelett, ohne gueltige Navigation nur diese App.
 *
 * `headers()` steht absichtlich nicht in einem try/catch: Next meldet ueber
 * einen Fehler aus `headers()`, dass die Seite dynamisch gerendert werden
 * muss. Wer ihn faengt, bekommt eine statisch gebaute Seite ohne Nutzer.
 */
export async function loadShell(
  app: ShellAppInfo,
  options: ReadShellOptions = {},
): Promise<ShellData> {
  const requestHeaders = await headers();
  return readShell(requestHeaders, app, options);
}

/**
 * Die angemeldete Person der laufenden Anfrage, mit gepruefter
 * Gateway-Signatur. Jede Seite und jeder Daten-Loader ruft sie **vor** der
 * ersten Abfrage auf, ausserhalb des try/catch, der den Fehlerzustand
 * setzt:
 *
 * ```tsx
 * export default async function ItemsPage() {
 *   await requireUser();
 *   let items: Item[] = [];
 *   try { items = await listItems(); } catch { failed = true; }
 * }
 * ```
 *
 * Warum jede Seite: Die Forward-Auth entscheidet am Gateway, aber ein
 * Container im selben Netz erreicht die App auch ohne Gateway. Ohne diese
 * Pruefung liefert ihm jede Seite ihre Daten aus. `loadShell` reicht dafuer
 * nicht — es wirft absichtlich nie, weil die Leiste nur Anzeige ist.
 *
 * Kein anonymer Nutzer, kein Fallback: Ohne gueltige Signatur wirft die
 * Funktion `UntrustedRequestError` (`status` 401), bei fehlender
 * Konfiguration `SdkConfigurationError` (500). Next rendert dann die
 * Fehlerseite der App ohne Daten; den Fehler nicht fangen.
 *
 * Wie `loadShell` steht `headers()` nicht in einem try/catch (siehe dort).
 */
export async function requireUser(options: GetUserOptions = {}): Promise<PlatformUser> {
  const requestHeaders = await headers();
  return getUser(requestHeaders, options);
}

export type { GetUserOptions, PlatformUser } from './gateway.js';
export { SdkConfigurationError, UntrustedRequestError } from './errors.js';
