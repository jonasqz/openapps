/**
 * Wer ruft das Tool? Ein Agent hat eine eigene Identitaet (OAuth-Client), und
 * sie ist dasselbe Subjekt wie ein Mensch — nur mit `kind: 'agent'`. Damit
 * gilt fuer ihn dasselbe Rechtemodell, ohne Sonderfall.
 */

import {
  authenticateAgent,
  hashAgentSecret,
  type Actor,
  type DomainContext,
} from '@openapps/control-plane/domain';

export class UnauthenticatedError extends Error {
  constructor(message = 'unknown or disabled client') {
    super(message);
    this.name = 'UnauthenticatedError';
  }
}

/**
 * Secrets werden nur als Hash gespeichert und nur als Hash verglichen. Die
 * Funktion selbst liegt in der Domaene — dort entsteht das Secret, und
 * Anlegen und Pruefen duerfen nicht auseinanderlaufen.
 */
export const hashClientSecret = hashAgentSecret;

/**
 * Die Pruefung selbst steht in der Domaene (`authenticateAgent`), weil auch
 * `POST /api/git/credentials` sie braucht (ADR 0026): eine Pruefung, nicht zwei.
 */
export async function actorForClient(
  ctx: DomainContext,
  clientId: string,
  clientSecret: string,
): Promise<Actor> {
  const actor = await authenticateAgent(ctx, clientId, clientSecret);
  if (actor === null) throw new UnauthenticatedError();
  return actor;
}
