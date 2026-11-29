import { requireUser } from '@openapps/sdk/next';

/**
 * Wer die Seite gerade ansieht, nur im Server. Prueft die Gateway-Signatur
 * (`requireUser`) und wirft ohne sie (401): keine anonyme Seite, auch nicht
 * ohne persoenliche Daten. Kein Rechte-Code: Ob die Person die App sehen darf,
 * hat das Gateway entschieden.
 */
export async function viewerId(): Promise<string> {
  return (await requireUser()).id;
}
