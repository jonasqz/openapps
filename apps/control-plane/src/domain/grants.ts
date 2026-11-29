/**
 * Freigeben und widerrufen — der Kern von DoD 3.
 *
 * Zwei Dinge passieren hier zusammen:
 *
 * 1. Die Freigabe wird als Zeile in `grants` gefuehrt. Das ist das Rechtemodell,
 *    gegen das `can` prueft, und es gilt fuer Mensch, Gruppe, App und Agent.
 * 2. Ist das Subjekt eine App und die Ressource eine Tabelle oder View, wird die
 *    Freigabe zusaetzlich in Postgres gesetzt. Nur so sieht App A wirklich
 *    nichts von App B, auch wenn A sich falsch verhaelt.
 *
 * Wer freigeben will, braucht selbst `write` auf die Ressource. Man kann nur
 * weitergeben, was man selbst aendern darf.
 */

import { audited } from './audit';
import { requireAppPermission } from './apps';
import { can, requirePermission } from './can';
import { ConflictError, NotFoundError } from './errors';
import { PLATFORM_AGENT_TOOLS, PLATFORM_APP_TOOLS, PLATFORM_TARGET } from './events';
import { parseObjectResourceId } from './naming';
import { revokeGitCredentialsWithoutWrite } from './repo-access';
import type { DomainContext } from './context';
import { ANY, type Actor, type Grant, type ResourceRef, type SubjectRef, type Verb } from './types';

/**
 * Wer darf eine Freigabe auf diese Ressource vergeben oder widerrufen?
 *
 * Eine Tabelle, eine View und ein Tool gehoeren immer zu einer App — ihre
 * Ressourcen-Id beginnt mit dem App-Namen. Wer `write` auf die App hat,
 * entscheidet deshalb auch ueber ihre Objekte. Das haelt das Modell bei einem
 * Verb pro Ressourcenart und verhindert, dass die Wildcard '*' wandern muss.
 */
async function requireAuthorityOver(
  ctx: DomainContext,
  actor: Actor,
  resource: ResourceRef,
  verb: Verb,
): Promise<void> {
  // Eine Gruppe gehoert zu keiner App (Migration 0011). Wer sie aendern darf,
  // darf auch Rechte auf sie weitergeben — dieselbe Regel wie oben, nur ohne
  // den Umweg ueber eine besitzende App. Ohne diesen Zweig landete
  // `group:marketing` in `parseObjectResourceId` und waere ein Formatfehler.
  // Dasselbe gilt fuer eine Agent-Identitaet (Migration 0014).
  if (resource.kind === 'group' || resource.kind === 'agent') {
    await requirePermission(ctx, actor, verb, resource);
    return;
  }

  if (resource.kind === 'app') {
    if (resource.id === '*') {
      await requirePermission(ctx, actor, verb, resource);
      return;
    }
    const app = (await ctx.apps.findById(resource.id)) ?? (await ctx.apps.findByName(resource.id));
    if (app === null) throw new NotFoundError(`App "${resource.id}" does not exist`);
    await requireAppPermission(ctx, actor, verb, app);
    return;
  }

  const { appName, objectName } = parseObjectResourceId(resource.id, {
    allowDotInObject: resource.kind === 'tool',
  });

  // Die Plattform-Tools fuer Apps (ADR 0022 A, `tool:platform.<name>`)
  // gehoeren keiner App. Ueber sie entscheidet, wer ueber alle Apps
  // entscheidet: dasselbe Verb auf `app:*`, also die Plattform-Administration.
  // Ein Name ausserhalb der Liste ist kein Tool und wird nicht freigegeben.
  if (resource.kind === 'tool' && appName === PLATFORM_TARGET) {
    // Seit ADR 0024 auch `generate` und `embed` (Apps) und das Gedaechtnis
    // (`remember`, `recall`, Agents).
    if (!PLATFORM_APP_TOOLS.includes(objectName) && !PLATFORM_AGENT_TOOLS.includes(objectName)) {
      throw new NotFoundError(`the platform offers no tool "${objectName}" to apps`);
    }
    await requirePermission(ctx, actor, verb, { kind: 'app', id: '*' });
    return;
  }

  const owner = await ctx.apps.findByName(appName);
  if (owner === null) throw new NotFoundError(`App "${appName}" does not exist`);
  await requireAppPermission(ctx, actor, verb, owner);
}

export interface GrantInput {
  readonly actor: Actor;
  readonly subject: SubjectRef;
  readonly verb: Verb;
  readonly resource: ResourceRef;
  readonly correlationId?: string;
}

export async function grant(ctx: DomainContext, input: GrantInput): Promise<Grant> {
  return audited(
    ctx,
    {
      actor: input.actor,
      action: 'grant',
      resource: input.resource,
      detail: {
        subject: `${input.subject.kind}:${input.subject.id}`,
        verb: input.verb,
      },
      ...(input.correlationId === undefined ? {} : { correlationId: input.correlationId }),
    },
    async () => {
      await requireAuthorityOver(ctx, input.actor, input.resource, 'write');

      const existing = await ctx.grants.findActiveMatching({
        subject: input.subject,
        verb: input.verb,
        resource: input.resource,
      });
      if (existing !== null) {
        throw new ConflictError('this grant already exists');
      }

      const created = await ctx.grants.insert({
        subject: input.subject,
        verb: input.verb,
        resource: input.resource,
        grantedBy: `${input.actor.kind}:${input.actor.id}`,
      });

      // Erst die Zeile, dann Postgres: Scheitert Postgres, steht kurz eine
      // Zeile ohne Recht dort — das ist geschlossen, nicht offen. Die Zeile
      // wird dann sofort widerrufen (nicht geloescht, damit das Audit
      // stimmt), damit kein aktiver Eintrag ohne Recht stehen bleibt und ein
      // zweiter Versuch nicht am Unique-Index scheitert.
      try {
        await syncDatabaseGrant(ctx, created, 'grant');
      } catch (error) {
        await ctx.grants
          .revoke(created.id, GRANT_ROLLBACK_ACTOR, ctx.clock.now())
          .catch((cause: unknown) => {
            // Bleibt die Zeile aktiv, fehlt nur das Postgres-Recht: weiter
            // geschlossen. Ein Widerruf von Hand raeumt sie auf.
            console.error(`[grants] rollback of grant ${created.id} failed`, cause);
          });
        throw error;
      }

      return { value: created, detail: { grantId: created.id } };
    },
  );
}

/** Wer im Audit als Widerrufender steht, wenn eine Freigabe zurueckgerollt wird. */
export const GRANT_ROLLBACK_ACTOR = 'system:grant-rollback';

export interface RevokeInput {
  readonly actor: Actor;
  readonly grantId: string;
  readonly correlationId?: string;
}

/**
 * Widerruf wirkt sofort: die Zeile wird als widerrufen markiert (nicht
 * geloescht), und bei Tabellen und Views folgt ein REVOKE in Postgres. Es gibt
 * keinen Cache, der danach noch "erlaubt" sagt.
 */
export async function revoke(ctx: DomainContext, input: RevokeInput): Promise<Grant> {
  const target = await ctx.grants.findActiveById(input.grantId);
  if (target === null) {
    throw new NotFoundError(`active grant "${input.grantId}" does not exist`);
  }

  return audited(
    ctx,
    {
      actor: input.actor,
      action: 'revoke',
      resource: target.resource,
      detail: {
        grantId: target.id,
        subject: `${target.subject.kind}:${target.subject.id}`,
        verb: target.verb,
      },
      ...(input.correlationId === undefined ? {} : { correlationId: input.correlationId }),
    },
    async () => {
      await requireAuthorityOver(ctx, input.actor, target.resource, 'write');

      // Erst Postgres, dann die Zeile. Scheitert Postgres, bleibt die Zeile
      // aktiv und stimmt mit dem Recht in Postgres ueberein; der Widerruf
      // laesst sich wiederholen. Scheitert danach die Zeile, ist das Recht
      // in Postgres schon weg (geschlossen), und der naechste Versuch ist
      // harmlos, weil REVOKE in Postgres idempotent ist. Andersherum stuende
      // im Fehlerfall `revoked` in der Zeile, waehrend Postgres weiter
      // SELECT erlaubt — und kein zweiter Widerruf faende die Zeile mehr.
      await syncDatabaseGrant(ctx, target, 'revoke');

      const revoked = await ctx.grants.revoke(
        target.id,
        `${input.actor.kind}:${input.actor.id}`,
        ctx.clock.now(),
      );

      // Ein Widerruf von `write` auf Apps wirkt auch auf Git (ADR 0026, 5):
      // Zugaenge, deren Halter nun kein `write` mehr hat, werden beim
      // Anbieter widerrufen. Wirft nie; Fehler stehen im Audit-Log.
      let gitCredentialsRevoked = 0;
      if (revoked.verb === 'write' && revoked.resource.kind === 'app') {
        const appId = await appIdForGrant(ctx, revoked.resource.id);
        if (appId !== null) {
          gitCredentialsRevoked = await revokeGitCredentialsWithoutWrite(ctx, {
            actor: input.actor,
            ...(appId === ANY ? {} : { appId }),
            reason: `grant ${revoked.id} revoked`,
            ...(input.correlationId === undefined ? {} : { correlationId: input.correlationId }),
          });
        }
      }

      return { value: revoked, detail: { grantId: revoked.id, gitCredentialsRevoked } };
    },
  );
}

export async function listGrants(
  ctx: DomainContext,
  input: { actor: Actor; resource?: ResourceRef; subject?: SubjectRef; correlationId?: string },
): Promise<readonly Grant[]> {
  // Protokolliert wie `listApps`: Wer Freigaben lesen wollte und nicht durfte,
  // gehoert ins Audit-Log — gerade bei einem Agenten, der seine Grenzen sucht.
  return audited(
    ctx,
    {
      actor: input.actor,
      action: 'list_grants',
      resource: input.resource ?? { kind: 'app', id: '*' },
      ...(input.correlationId === undefined ? {} : { correlationId: input.correlationId }),
    },
    async () => {
      if (input.resource !== undefined) {
        await requireAuthorityOver(ctx, input.actor, input.resource, 'read');
        return { value: await ctx.grants.listForResource(input.resource) };
      }
      if (input.subject !== undefined) {
        const own = input.subject.kind === input.actor.kind && input.subject.id === input.actor.id;
        if (!own) {
          // Fremde Freigaben zu lesen ist selbst ein Recht; ohne Wildcard-read
          // auf Apps sieht man nur die eigenen.
          await requirePermission(ctx, input.actor, 'read', { kind: 'app', id: '*' });
        }
        return { value: await ctx.grants.listForSubjects([input.subject]) };
      }
      await requirePermission(ctx, input.actor, 'read', { kind: 'app', id: '*' });
      return { value: await ctx.grants.listAll(500) };
    },
  );
}

/**
 * Prueft ein Tool-Recht. Der Plattform-MCP ruft genau das vor jedem
 * Tool-Aufruf auf (DoD 6).
 */
export async function canCallTool(
  ctx: DomainContext,
  actor: Actor,
  toolResourceId: string,
): Promise<boolean> {
  return can(ctx, actor, 'execute', { kind: 'tool', id: toolResourceId });
}

/**
 * Setzt eine Freigabe zwischen Apps auf Postgres-Ebene durch. Nur dort, wo das
 * sinnvoll ist: App-Subjekt auf Tabelle oder View. Fuer Menschen, Gruppen und
 * Agents gibt es in Postgres kein Gegenstueck — bei ihnen prueft das Gateway
 * bzw. der MCP.
 */
async function syncDatabaseGrant(
  ctx: DomainContext,
  entry: Grant,
  direction: 'grant' | 'revoke',
): Promise<void> {
  if (entry.subject.kind !== 'app') return;
  if (entry.resource.kind !== 'table' && entry.resource.kind !== 'view') return;
  if (entry.verb !== 'read') return; // Schreibzugriff zwischen Apps gibt es in v1 nicht.

  // Beim Widerruf ist eine fehlende App kein Grund, die Zeile aktiv zu
  // lassen: Ohne App-Zeile kennt die Control Plane weder Rolle noch Schema,
  // es gibt in Postgres nichts, was sie zuruecknehmen koennte. Wuerde der
  // Widerruf hier werfen, liesse sich die Zeile nie mehr schliessen.
  const grantee = await ctx.apps.findByName(entry.subject.id);
  if (grantee === null) {
    if (direction === 'revoke') return;
    throw new NotFoundError(`App "${entry.subject.id}" does not exist`);
  }
  const { appName, objectName } = parseObjectResourceId(entry.resource.id);
  const owner = await ctx.apps.findByName(appName);
  if (owner === null) {
    if (direction === 'revoke') return;
    throw new NotFoundError(`App "${appName}" does not exist`);
  }

  const payload = { grantee: grantee.dbRole, schemaName: owner.schemaName, objectName };
  if (direction === 'grant') {
    await ctx.provisioner.grantSelect(payload);
  } else {
    await ctx.provisioner.revokeSelect(payload);
  }
}

/**
 * Die App-Id hinter einer Freigabe auf `app:<id oder name>`; `*` bleibt `*`.
 * `null`, wenn es die App nicht gibt: dann gibt es auch keinen Zugang.
 */
async function appIdForGrant(ctx: DomainContext, resourceId: string): Promise<string | null> {
  if (resourceId === ANY) return ANY;
  const app = (await ctx.apps.findById(resourceId)) ?? (await ctx.apps.findByName(resourceId));
  return app?.id ?? null;
}
