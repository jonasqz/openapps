/**
 * Die Verdrahtung mit dem MCP-SDK — absichtlich duenn.
 *
 * Alles, was entscheidet, liegt in `tools.ts` und `app-tools.ts` und ist ohne
 * Transport testbar. Diese Datei haengt es an den Server und uebersetzt
 * Ergebnisse in MCP-Inhalte. Wer das SDK tauscht, aendert nur hier.
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import {
  AppToolError,
  DomainError,
  PermissionDeniedError,
  type Actor,
  type DomainContext,
} from '@openapps/control-plane/domain';
import { z } from 'zod';
import { callAppTool, listAppTools, type AppToolInvoker } from './app-tools';
import { loslegenAlsText } from '@openapps/control-plane/loslegen';
import {
  HOW_TO_BUILD_APP,
  HOW_TO_BUILD_APP_DESCRIPTION,
  LOSLEGEN,
  LOSLEGEN_DESCRIPTION,
  readAgentsMd,
} from './prompts';
import type { AppToolRef, MemoryRunScope, RefCache } from '@openapps/control-plane/domain';
import {
  INTERNAL_ERROR_MESSAGE,
  logInternalError,
  platformTools,
  runTool,
  type AnyToolDefinition,
} from './tools';
import {
  createToolCatalog,
  jsonSchemaOf,
  PLATFORM_APP,
  toolSummary,
  type CatalogEntry,
} from './tool-catalog';

export interface PlatformServerOptions {
  readonly ctx: DomainContext;
  /** Der angemeldete Aufrufer. Es gibt keinen anonymen Zugang. */
  readonly actor: Actor;
  readonly invoker: AppToolInvoker;
  /** Cache der Resolver-Antworten (ADR 0023 B); ohne ihn fragt jeder Aufruf die App. */
  readonly refCache?: RefCache;
  readonly correlationId?: string;
  /** Ein Lauf eines Plattform-Agents (ADR 0024 E): Herkunft fuer `remember`. */
  readonly run?: MemoryRunScope;
  /** Meldet je angemeldetem App-Tool seinen Namen im MCP (fuer den Lauf). */
  readonly onAppTool?: (mcpName: string, tool: AppToolRef) => void;
  /**
   * Plattform-Tools, die `search_tools` und `describe_tool` nicht nennen,
   * weil der Aufrufer sie hier nicht ausfuehren kann (im Lauf
   * `RUN_EXCLUDED_TOOLS`). Angemeldet bleiben sie; das Filtern beim Aufruf
   * liegt beim Lauf (`run-toolbox.ts`).
   */
  readonly hiddenTools?: readonly string[];
}

export async function createPlatformServer(options: PlatformServerOptions): Promise<McpServer> {
  const server = new McpServer({ name: 'openapps-platform', version: '0.1.0' });
  // Der Katalog fuer `search_tools` und `describe_tool`: dieselben Namen,
  // Beschreibungen und Schemas, die hier angemeldet werden.
  const hidden = new Set(options.hiddenTools ?? []);
  const platformEntries: CatalogEntry[] = platformTools
    .filter((tool) => !hidden.has(tool.name))
    .map((tool) => ({
      name: tool.name,
      kind: 'platform' as const,
      resourceId: `${PLATFORM_APP}.${tool.name}`,
      app: PLATFORM_APP,
      title: tool.title,
      description: tool.description,
      summary: toolSummary(tool.description),
      inputSchema: jsonSchemaOf(rawShapeOf(tool)),
    }));
  const appEntries: CatalogEntry[] = [];
  const catalog = createToolCatalog({
    ctx: options.ctx,
    actor: options.actor,
    platform: platformEntries,
    appTools: appEntries,
  });
  const call = {
    catalog,
    ctx: options.ctx,
    actor: options.actor,
    invoker: options.invoker,
    ...(options.refCache === undefined ? {} : { refCache: options.refCache }),
    ...(options.correlationId === undefined ? {} : { correlationId: options.correlationId }),
    ...(options.run === undefined ? {} : { run: options.run }),
  };

  for (const tool of platformTools) {
    server.registerTool(
      tool.name,
      {
        description: tool.description,
        inputSchema: rawShapeOf(tool),
        // Der Titel gehoert in diesem SDK unter `annotations`, nicht an die
        // Wurzel der Konfiguration.
        annotations: { title: tool.title },
      },
      async (args: unknown) => toContent(await runTool(tool, call, args)),
    );
  }

  // App-Tools: nur die freigegebenen werden ueberhaupt angemeldet. Der Aufruf
  // prueft trotzdem noch einmal — Ausblenden ist keine Durchsetzung.
  const taken = new Set<string>(platformTools.map((tool) => tool.name));
  for (const appTool of await listAppTools(options.ctx, options.actor)) {
    const mcpName = mcpToolName(appTool.resourceId, taken);
    taken.add(mcpName);
    options.onAppTool?.(mcpName, appTool);
    const ownDescription =
      appTool.description ?? `Tool "${appTool.toolName}" of the app "${appTool.appName}"`;
    const description = `${appTool.appName}: ${ownDescription}\n\nPass the arguments as an object in the "args" field.`;
    const title = `${appTool.appName}: ${appTool.toolName}`;
    // Die Argumente beschreibt die App in ihrer OpenAPI-Spec und in der
    // Tool-Beschreibung; die Plattform reicht sie unveraendert durch. Ein
    // leeres Schema hier wuerde sie stillschweigend verwerfen (zod entfernt
    // unbekannte Schluessel), deshalb ein offenes Feld.
    const inputSchema = {
      args: z
        .record(z.unknown())
        .optional()
        .describe('Arguments of the tool, as named in the description'),
    };
    appEntries.push({
      name: mcpName,
      kind: 'app',
      resourceId: appTool.resourceId,
      app: appTool.appName,
      title,
      description,
      summary: toolSummary(ownDescription),
      inputSchema: jsonSchemaOf(inputSchema),
    });
    server.registerTool(
      mcpName,
      {
        description,
        inputSchema,
        annotations: { title },
      },
      async (input: { args?: Record<string, unknown> | undefined }) => {
        try {
          const value = await callAppTool(options.ctx, {
            actor: options.actor,
            toolResourceId: appTool.resourceId,
            args: input.args ?? {},
            invoker: options.invoker,
            ...(options.correlationId === undefined
              ? {}
              : { correlationId: options.correlationId }),
          });
          return toContent({ ok: true, value });
        } catch (error) {
          // Nur eine verweigerte Freigabe heisst so. Ein Fehler der App
          // (`AppToolError`: falsche Argumente, nicht gefunden) traegt ihre
          // Meldung, damit der Agent seinen Aufruf korrigieren kann, ebenso
          // ein Fehler der Domaene. Alles andere kann Inneres tragen (Netz,
          // Treiber) und bekommt eine allgemeine Meldung; das Detail geht
          // ohne Secrets ins Log.
          if (error instanceof PermissionDeniedError) {
            return toContent({
              ok: false,
              error: { code: 'permission_denied', message: error.message },
            });
          }
          if (error instanceof AppToolError || error instanceof DomainError) {
            return toContent({ ok: false, error: { code: 'app_error', message: error.message } });
          }
          logInternalError(`app tool ${appTool.resourceId}`, options.correlationId, error);
          return toContent({
            ok: false,
            error: { code: 'app_error', message: INTERNAL_ERROR_MESSAGE },
          });
        }
      },
    );
  }

  // Dieselbe Anleitung wie die Seite /get-started der Verwaltung, aus einer Quelle.
  server.prompt(LOSLEGEN, LOSLEGEN_DESCRIPTION, () => ({
    messages: [
      { role: 'user' as const, content: { type: 'text' as const, text: loslegenAlsText() } },
    ],
  }));

  server.prompt(HOW_TO_BUILD_APP, HOW_TO_BUILD_APP_DESCRIPTION, async () => {
    const text = await readAgentsMd();
    return {
      messages: [{ role: 'user' as const, content: { type: 'text' as const, text } }],
    };
  });

  return server;
}

/**
 * Das SDK erwartet die Felder eines Zod-Objekts, nicht das Objekt. Die
 * Zusicherung ist eng und belegt: jedes Tool in `platformTools` wird mit
 * `z.object({...})` gebaut, hat also eine `shape`.
 */
function rawShapeOf(tool: AnyToolDefinition): z.ZodRawShape {
  return (tool.schema as z.ZodObject<z.ZodRawShape>).shape;
}

function toContent(result: unknown): {
  content: { type: 'text'; text: string }[];
  isError?: boolean;
} {
  const failed =
    typeof result === 'object' && result !== null && 'ok' in result && result.ok === false;
  return {
    content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
    ...(failed ? { isError: true } : {}),
  };
}

/**
 * Der Name, unter dem ein App-Tool im MCP erscheint. Clients wie Claude nehmen
 * nur `[a-zA-Z0-9_-]{1,64}` — `crm.contacts.list` waere unsichtbar. Aus jedem
 * anderen Zeichen wird `__`, also `crm__contacts__list`. Zurueckgerechnet wird
 * nie: Der Handler kennt seine Ressourcen-Id, der Name ist nur ein Etikett.
 */
export function mcpToolName(resourceId: string, taken: ReadonlySet<string> = new Set()): string {
  const base = resourceId.replace(/[^a-zA-Z0-9_-]/g, '__').slice(0, 60);
  let name = base;
  for (let i = 2; taken.has(name); i += 1) name = `${base}_${String(i)}`;
  return name;
}
