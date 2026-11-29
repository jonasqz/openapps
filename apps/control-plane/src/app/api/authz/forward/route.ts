/**
 * `GET /api/authz/forward` — die Forward-Auth (Spec Abschnitt 1.1).
 *
 * Traefik fragt sie **pro Aufruf**: Darf dieser Nutzer diese App-Domain
 * oeffnen? Das ist die groesste Annahme des Projekts und der Ort, an dem
 * Default-Deny am meisten zaehlt.
 *
 * Die Pruefkette, in dieser Reihenfolge:
 *
 * 1. Host bekannt? Ist es die Control Plane selbst, greift die Pfad-Allowlist
 *    aus Spec 1.3 — sonst entstuende ein Kreis: die Auth-Pruefung braeuchte
 *    eine Auth-Pruefung. Sonst sagt das **erste Pfadsegment**, welche App
 *    gemeint ist (ADR 0007: eine Domain, ein Pfad je App). Kein App-Pfad oder
 *    eine App, die nicht auf diesem Host liegt → 403.
 * 2. Keine Session → 302 auf den Login.
 * 3. Keine Freigabe auf die App → 403. Ist der Pfad ein Tool der App
 *    (`/<app>/api/tools/<tool>`), reicht `read` auf die App nicht: Dann
 *    braucht es `execute` auf `tool:<app>.<tool>`, dieselbe Ressource wie
 *    auf dem Weg ueber den Plattform-MCP. Sonst ruft ein Mensch mit
 *    Leserecht aus dem Browser jedes Tool der App, auch die schreibenden.
 * 4. Sonst 200 mit den fuenf Identitaets-Headern aus Spec 3.1, den zwei
 *    Nav-Headern der gemeinsamen Leiste (ADR 0017) und den zwei Headern der
 *    lesbaren Apps (ADR 0020), notfalls leer.
 *
 * Eine Ausnahme vor Schritt 1b: die Pfade der Plattform auf dem Host der
 * Apps (`/_platform/search`, ADR 0021). Sie gehoeren keiner App, sondern der
 * Control Plane. Ohne Session 401, mit Session 200 **ohne** Identitaets-
 * Header: Die Control Plane liest die Session selbst aus dem Cookie.
 *
 * Das Session-Cookie der Control Plane kommt nie in einer App an: Traefik
 * ersetzt `Cookie` nach dieser Pruefung durch das, was diese Antwort
 * mitgibt (`FORWARD_AUTH_REPLACED_HEADERS` in `domain/gateway-config.ts`).
 * Fuer die Control Plane selbst und `/_platform/…` gibt sie den Cookie
 * zurueck, fuer Apps nie.
 *
 * Ins Audit geht nur der Pfad, nie die Query: Dort koennen Suchbegriffe,
 * Namen oder Tokens stehen.
 *
 * Jede Antwort ausser 2xx heisst „nein". Auch ein Fehler in dieser Route heisst
 * „nein": es gibt keinen Pfad, auf dem ein Ausfall der Control Plane Apps
 * oeffnet. Nichts wird gecacht — ein Widerruf wirkt beim naechsten Aufruf.
 */

import {
  appNameFromPath,
  can,
  canAccessApp,
  gatewayHost,
  PLATFORM_PATH_PREFIX,
  PLATFORM_PATHS,
  identityHeadersForApp,
  navHeadersForApp,
  platformNavFor,
  readableAppsForTarget,
  readableAppsHeadersForApp,
  recordAudit,
  EMPTY_NAV_HEADERS,
  EMPTY_READABLE_APPS_HEADERS,
  type Actor,
} from '../../../../domain';
import { parseToolResourceId } from '../../../../domain/naming';
import { currentUser } from '../../../../lib/actor';
import { readEnv } from '../../../../lib/env';
import { domainContext } from '../../../../lib/runtime';
import type { App } from '../../../../domain/types';

export const dynamic = 'force-dynamic';

/**
 * Pfade der Control Plane, die ohne Session erreichbar sind (Spec 1.3).
 * Sie stehen **im Code**, nicht in der Traefik-Konfiguration: eine
 * Konfigurationszeile kann ein Coolify-Update ueberschreiben, diese Zeile nicht.
 */
const PUBLIC_PREFIXES = [
  '/login',
  '/api/auth/', // Better Auth
  '/api/authz/forward',
  '/healthz',
  '/_next/static/',
  // Der Plattform-MCP (ADR 0009). Ohne Session erreichbar, aber nicht ohne
  // Ausweis: Ein Agent hat keinen Browser und keinen Cookie, er weist sich
  // mit seinem Token aus — und das prueft der MCP bei jedem Aufruf selbst.
  '/mcp',
  // Der Credential Helper des Plugins (ADR 0026, 5). Gleiche Lage wie
  // `/mcp`: kein Cookie, aber ein Agent-Token, das die Route bei jedem
  // Aufruf selbst prueft (`lib/git-http.ts`).
  '/api/git/credentials',
] as const;

export function isPublicControlPlanePath(path: string): boolean {
  const normalized = normalizedPath(path);
  // Im Zweifel nicht oeffentlich: ein Pfad, den wir nicht eindeutig lesen
  // koennen, braucht eine Session.
  if (normalized === null) return false;
  return PUBLIC_PREFIXES.some((prefix) =>
    prefix.endsWith('/')
      ? normalized.startsWith(prefix)
      : normalized === prefix || normalized.startsWith(`${prefix}/`),
  );
}

/**
 * Der Pfad, auf dem die Allowlist entscheidet — oder `null`, wenn er nicht
 * eindeutig ist.
 *
 * Grund: Ein reiner Praefix-Vergleich haelt `/login/../grants` fuer
 * oeffentlich. `X-Forwarded-Uri` kommt so, wie der Client ihn geschickt hat;
 * wir normalisieren nicht nach, sondern lehnen ab. Dasselbe gilt fuer eine
 * zweite Kodierung (`/login/%2e%2e/grants`): einmal dekodieren, dann pruefen.
 */
function normalizedPath(value: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(value);
  } catch {
    return null;
  }
  if (!decoded.startsWith('/') || decoded.includes('\\') || decoded.includes('\u0000')) {
    return null;
  }
  const segments = decoded.split('/');
  if (segments.some((segment) => segment === '.' || segment === '..')) return null;
  return decoded;
}

async function handle(request: Request): Promise<Response> {
  try {
    const ctx = domainContext();
    const env = readEnv();

    // Traefik schickt die Original-Anfrage mit. Ohne Ziel-Host wissen wir
    // nicht, worueber wir entscheiden — also nein.
    const rawHost = request.headers.get('x-forwarded-host') ?? request.headers.get('host');
    if (rawHost === null) {
      return deny('no target domain in the request');
    }
    const host = hostOnly(rawHost);
    const path = request.headers.get('x-forwarded-uri') ?? '/';

    // Schritt 1a: die Control Plane selbst.
    if (host === env.controlPlaneHost) {
      if (isPublicControlPlanePath(pathOnly(path))) {
        return allowWithCookie(request);
      }
      const user = await currentUser(request);
      return user === null
        ? redirectToLogin(env.controlPlaneHost, host, path)
        : allowWithCookie(request);
    }

    // Schritt 1a': die Pfade der Plattform auf dem Host der Apps (ADR 0021).
    if (pathOnly(path).startsWith(PLATFORM_PATH_PREFIX)) {
      return platformPath(request, host, pathOnly(path), env.appsDomain);
    }

    // Schritt 1b: welche App? Unter ADR 0007 tragen alle Apps denselben Host,
    // also entscheidet der Pfad. Ein Pfad ohne App ist nicht „offen", sondern
    // unbekannt — auch `/` auf der gemeinsamen Domain.
    const app = await findAppForPath(pathOnly(path), host);
    if (app === null) {
      return deny(`no app for "${host}${pathOnly(path)}"`);
    }

    // Schritt 2: Session.
    const user = await currentUser(request);
    if (user === null) {
      return redirectToLogin(env.controlPlaneHost, host, path);
    }

    // Schritt 3: Freigabe.
    const actor = { kind: 'user' as const, id: user.userId, groups: user.groups };
    const auditPath = pathOnly(path);
    const allowed = await canAccessApp(ctx, actor, 'read', app);

    await recordAudit(ctx, {
      actor,
      action: 'forward_auth',
      resource: { kind: 'app', id: app.id },
      outcome: allowed ? 'allowed' : 'denied',
      reason: allowed ? null : 'no grant on the app',
      detail: { host, path: auditPath },
    });

    if (!allowed) return deny('no grant on the app');

    // Schritt 3b: ein Tool der App braucht `execute` auf genau dieses Tool.
    const toolPath = toolPathOf(auditPath);
    if (toolPath.kind !== 'none') {
      const toolResourceId =
        toolPath.kind === 'tool' ? toolResourceIdFor(app, toolPath.tool) : null;
      const toolAllowed =
        toolResourceId !== null &&
        (await can(ctx, actor, 'execute', { kind: 'tool', id: toolResourceId }));
      const reason =
        toolResourceId === null ? 'unclear tool path' : toolAllowed ? null : 'no grant on the tool';
      await recordAudit(ctx, {
        actor,
        action: 'forward_auth_tool',
        // Ohne lesbaren Tool-Namen gibt es keine Tool-Ressource; dann steht
        // die App als Ressource, der Pfad im Detail.
        resource:
          toolResourceId === null
            ? { kind: 'app', id: app.id }
            : { kind: 'tool', id: toolResourceId },
        outcome: toolAllowed ? 'allowed' : 'denied',
        reason,
        detail: { host, path: auditPath },
      });
      if (!toolAllowed) return deny(reason ?? 'no grant on the tool');
    }

    // Schritt 4: die fuenf Header, signiert mit dem Secret **dieser** App.
    const identity = {
      userId: user.userId,
      email: user.email,
      groups: user.groups,
      issuedAt: Math.floor(ctx.clock.now().getTime() / 1000),
    };
    const headers = identityHeadersForApp({
      app,
      identity,
      masterSecret: env.authMasterSecret,
    });
    const nav = await navigationHeaders(app, actor, identity, env);
    const readable = await readableHeaders(app, actor, identity, env);
    return new Response(null, { status: 200, headers: { ...headers, ...nav, ...readable } });
  } catch {
    return deny('forward auth cannot decide');
  }
}

/**
 * Die zwei Nav-Header (ADR 0017). Die Navigation ist Anzeige, keine Freigabe:
 * Scheitert sie, gehen beide Header leer raus, und die Entscheidung bleibt
 * ein Ja. Ein Nein an dieser Stelle wuerde eine App sperren, weil die Leiste
 * einer **anderen** App nicht berechnet werden konnte.
 */
async function navigationHeaders(
  app: App,
  actor: Actor,
  identity: { readonly userId: string; readonly issuedAt: number },
  env: { readonly controlPlaneHost: string; readonly authMasterSecret: string },
): Promise<Readonly<Record<string, string>>> {
  try {
    const nav = await platformNavFor(domainContext(), actor, {
      controlPlaneHost: env.controlPlaneHost,
    });
    return navHeadersForApp({ app, identity, masterSecret: env.authMasterSecret, nav });
  } catch (error) {
    console.error('[forward-auth] navigation not computed', error);
    return EMPTY_NAV_HEADERS;
  }
}

/**
 * Die zwei Header der lesbaren Apps (ADR 0020), nur fuer Apps, deren Manifest
 * sie anfordert. Scheitert die Berechnung, gehen beide leer raus und die
 * Entscheidung bleibt ein Ja: Die App zeigt dann nichts aus anderen Apps,
 * also weniger, nie mehr.
 */
async function readableHeaders(
  app: App,
  actor: Actor,
  identity: { readonly userId: string; readonly issuedAt: number },
  env: { readonly authMasterSecret: string },
): Promise<Readonly<Record<string, string>>> {
  try {
    const apps = await readableAppsForTarget(domainContext(), actor, app);
    return readableAppsHeadersForApp({ app, identity, masterSecret: env.authMasterSecret, apps });
  } catch (error) {
    console.error('[forward-auth] readable apps not computed', error);
    return EMPTY_READABLE_APPS_HEADERS;
  }
}

/**
 * Ein Pfad der Plattform auf dem Host der Apps (ADR 0021). Genau die Pfade
 * aus `PLATFORM_PATHS`, nach derselben strengen Lesart wie die Allowlist der
 * Control Plane (`normalizedPath`): kein `..`, keine doppelte Kodierung, kein
 * Praefix-Vergleich. Nur auf dem Host der Apps, nicht auf einem beliebigen.
 *
 * Ohne Session 401 statt 302: Den Pfad ruft die Leiste per `fetch`, nicht
 * der Browser als Seite; eine Weiterleitung auf den Login liefe dort ins
 * Leere. Mit Session 200 ohne Header: Die Route liest die Session selbst und
 * glaubt keinem `X-Auth-*` (die hat die Strip-Middleware ohnehin geloescht).
 */
async function platformPath(
  request: Request,
  host: string,
  path: string,
  appsDomain: string | undefined,
): Promise<Response> {
  if (appsDomain === undefined || host !== gatewayHost(appsDomain)) {
    return deny(`no platform path on "${host}"`);
  }
  const normalized = normalizedPath(path);
  if (normalized === null || normalized !== path || !PLATFORM_PATHS.includes(normalized)) {
    return deny(`unknown platform path "${path}"`);
  }
  const user = await currentUser(request);
  if (user === null) {
    return new Response('sign in first', {
      status: 401,
      headers: { 'content-type': 'text/plain' },
    });
  }
  // Der Dienst dahinter ist die Control Plane und liest die Session selbst.
  return allowWithCookie(request);
}

/**
 * 200 fuer einen Pfad, hinter dem die Control Plane selbst antwortet. Der
 * Cookie geht unveraendert zurueck, weil Traefik ihn sonst aus der Anfrage an
 * den Dienst loescht (`FORWARD_AUTH_REPLACED_HEADERS`). Nur hier, nie fuer
 * eine App.
 */
function allowWithCookie(request: Request): Response {
  const cookie = request.headers.get('cookie');
  return new Response(null, {
    status: 200,
    headers: cookie === null ? {} : { cookie },
  });
}

type ToolPath =
  | { readonly kind: 'none' }
  | { readonly kind: 'tool'; readonly tool: string }
  | { readonly kind: 'unclear' };

/**
 * Ist dieser Pfad ein Tool-Aufruf der App (`/<app>/api/tools/<tool>`)?
 *
 * Grosszuegig erkannt, streng entschieden: einmal dekodiert, leere Segmente
 * uebersprungen, `api` und `tools` ohne Ruecksicht auf Gross- und
 * Kleinschreibung. Alles, was nach Tool aussieht, aber kein eindeutiger Name
 * ist (kein Name, weitere Segmente, `..`, kaputte Kodierung), ist `unclear`
 * und wird abgewiesen — lieber ein 403 zu viel als ein Tool ohne Pruefung.
 */
function toolPathOf(path: string): ToolPath {
  let decoded: string;
  try {
    decoded = decodeURIComponent(path);
  } catch {
    return /tools/i.test(path) ? { kind: 'unclear' } : { kind: 'none' };
  }
  const segments = decoded.split('/').filter((segment) => segment !== '' && segment !== '.');
  if (segments.length < 3) return { kind: 'none' };
  if (segments[1]?.toLowerCase() !== 'api' || segments[2]?.toLowerCase() !== 'tools') {
    return segments.includes('..') ? { kind: 'unclear' } : { kind: 'none' };
  }
  const tool = segments[3];
  if (segments.length !== 4 || tool === undefined || tool === '..') return { kind: 'unclear' };
  return { kind: 'tool', tool };
}

/** `<app>.<tool>` wie im MCP (`listAppTools`), oder `null`, wenn der Name keiner ist. */
function toolResourceIdFor(app: App, tool: string): string | null {
  const id = `${app.name}.${tool}`;
  try {
    parseToolResourceId(id);
    return id;
  } catch {
    return null;
  }
}

function deny(reason: string): Response {
  return new Response(reason, { status: 403, headers: { 'content-type': 'text/plain' } });
}

/**
 * 302 auf den Login, mit dem Ziel als Rueckweg. Traefik gibt 3xx an den Client
 * weiter (Spec Abschnitt 2), also landet der Nutzer beim Login und danach
 * wieder hier.
 *
 * Die Adresse kommt aus `CONTROL_PLANE_HOST`, **nicht** aus `request.url`.
 * Diese Route wird von Traefik aufgerufen, nicht vom Browser: `request.url`
 * traegt die container-interne Adresse der Forward-Auth
 * (`http://openapps-control-plane:3000/api/authz/forward`). Ein Redirect
 * darauf schickt den Browser an einen Namen, den es im Netz des Nutzers nicht
 * gibt — der Login waere unerreichbar, und zwar genau in dem Fall, in dem er
 * gebraucht wird.
 *
 * `https` bei beiden Adressen: Unsere Router haengen an genau einem
 * Entrypoint, und das ist der mit TLS (`GATEWAY_ENTRYPOINT`, Default `https`).
 * Eine Weiterleitung auf `http` landete erst in Coolifys Umleitung auf https —
 * ein Umweg, den wir selbst gebaut haetten.
 */
function redirectToLogin(controlPlaneHost: string, host: string, path: string): Response {
  const login = new URL('/login', `https://${controlPlaneHost}`);
  login.searchParams.set('next', `https://${host}${path.startsWith('/') ? path : `/${path}`}`);
  return new Response(null, { status: 302, headers: { location: login.toString() } });
}

/** Host ohne Port, kleingeschrieben — dieselbe Form wie `gatewayHost`. */
function hostOnly(value: string): string {
  const lower = value.trim().toLowerCase();
  const colon = lower.indexOf(':');
  return colon === -1 ? lower : lower.slice(0, colon);
}

function pathOnly(value: string): string {
  const query = value.indexOf('?');
  return query === -1 ? value : value.slice(0, query);
}

/**
 * Die App zu diesem Aufruf: abgeleitet aus dem ersten Pfadsegment, gegen das
 * Register geprueft.
 *
 * Zwei Pruefungen, und die zweite ist die wichtigere: Der Name muss eine
 * registrierte App treffen (ein Name allein oeffnet nichts), **und** diese App
 * muss auf diesem Host liegen. Ohne die zweite Pruefung wuerde jeder Host, den
 * Traefik an die Forward-Auth gibt, jede App freischalten — die Domain waere
 * dann kein Teil der Entscheidung mehr.
 *
 * Ein Index-Treffer pro Aufruf, keine Liste: diese Route laeuft bei jedem
 * Request auf jede App.
 */
async function findAppForPath(path: string, host: string): Promise<App | null> {
  const name = appNameFromPath(path);
  if (name === null) return null;

  const app = await domainContext().apps.findByName(name);
  if (app === null) return null;
  // Eine archivierte App ist keine App. `findByName` filtert nicht danach —
  // die Stelle, die entscheidet, muss es tun.
  if (app.archivedAt !== null) return null;
  if (app.primaryDomain === null || gatewayHost(app.primaryDomain) !== host) return null;
  return app;
}

export const GET = handle;
export const POST = handle;
export const HEAD = handle;
