/**
 * Apps anlegen und auflisten. Frei von HTTP und frei von jedem Anbieternamen:
 * das Deploy-Backend ist nur `ctx.backend`.
 */

import { manifestSourceSchema, validateAppManifest } from '@openapps/app-manifest';
import { audited } from './audit';
import { can, canSubjects, requirePermission } from './can';
import { ConflictError, NotFoundError, PermissionDeniedError, ValidationError } from './errors';
import { appsDomainFor, assertNewAppName, dbRoleFor, schemaNameFor } from './naming';
import { requireCodeStorage } from './repo-access';
import type { DomainContext } from './context';
import type { Actor, App, AppManifest, ManifestSource, SubjectRef, Verb } from './types';
import { ANY } from './types';

/**
 * Eine Freigabe auf eine App darf auf die Id oder auf den Namen lauten. Der
 * Name ist das, was ein Mensch in `grant` tippt; die Id ist stabil. Beide
 * Wege sind gleichwertig, und beide muessen gepruefte Freigaben sein.
 */
export async function canAccessApp(
  ctx: DomainContext,
  actor: Actor,
  verb: Verb,
  app: Pick<App, 'id' | 'name'>,
): Promise<boolean> {
  if (await can(ctx, actor, verb, { kind: 'app', id: app.id })) return true;
  return can(ctx, actor, verb, { kind: 'app', id: app.name });
}

/**
 * Wie `canAccessApp`, fuer Subjekte ohne Aufrufer (`canSubjects`): eine
 * Person ueber ihre E-Mail und Gruppen, beim Ableiten der Benachrichtigungen.
 */
export async function subjectsCanAccessApp(
  ctx: DomainContext,
  subjects: readonly SubjectRef[],
  verb: Verb,
  app: Pick<App, 'id' | 'name'>,
): Promise<boolean> {
  if (await canSubjects(ctx, subjects, verb, { kind: 'app', id: app.id })) return true;
  return canSubjects(ctx, subjects, verb, { kind: 'app', id: app.name });
}

export async function requireAppPermission(
  ctx: DomainContext,
  actor: Actor,
  verb: Verb,
  app: Pick<App, 'id' | 'name'>,
): Promise<void> {
  if (!(await canAccessApp(ctx, actor, verb, app))) {
    throw new PermissionDeniedError(`${actor.kind}:${actor.id} may not ${verb} on app:${app.name}`);
  }
}

export interface CreateAppInput {
  readonly actor: Actor;
  readonly name: string;
  readonly displayName?: string;
  readonly manifest: AppManifest;
  /**
   * Ein **bestehendes** Repo. Ohne Angabe legt die Control Plane eines aus dem
   * Starter-Template an (der Normalweg, DoD 1). Mit Angabe wird keines
   * angelegt — das ist der Weg fuer eine App, deren Repo schon existiert
   * (spaeter: Installation aus dem Katalog).
   */
  readonly source?: ManifestSource;
  readonly correlationId?: string;
}

/**
 * Legt die App an: erst das Repo, dann Schema und DB-Rolle, zuletzt der
 * Eintrag im Register (ADR 0012).
 *
 * Die Reihenfolge ist kein Zufall. Der Register-Eintrag ist ein einziges
 * INSERT, mit Domain, und kommt als letzter Schritt. Scheitert vorher etwas,
 * steht keine App im Register — weder eine, die auf ein Repo zeigt, das es
 * nicht gibt, noch eine ohne Schema oder ohne Domain, die jeden spaeteren
 * Deploy blockiert. Was davor schon entstand, schadet nicht: Schema und Rolle
 * legt `provision` idempotent an, ein zweiter Versuch nimmt sie einfach mit.
 *
 * Die Quelle setzt die Control Plane, nicht der Aufrufer: was im uebergebenen
 * Manifest unter `source` stand, wird durch das tatsaechlich angelegte Repo
 * ersetzt. Eine App soll nicht bestimmen koennen, woraus sie gebaut wird.
 *
 * Nach dem Anlegen gibt es noch kein Deployment: live wird die App erst durch
 * `requestDeploy`, und sichtbar erst durch eine Freigabe.
 */
export async function createApp(ctx: DomainContext, input: CreateAppInput): Promise<App> {
  const { actor, name } = input;
  assertNewAppName(name);

  return audited(
    ctx,
    {
      actor,
      action: 'create_app',
      resource: { kind: 'app', id: name },
      detail: { source: input.source },
      ...(input.correlationId === undefined ? {} : { correlationId: input.correlationId }),
    },
    async () => {
      await requirePermission(ctx, actor, 'write', { kind: 'app', id: ANY });
      // Ohne Code-Ablage keine App (ADR 0026, 2): auch nicht mit eigener
      // Quelle, denn gebaut wird sie aus der Ablage. Vor allem anderen, damit
      // nichts halb entsteht.
      requireCodeStorage(ctx);

      if (await ctx.apps.findByName(name)) {
        throw new ConflictError(`App "${name}" already exists`);
      }

      // Manifest und Quelle kommen von HTTP und MCP. Geprueft wird mit dem
      // einen Schema aus `@openapps/app-manifest`, bevor etwas entsteht.
      assertValidManifest(input.manifest, input.source);
      if (input.source !== undefined) {
        await assertAcceptableSource(ctx, input.source);
      }

      const schemaName = schemaNameFor(name);
      const dbRole = dbRoleFor(name);
      const displayName = input.displayName ?? input.manifest.displayName;

      // Erst das Repo. Scheitert es, wird nichts registriert.
      const source =
        input.source ??
        (await createRepository(ctx, {
          appName: name,
          description: input.manifest.description,
          requestedBy: `${actor.kind}:${actor.id}`,
        }));

      // Eigenes Schema, eigene Rolle — die Grundlage von DoD 3. Vor dem
      // Register, damit es keine registrierte App ohne Schema gibt.
      await ctx.provisioner.provision({ schemaName, dbRole });

      // Zuletzt das Register, in einem Schritt. Die Domain ist fuer jede App
      // dieselbe (ADR 0007); erreichbar wird die App ueber ihren Pfad
      // `appPathFor(name)`.
      const app = await ctx.apps.create({
        name,
        displayName,
        category: input.manifest.category,
        // Das Manifest fuehrt dieselbe Quelle wie das Register: eine Wahrheit.
        manifest: { ...input.manifest, source },
        source,
        schemaName,
        dbRole,
        createdBy: `${actor.kind}:${actor.id}`,
        primaryDomain: ctx.appsDomain === undefined ? null : appsDomainFor(ctx.appsDomain),
      });

      return {
        value: app,
        detail: {
          appId: app.id,
          schemaName,
          dbRole,
          git: source.git,
          tag: source.tag,
          repoCreated: input.source === undefined,
        },
      };
    },
  );
}

/**
 * Listet Apps. Default-Deny gilt auch beim Lesen: wer kein `read` auf eine App
 * hat, sieht sie nicht in der Liste.
 */
export async function listApps(
  ctx: DomainContext,
  input: { actor: Actor; correlationId?: string },
): Promise<readonly App[]> {
  const all = await ctx.apps.listAll();
  const visible: App[] = [];
  for (const app of all) {
    if (await canAccessApp(ctx, input.actor, 'read', app)) visible.push(app);
  }

  await ctx.audit.append({
    occurredAt: ctx.clock.now(),
    actor: { kind: input.actor.kind, id: input.actor.id },
    action: 'list_apps',
    resource: { kind: 'app', id: ANY },
    outcome: 'allowed',
    reason: null,
    detail: { visible: visible.length, total: all.length },
    correlationId: input.correlationId ?? null,
  });

  return visible;
}

/**
 * Ohne eigene Quelle ersetzt die Control Plane `source` durch das angelegte
 * Repo; was der Aufrufer dort schrieb, zaehlt nicht und wird deshalb auch
 * nicht geprueft. Geprueft wird das Manifest so, wie es gespeichert wuerde —
 * mit einer Platzhalter-Quelle, weil das Repo vor der Pruefung nicht entstehen
 * soll.
 */
const PLACEHOLDER_SOURCE: ManifestSource = { git: 'https://repo.invalid/app.git', tag: 'v0.0.0' };

function assertValidManifest(manifest: AppManifest, source: ManifestSource | undefined): void {
  const result = validateAppManifest({ ...manifest, source: source ?? PLACEHOLDER_SOURCE });
  if (!result.ok) {
    const issues = result.issues
      .slice(0, 10)
      .map((issue) => `${issue.path === '' ? '(root)' : issue.path}: ${issue.message}`);
    throw new ValidationError(`the manifest is not valid: ${issues.join('; ')}`);
  }
}

/**
 * Eine eigene Quelle nur aus der Ablage der Plattform, und nur, wenn keine
 * andere App schon aus ihr gebaut wird. Sonst koennte `create_app` ein
 * fremdes Repo mit dem Token der Plattform lesen und bauen, oder zwei Apps
 * teilten sich ein Repo — und mit ihm Schreibzugang und Release-Tags.
 */
async function assertAcceptableSource(ctx: DomainContext, source: ManifestSource): Promise<void> {
  if (!manifestSourceSchema.safeParse(source).success) {
    throw new ValidationError('source must be { git: https:// or git@ URL, tag }');
  }
  // Fehlt die Pruefung im Anschluss, gilt Default-Deny.
  if (ctx.repositories.ownsRepository?.(source.git) !== true) {
    throw new ValidationError(
      "source must be a repo in the platform's code storage (configured host and organisation)",
    );
  }
  const wanted = normalizeGitUrl(source.git);
  const taken = (await ctx.apps.listAll()).find(
    (app) => normalizeGitUrl(app.source.git) === wanted,
  );
  if (taken !== undefined) {
    throw new ConflictError(`this repo is already registered for app "${taken.name}"`);
  }
}

/**
 * Vergleichsform einer Git-URL: `https://host/owner/name` und
 * `git@host:owner/name.git` sind dasselbe Repo.
 */
function normalizeGitUrl(gitUrl: string): string {
  return gitUrl
    .trim()
    .toLowerCase()
    .replace(/^git@([^:]+):/, 'https://$1/')
    .replace(/\/+$/, '')
    .replace(/\.git$/, '');
}

async function createRepository(
  ctx: DomainContext,
  spec: { appName: string; description: string; requestedBy: string },
): Promise<ManifestSource> {
  const created = await ctx.repositories.createFromTemplate(spec);
  return { git: created.gitUrl, tag: created.tag };
}

export async function getApp(ctx: DomainContext, actor: Actor, appIdOrName: string): Promise<App> {
  const app = (await ctx.apps.findById(appIdOrName)) ?? (await ctx.apps.findByName(appIdOrName));
  if (app === null) throw new NotFoundError(`App "${appIdOrName}" does not exist`);
  await requireAppPermission(ctx, actor, 'read', app);
  return app;
}
