/**
 * Die dynamische Gateway-Konfiguration, die die Control Plane selbst schreibt
 * (ADR 0008). Reine Funktion: Apps, Domain und Adressen rein, die
 * Konfiguration als Datenstruktur raus. Kein Dateisystem, kein Netz — das
 * Schreiben liegt hinter `GatewayConfigStore` (`domain/ports.ts`).
 *
 * ## Warum diese Datei die wichtigste der Plattform ist
 *
 * ADR 0008, Abschnitt Folgen, erster Satz: Es gibt **keine Stelle mehr, die
 * die Forward-Auth global erzwingt**. Vorher hing sie an Traefiks Entrypoint
 * in einer Datei, die Coolify gehoert; jetzt haengt sie an jedem einzelnen
 * Router, den dieser Generator ausgibt. Das Default-Deny ist von der
 * Infrastruktur in diesen Code gewandert.
 *
 * ## Wie verhindert wird, dass ein Router ohne Middlewares entsteht
 *
 * Nicht durch eine Pruefung, sondern durch den Typ:
 *
 *  1. `GuardedRouter` traegt `middlewares` als **Pflichtfeld** und als Tupel
 *     aus genau den zwei Literalen `[STRIP_IDENTITY_MIDDLEWARE,
 *     FORWARD_AUTH_MIDDLEWARE]`. Ein anderer Wert ist kein Typfehler „spaeter",
 *     sondern sofort.
 *  2. `GuardedRouter` traegt ein Brand unter einem **modul-privaten Symbol**.
 *     Das Symbol wird nicht exportiert; damit kann kein anderes Modul — auch
 *     kein Test — ein Objekt bauen, das als `GuardedRouter` durchgeht.
 *  3. Der einzige Weg zu einem solchen Objekt ist `guardedRouter()`, und diese
 *     Funktion nimmt die Middlewares **nicht als Parameter**. Sie kann sie
 *     also nicht weglassen, falsch sortieren oder ueberschreiben.
 *  4. `GatewayDynamicConfig.http.routers` ist `Record<string, GuardedRouter>`.
 *     Ein Router, der nicht durch (3) gegangen ist, passt nicht in die
 *     Konfiguration.
 *
 * Dazu kommt `gatewayConfigProblems()` als zweite, unabhaengige Schicht: Sie
 * liest die erzeugte Struktur und prueft jeden Router, ohne eine Liste
 * erwarteter Namen zu kennen. Der Typ verhindert den Fehler, der Lint bemerkt
 * ihn auch dann, wenn ihn jemand mit einem Cast erzwingt.
 */

import { ValidationError } from './errors';
import { GATEWAY_RESPONSE_HEADERS } from './gateway-headers';
import { appPathFor, appsDomainFor, assertAppName, gatewayAliasFor } from './naming';

/* -------------------------------------------------------------------------- */
/* Namen, die an zwei Seiten haengen                                           */
/* -------------------------------------------------------------------------- */

/**
 * Loescht die `X-Auth-*` der **eingehenden** Anfrage — Identitaet und
 * Navigation (ADR 0017). Laeuft immer zuerst.
 */
export const STRIP_IDENTITY_MIDDLEWARE = 'openapps-strip-auth-headers';

/** Die Forward-Auth. Laeuft immer danach. */
export const FORWARD_AUTH_MIDDLEWARE = 'openapps-forward-auth';

/**
 * Die Kette in genau dieser Reihenfolge. Erst entfernen, dann pruefen und
 * setzen: Steht der Strip hinter der Auth, ueberschreibt er die Header, die
 * die Auth gerade gesetzt hat — und laesst die des Clients vorher durch
 * (ADR 0004).
 */
export const ROUTER_MIDDLEWARES = [STRIP_IDENTITY_MIDDLEWARE, FORWARD_AUTH_MIDDLEWARE] as const;

/**
 * Request-Header, die die Forward-Auth **ersetzt**, statt sie nur zu setzen:
 * Traefik loescht jeden Namen aus `authResponseHeaders` aus der Anfrage an
 * den Dienst und uebernimmt ihn nur, wenn die Antwort der Auth ihn traegt
 * (`forwardAuth`, Traefik v3: `req.Header.Del` vor dem Kopieren).
 *
 * `Cookie` steht hier, damit das Session-Cookie der Control Plane nie in
 * einem App-Container ankommt. Die Reihenfolge ist der Punkt: Die Auth
 * bekommt die Anfrage **mit** Cookie (sie braucht die Session), entfernt wird
 * er erst danach, auf dem Weg zum Dienst. Ein eigener Headers-Middleware
 * hinter der Auth taete dasselbe, wuerde aber die Kette aus genau zwei
 * Gliedern brechen, die der Startup-Check und `traefik-guard.py` pruefen.
 *
 * Fuer die Control Plane selbst (eigener Host, `/_platform/…`) gibt die
 * Forward-Auth den Cookie unveraendert zurueck — dort liest der Dienst die
 * Session selbst (`app/api/authz/forward/route.ts`). Fuer Apps gibt sie ihn
 * nie zurueck. Apps brauchen kein Cookie: Wer ruft, steht in den signierten
 * `X-Auth-*` (ADR 0004).
 *
 * Nicht in der Strip-Middleware: Die laeuft **vor** der Auth und naehme ihr
 * die Session.
 */
export const FORWARD_AUTH_REPLACED_HEADERS = ['Cookie'] as const;

/** Der Router, der alles Unbekannte auf der gemeinsamen Domain abfaengt. */
export const CATCH_ALL_ROUTER = 'openapps-catch-all';

/** Der Dienst hinter dem Catch-all: das Deny-Backend. */
export const DENY_SERVICE = 'openapps-deny';

/** Der Router der Control Plane selbst (eigener Host, Spec 1.3). */
export const CONTROL_PLANE_ROUTER = 'openapps-control-plane';

export const CONTROL_PLANE_SERVICE = 'openapps-control-plane';

/**
 * Der Router fuer die Pfade der Plattform auf dem Host der Apps
 * (`/_platform/…`, ADR 0021), etwa die Suche ueber alle Apps. Er zeigt auf
 * die Control Plane und traegt dieselben zwei Middlewares wie jeder Router;
 * welche Pfade darunter offen sind, entscheidet die Forward-Auth im Code.
 * App-Namen beginnen nie mit `_`, der Praefix kollidiert mit keiner App.
 */
export const PLATFORM_ROUTER = 'openapps-platform';

/** Muss zu `PLATFORM_PATH_PREFIX` in `platform-search.ts` passen. */
const PLATFORM_ROUTE_PREFIX = '/_platform/';

/** Router- und Dienstname einer App. */
export function gatewayRouterNameFor(appName: string): string {
  assertAppName(appName);
  return `openapps-app-${appName}`;
}

/**
 * Die kleinste moegliche Prioritaet fuer den Catch-all. Coolifys eigener
 * Catch-all liegt bei `-1000` (ADR 0008, `Server.php:826-827`) — unser
 * Catch-all muss ihn schlagen und gegen jeden App-Router verlieren. App-Router
 * haben keine Prioritaet gesetzt und bekommen von Traefik die Laenge ihrer
 * Regel, die ueber jeder dieser Zahlen liegt.
 */
const CATCH_ALL_PRIORITY = 1;
const CONTROL_PLANE_PRIORITY = 2;

/* -------------------------------------------------------------------------- */
/* Die Datenstruktur                                                           */
/* -------------------------------------------------------------------------- */

/**
 * Modul-privat und absichtlich nicht exportiert: das Brand, das `GuardedRouter`
 * ausserhalb dieser Datei unkonstruierbar macht. Ein Symbol-Schluessel
 * erscheint in keiner Serialisierung (`Object.keys`, `JSON.stringify` und der
 * YAML-Renderer gehen nur ueber Zeichenketten-Schluessel).
 */
const GUARDED = Symbol('openapps.guarded-router');

export interface GatewayTls {
  readonly certResolver?: string;
}

/**
 * Ein Router, der seine zwei Middlewares nicht verlieren kann. Siehe
 * Dateikopf, Punkt 1 bis 4.
 */
export interface GuardedRouter {
  readonly [GUARDED]: true;
  readonly rule: string;
  readonly entryPoints: readonly string[];
  readonly service: string;
  readonly middlewares: readonly [typeof STRIP_IDENTITY_MIDDLEWARE, typeof FORWARD_AUTH_MIDDLEWARE];
  readonly priority?: number;
  readonly tls?: GatewayTls;
}

export interface GatewayService {
  readonly loadBalancer: {
    readonly servers: readonly { readonly url: string }[];
    readonly passHostHeader: boolean;
  };
}

export interface StripIdentityMiddleware {
  readonly headers: { readonly customRequestHeaders: Readonly<Record<string, string>> };
}

export interface ForwardAuthMiddleware {
  readonly forwardAuth: {
    readonly address: string;
    readonly authResponseHeaders: readonly string[];
    readonly trustForwardHeader: boolean;
    readonly forwardBody: boolean;
  };
}

export type GatewayMiddleware = StripIdentityMiddleware | ForwardAuthMiddleware;

export interface GatewayDynamicConfig {
  readonly http: {
    readonly routers: Readonly<Record<string, GuardedRouter>>;
    readonly middlewares: Readonly<Record<string, GatewayMiddleware>>;
    readonly services: Readonly<Record<string, GatewayService>>;
  };
}

/* -------------------------------------------------------------------------- */
/* Eingabe                                                                     */
/* -------------------------------------------------------------------------- */

/** Eine App, wie das Gateway sie erreicht: Pfad, Netz-Alias, Port. */
export interface GatewayApp {
  readonly appName: string;
  /**
   * Port, auf dem der Container lauscht (`domain/app-port.ts`). Ohne ihn
   * koennte Traefik nur raten — in der eigenen Konfiguration gibt es keine
   * `EXPOSE`-Heuristik, die Adresse des Dienstes ist eine vollstaendige URL.
   */
  readonly port: number;
  /**
   * Netz-Alias, unter dem der Container erreichbar ist. **Nicht** der
   * Containername: der traegt ein Zeitstempel-Suffix und aendert sich bei jedem
   * Deploy (ADR 0008, `docker.php:670-686`). Default ist der abgeleitete Alias
   * aus `naming.ts`.
   */
  readonly networkAlias?: string;
}

export interface GatewayConfigInput {
  /** Die eine Domain, unter der alle Apps liegen (ADR 0007). */
  readonly appsDomain: string;
  readonly apps: readonly GatewayApp[];
  /**
   * Adresse, die die Forward-Auth pro Aufruf fragt — eine vollstaendige URL
   * auf die Control Plane im Gateway-Netz.
   *
   * Hier steht **nicht** mehr der interne `authz`-Entrypoint aus der alten
   * Fassung: Entrypoints stehen in Traefiks statischer Konfiguration, und die
   * gehoert Coolify (ADR 0008). Damit faellt der Umweg weg, der der
   * Forward-Auth ihr 2-s-Timeout gegeben hat. Siehe `GATEWAY_TIMEOUT_NOTE`.
   */
  readonly forwardAuthAddress: string;
  /** Das Deny-Backend, auf das der Catch-all zeigt. */
  readonly denyBackendUrl: string;
  /** Entrypoint-Name in Coolifys statischer Konfiguration. Default `https`. */
  readonly entryPoint?: string;
  /**
   * Zertifikats-Resolver aus Coolifys statischer Konfiguration
   * (`letsencrypt`, ADR 0008, `proxy.php:776-778`). Wir definieren ihn nicht,
   * wir verweisen nur darauf. `null` heisst: TLS ohne Resolver (lokal).
   */
  readonly certResolver?: string | null;
  /**
   * Die Control Plane selbst. Sie hat einen eigenen Host (Spec 1.3: die
   * Pfad-Allowlist entscheidet im Code, nicht in der Konfiguration), und sie
   * liegt hinter denselben zwei Middlewares wie jede App. Fehlt die Angabe,
   * schreibt der Generator keinen Router fuer sie — dann ist sie ueber unsere
   * Konfiguration nicht erreichbar.
   */
  readonly controlPlane?: {
    readonly host: string;
    readonly url: string;
  };
}

/**
 * Was mit dem `authz`-Entrypoint verloren geht, als Satz an der Stelle, an der
 * jemand danach sucht. Gehoert in den Bericht an den CoS, nicht in einen
 * stillen Kommentar: Traefiks `forwardAuth` hat keine Timeout-Option (ihr
 * HTTP-Client hat 30 s fest eingebaut), und das 2-s-Timeout hing an einem
 * Dienst hinter einem eigenen Entrypoint. Entrypoints stehen statisch; die
 * statische Datei fassen wir nach ADR 0008 nicht an. Eine langsame Control
 * Plane blockiert damit bis zu 30 s statt 2 s — sie laesst nichts durch, aber
 * der Fall „Control Plane antwortet langsam" aus Spec 2 ist nicht mehr durch
 * Konfiguration abgedeckt.
 */
export const GATEWAY_TIMEOUT_NOTE =
  'without its own entrypoint, forward auth no longer has a 2 s timeout (ADR 0008)';

/* -------------------------------------------------------------------------- */
/* Der Generator                                                               */
/* -------------------------------------------------------------------------- */

/**
 * Der **einzige** Weg zu einem Router. Die Middlewares sind kein Parameter:
 * diese Funktion setzt sie immer, in dieser Reihenfolge.
 */
function guardedRouter(parts: {
  rule: string;
  entryPoint: string;
  service: string;
  priority?: number;
  certResolver?: string | null;
}): GuardedRouter {
  return {
    [GUARDED]: true,
    rule: parts.rule,
    entryPoints: [parts.entryPoint],
    service: parts.service,
    middlewares: [STRIP_IDENTITY_MIDDLEWARE, FORWARD_AUTH_MIDDLEWARE],
    ...(parts.priority === undefined ? {} : { priority: parts.priority }),
    tls:
      parts.certResolver === undefined || parts.certResolver === null
        ? {}
        : { certResolver: parts.certResolver },
  };
}

/**
 * Die Regel eines App-Routers: genau der Pfad der App oder alles darunter,
 * mit Segmentgrenze. Ein nacktes ``PathPrefix(`/crm`)`` traefe auch
 * `/crm-next` — ohne eigenen Router dieser App landete der Aufruf im
 * Container von `crm`.
 *
 * Das ``PathPrefix(`/crm`)`` vorne bleibt stehen, obwohl die Klammer es
 * schon abdeckt: Der Review-Gate-Schritt `gateway-config` sucht genau diese
 * Zeichenkette in der Regel. Die Klammer ist die eigentliche Grenze.
 */
export function appRouterRule(domain: string, appPath: string): string {
  return (
    `Host(\`${domain}\`) && PathPrefix(\`${appPath}\`) && ` +
    `(Path(\`${appPath}\`) || PathPrefix(\`${appPath}/\`))`
  );
}

function service(url: string, passHostHeader = true): GatewayService {
  return { loadBalancer: { servers: [{ url }], passHostHeader } };
}

/**
 * Hostname, der in einer ``Host(`...`)``-Regel steht, ohne sie zu verlassen.
 * Ein Backtick in der Domain beendet die Regel; der Rest der Zeile waere dann
 * Traefik-Syntax aus einer Quelle, die wir nicht kontrollieren.
 */
const SAFE_HOST = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/;

function safeHost(raw: string, what: string): string {
  const host = raw.trim().toLowerCase();
  if (!SAFE_HOST.test(host)) {
    throw new ValidationError(
      `${what} "${raw}" is not usable as a host rule: a character in it can escape the rule`,
    );
  }
  return host;
}

/** Eine vollstaendige http- oder https-URL ohne Platz fuer Ueberraschungen. */
function safeUrl(raw: string, what: string): string {
  const url = raw.trim();
  if (!/^https?:\/\/[^\s`'"]+$/.test(url)) {
    throw new ValidationError(`${what} "${raw}" is not a usable address`);
  }
  return url;
}

/**
 * Netz-Alias als DNS-Label: das, was Dockers DNS im Gateway-Netz aufloest.
 * Kein Punkt, kein Doppelpunkt, kein Schraegstrich — sonst steht in der
 * Dienst-URL etwas anderes als ein Host.
 */
const SAFE_ALIAS = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;

function safeAlias(raw: string, appName: string): string {
  const alias = raw.trim().toLowerCase();
  if (!SAFE_ALIAS.test(alias)) {
    throw new ValidationError(
      `the network alias "${raw}" of app "${appName}" is not usable as a hostname in the gateway network`,
    );
  }
  return alias;
}

function safePort(port: number, appName: string): number {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new ValidationError(
      `App "${appName}" has port ${String(port)}, which is not a port number between 1 and 65535`,
    );
  }
  return port;
}

/** Header-Name in der Form, in der Traefik ihn schreibt: `X-Auth-User-Id`. */
export function canonicalHeaderName(lowerCaseName: string): string {
  return lowerCaseName
    .split('-')
    .map((part) => (part.length === 0 ? part : part.charAt(0).toUpperCase() + part.slice(1)))
    .join('-');
}

export function buildGatewayConfig(input: GatewayConfigInput): GatewayDynamicConfig {
  const domain = safeHost(appsDomainFor(input.appsDomain), 'the app domain');
  const entryPoint = input.entryPoint ?? 'https';
  const certResolver = input.certResolver === undefined ? 'letsencrypt' : input.certResolver;
  const forwardAuthAddress = safeUrl(input.forwardAuthAddress, 'the forward auth address');
  const denyBackendUrl = safeUrl(input.denyBackendUrl, 'the deny backend');

  const routers: Record<string, GuardedRouter> = {};
  const services: Record<string, GatewayService> = {
    [DENY_SERVICE]: service(denyBackendUrl, false),
  };

  // 1. Je App ein Router und ein Dienst. Der Pfad trennt die Apps (ADR 0007),
  //    der Praefix bleibt stehen — die App setzt ihn als `basePath`.
  for (const app of input.apps) {
    assertAppName(app.appName);
    const name = gatewayRouterNameFor(app.appName);
    if (routers[name] !== undefined) {
      throw new ValidationError(`App "${app.appName}" appears twice in the gateway configuration`);
    }
    const alias = app.networkAlias ?? gatewayAliasFor(app.appName);
    routers[name] = guardedRouter({
      rule: appRouterRule(domain, appPathFor(app.appName)),
      entryPoint,
      service: name,
      certResolver,
    });
    services[name] = service(
      `http://${safeAlias(alias, app.appName)}:${String(safePort(app.port, app.appName))}`,
    );
  }

  // 2. Die Control Plane, wenn sie uns gesagt wurde. Eigener Host, dieselben
  //    zwei Middlewares — die oeffentlichen Ausnahmen entscheidet ihr Code.
  if (input.controlPlane !== undefined) {
    const host = safeHost(input.controlPlane.host, 'the control plane host');
    routers[CONTROL_PLANE_ROUTER] = guardedRouter({
      rule: `Host(\`${host}\`)`,
      entryPoint,
      service: CONTROL_PLANE_SERVICE,
      priority: CONTROL_PLANE_PRIORITY,
      certResolver,
    });
    services[CONTROL_PLANE_SERVICE] = service(
      safeUrl(input.controlPlane.url, 'the control plane address'),
    );

    // 2b. Die Pfade der Plattform auf dem Host der Apps (ADR 0021). Gleiche
    //     Kette, gleicher Dienst; ohne Control Plane gibt es sie nicht.
    routers[PLATFORM_ROUTER] = guardedRouter({
      rule: `Host(\`${domain}\`) && PathPrefix(\`${PLATFORM_ROUTE_PREFIX}\`)`,
      entryPoint,
      service: CONTROL_PLANE_SERVICE,
      certResolver,
    });
  }

  // 3. Der Catch-all auf derselben Domain: alles, was kein App-Pfad ist, geht
  //    ans Deny-Backend. Ohne `certResolver` — fuer einen Pfad, den niemand
  //    freigegeben hat, soll kein Zertifikat beantragt werden.
  routers[CATCH_ALL_ROUTER] = guardedRouter({
    rule: `Host(\`${domain}\`)`,
    entryPoint,
    service: DENY_SERVICE,
    priority: CATCH_ALL_PRIORITY,
    certResolver: null,
  });

  const customRequestHeaders: Record<string, string> = {};
  for (const header of GATEWAY_RESPONSE_HEADERS) {
    // Ein leerer Wert loescht den Header aus der Anfrage. Alle Namen, nicht
    // „die wichtigen": ein nicht geloeschter `X-Auth-Issued-At` reicht, um das
    // 60-Sekunden-Fenster aufzuweiten, ein nicht geloeschter `X-Auth-Nav`
    // bringt fremde Links in die Leiste (ADR 0017).
    customRequestHeaders[canonicalHeaderName(header)] = '';
  }

  return {
    http: {
      routers,
      middlewares: {
        [STRIP_IDENTITY_MIDDLEWARE]: { headers: { customRequestHeaders } },
        [FORWARD_AUTH_MIDDLEWARE]: {
          forwardAuth: {
            address: forwardAuthAddress,
            authResponseHeaders: forwardAuthResponseHeaders(),
            // Traefik ist in beiden Aufbauten (infra/betrieb hinter Coolifys
            // Proxy, infra/lokal) selbst die Kante, `forwardedHeaders` am
            // Entrypoint ist leer (Startup-Check). Dann setzt Traefik
            // X-Forwarded-Host, -Uri und -Method aus der echten Anfrage; ein
            // `true` hier wuerde nur Werte von davor glauben, und davor ist
            // niemand. `false` haelt das so, auch wenn spaeter jemand
            // `forwardedHeaders` oeffnet.
            trustForwardHeader: false,
            // Der Rumpf geht nicht an die Auth. Sie entscheidet ueber Host,
            // Pfad und Session, nicht ueber Nutzdaten.
            forwardBody: false,
          },
        },
      },
      services,
    },
  };
}

/** Was die Forward-Auth in die Anfrage an den Dienst schreibt (oder dort loescht). */
function forwardAuthResponseHeaders(): readonly string[] {
  return [...GATEWAY_RESPONSE_HEADERS.map(canonicalHeaderName), ...FORWARD_AUTH_REPLACED_HEADERS];
}

/* -------------------------------------------------------------------------- */
/* Der Lint auf der erzeugten Konfiguration                                    */
/* -------------------------------------------------------------------------- */

function isForwardAuth(
  middleware: GatewayMiddleware | undefined,
): middleware is ForwardAuthMiddleware {
  return middleware !== undefined && 'forwardAuth' in middleware;
}

function isStrip(middleware: GatewayMiddleware | undefined): middleware is StripIdentityMiddleware {
  return middleware !== undefined && 'headers' in middleware;
}

/**
 * Liest die erzeugte Konfiguration und gibt zurueck, was an ihr nicht traegt.
 * Leer heisst: traegt.
 *
 * Absichtlich **ohne** Liste erwarteter Router-Namen: Geprueft wird jeder
 * Router, der in der Ausgabe steht. Ein Router-Typ, den es heute noch nicht
 * gibt, wird damit von selbst mitgeprueft, sobald der Generator ihn ausgibt.
 */
export function gatewayConfigProblems(config: GatewayDynamicConfig): readonly string[] {
  const problems: string[] = [];
  const { routers, middlewares, services } = config.http;

  const names = Object.keys(routers);
  if (names.length === 0) {
    problems.push('the configuration contains no router at all');
  }

  for (const name of names) {
    const router = routers[name];
    if (router === undefined) continue;

    // Reihenfolge und Vollstaendigkeit der Kette. Der Provider-Suffix (`@file`)
    // wird geschluckt, damit dieselbe Pruefung auch auf einem Satz laeuft, der
    // aus der Traefik-API kommt.
    const chain = (router.middlewares as readonly string[]).map(
      (entry) => entry.split('@')[0] ?? entry,
    );
    if (chain.length !== ROUTER_MIDDLEWARES.length) {
      problems.push(
        `router "${name}" carries the chain [${chain.join(', ')}], expected exactly two ` +
          `(${ROUTER_MIDDLEWARES.join(', ')})`,
      );
    } else if (chain[0] !== STRIP_IDENTITY_MIDDLEWARE || chain[1] !== FORWARD_AUTH_MIDDLEWARE) {
      problems.push(
        `router "${name}" carries the chain [${chain.join(', ')}], expected ` +
          `[${ROUTER_MIDDLEWARES.join(', ')}] in exactly this order`,
      );
    }

    if (!/Host\(`[^`]+`\)/.test(router.rule)) {
      problems.push(`router "${name}" has no host rule: "${router.rule}"`);
    }
    if (router.entryPoints.length === 0) {
      problems.push(`router "${name}" is not attached to any entrypoint`);
    }

    const target = services[router.service];
    if (target === undefined) {
      problems.push(
        `router "${name}" points to the service "${router.service}", which does not exist`,
      );
    } else if (
      target.loadBalancer.servers.length === 0 ||
      target.loadBalancer.servers.some((server) => !/^https?:\/\/\S+$/.test(server.url))
    ) {
      problems.push(`service "${router.service}" has no usable address`);
    }
  }

  // Die zwei Middlewares, auf die jeder Router zeigt, muessen es auch geben —
  // und das Richtige tun.
  const strip = middlewares[STRIP_IDENTITY_MIDDLEWARE];
  if (!isStrip(strip)) {
    problems.push(
      `the middleware "${STRIP_IDENTITY_MIDDLEWARE}" is missing or has the wrong shape`,
    );
  } else {
    for (const header of GATEWAY_RESPONSE_HEADERS) {
      if (strip.headers.customRequestHeaders[canonicalHeaderName(header)] !== '') {
        problems.push(
          `"${STRIP_IDENTITY_MIDDLEWARE}" does not remove the header ${canonicalHeaderName(header)}: ` +
            'a client could send its own identity or navigation (ADR 0004, ADR 0017)',
        );
      }
    }
    for (const header of FORWARD_AUTH_REPLACED_HEADERS) {
      if (strip.headers.customRequestHeaders[header] !== undefined) {
        problems.push(
          `"${STRIP_IDENTITY_MIDDLEWARE}" touches the header ${header} before forward auth: ` +
            'forward auth could no longer read the session',
        );
      }
    }
  }

  const auth = middlewares[FORWARD_AUTH_MIDDLEWARE];
  if (!isForwardAuth(auth)) {
    problems.push(`the middleware "${FORWARD_AUTH_MIDDLEWARE}" is missing or has the wrong shape`);
  } else {
    if (!/^https?:\/\/\S+$/.test(auth.forwardAuth.address)) {
      problems.push(
        `forward auth points to "${auth.forwardAuth.address}", which is not an address`,
      );
    }
    if (auth.forwardAuth.trustForwardHeader) {
      problems.push(
        'forward auth trusts incoming X-Forwarded-* headers (trustForwardHeader): ' +
          'Traefik is the edge, nothing in front of it may decide host or path',
      );
    }
    const expected = forwardAuthResponseHeaders();
    const missing = expected.filter((name) => !auth.forwardAuth.authResponseHeaders.includes(name));
    if (missing.length > 0) {
      problems.push(`forward auth does not pass on the headers [${missing.join(', ')}]`);
      if (FORWARD_AUTH_REPLACED_HEADERS.some((header) => missing.includes(header))) {
        problems.push(
          'forward auth does not replace the Cookie header: ' +
            'the session cookie of the control plane would reach the apps',
        );
      }
    }
    const extra = auth.forwardAuth.authResponseHeaders.filter((name) => !expected.includes(name));
    if (extra.length > 0) {
      problems.push(`forward auth passes on foreign headers [${extra.join(', ')}]`);
    }
  }

  // Der Catch-all: ohne ihn landet ein unbekannter Pfad in Traefiks 404 statt
  // in einem klaren Nein.
  const catchAll = routers[CATCH_ALL_ROUTER];
  if (catchAll === undefined) {
    problems.push(`the catch-all router "${CATCH_ALL_ROUTER}" is missing`);
  } else if (catchAll.service !== DENY_SERVICE) {
    problems.push(
      `the catch-all points to "${catchAll.service}" instead of the deny backend "${DENY_SERVICE}"`,
    );
  }

  return problems;
}

/** Die Router-Namen der Konfiguration, wie die Traefik-API sie nennt. */
export function gatewayRouterNames(config: GatewayDynamicConfig): readonly string[] {
  return Object.keys(config.http.routers);
}

/** Die Kette eines Routers, zum Lesen von aussen (Tests, Lint, Bericht). */
export function routerMiddlewares(
  config: GatewayDynamicConfig,
  routerName: string,
): readonly string[] | undefined {
  const router = config.http.routers[routerName];
  return router === undefined ? undefined : [...router.middlewares];
}
