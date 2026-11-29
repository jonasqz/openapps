/**
 * Was die Plattform selbst noch braucht (ADR 0026, 3). Zuerst als Tool
 * (`get_setup_status`), dann auf Home fuer Betreiber.
 *
 * Jeder Punkt hat einen Zustand und einen Satz: was fehlt und wo man es
 * eintraegt. **Nie ein Wert aus der Env**, nur ob etwas gesetzt ist. Die
 * Saetze zur Code-Ablage kommen aus dem Adapter (`RepositoryBackend.setup`),
 * weil nur er weiss, welche Variablen er liest; die Domaene kennt keinen
 * Anbieternamen.
 *
 * Wer darf? `read` auf `app:*`, dieselbe Freigabe wie die Sicht auf alle
 * Freigaben (`list_grants` mit `all`). Der Status beschreibt die ganze
 * Installation, nicht eine App, und gehoert deshalb zu denen, die die ganze
 * Installation sehen. Default-Deny: ohne diese Freigabe `permission_denied`.
 */

import { audited } from './audit';
import { requirePermission } from './can';
import { modelStatus } from './models';
import type { DomainContext } from './context';
import { ANY, type Actor } from './types';

export const SETUP_ITEM_IDS = [
  'code_storage',
  'agent_write_access',
  'model_provider',
  'scanner_gitleaks',
  'scanner_semgrep',
] as const;

export type SetupItemId = (typeof SETUP_ITEM_IDS)[number];

export interface SetupItem {
  readonly id: SetupItemId;
  readonly title: string;
  readonly state: 'done' | 'missing' | 'optional';
  readonly detail: string;
}

export interface SetupStatus {
  /** Kein Punkt `missing`. `optional` haelt nichts auf. */
  readonly complete: boolean;
  readonly items: readonly SetupItem[];
}

export async function getSetupStatus(
  ctx: DomainContext,
  input: { actor: Actor; correlationId?: string },
): Promise<SetupStatus> {
  return audited(
    ctx,
    {
      actor: input.actor,
      action: 'get_setup_status',
      resource: { kind: 'app', id: ANY },
      ...(input.correlationId === undefined ? {} : { correlationId: input.correlationId }),
    },
    async () => {
      await requirePermission(ctx, input.actor, 'read', { kind: 'app', id: ANY });

      const repo = ctx.repositories.setup();
      const items: SetupItem[] = [
        {
          id: 'code_storage',
          title: 'Code storage',
          state: repo.connected ? 'done' : 'missing',
          detail: repo.storageDetail,
        },
        {
          id: 'agent_write_access',
          title: 'Write access for agents',
          state: repo.writeAccess,
          detail: repo.writeAccessDetail,
        },
        modelItem(ctx),
        await scannerItem(ctx, 'gitleaks', 'GITLEAKS_BINARY'),
        await scannerItem(ctx, 'semgrep', 'SEMGREP_BINARY'),
      ];
      const complete = items.every((item) => item.state !== 'missing');
      return {
        value: { complete, items },
        detail: { complete, missing: items.filter((i) => i.state === 'missing').map((i) => i.id) },
      };
    },
  );
}

function modelItem(ctx: DomainContext): SetupItem {
  const status = modelStatus(ctx);
  const base = { id: 'model_provider' as const, title: 'Model provider' };
  if (status.problems.length > 0) {
    return {
      ...base,
      state: 'missing',
      detail: `The model settings do not hold: ${status.problems.join(' ')}`,
    };
  }
  if (status.chat === 'configured' || status.embedding === 'configured') {
    return {
      ...base,
      state: 'done',
      detail: `Chat model ${status.chat === 'configured' ? 'configured' : 'not configured'}, embedding model ${
        status.embedding === 'configured' ? 'configured' : 'not configured'
      }.`,
    };
  }
  return {
    ...base,
    state: 'optional',
    detail:
      'No model is configured, so summaries, platform agents and generate stay off; everything else works. ' +
      'To turn them on, set OPENAPPS_CHAT_PROVIDER, OPENAPPS_CHAT_MODEL and OPENAPPS_CHAT_API_KEY ' +
      '(and OPENAPPS_EMBEDDING_* for embeddings) in the env of the control plane and restart it.',
  };
}

async function scannerItem(
  ctx: DomainContext,
  scanner: 'gitleaks' | 'semgrep',
  envName: string,
): Promise<SetupItem> {
  const base = { id: `scanner_${scanner}` as const, title: `Scanner ${scanner}` };
  let found: boolean | null = null;
  try {
    found = ctx.scanners === undefined ? null : await ctx.scanners.available(scanner);
  } catch {
    found = null;
  }
  if (found === true) {
    return { ...base, state: 'done', detail: `${scanner} was found; the review gate runs it.` };
  }
  return {
    ...base,
    state: 'missing',
    detail:
      `${scanner} ${found === null ? 'could not be checked' : 'was not found'}. ` +
      `Install it in the control plane image or set ${envName} to its path. ` +
      'Without it the review gate blocks every deploy.',
  };
}
