/**
 * semgrep — Sicherheits-Regelmenge. Deterministisch. ERROR und WARNING aus der
 * Sicherheits-Regelmenge blockieren; INFO ist ein Hinweis.
 */

import type { Finding, ReviewInput, ReviewStep, ScannerProcess, StepResult } from '../types';

export const SEMGREP_STEP = 'semgrep';

interface SemgrepResult {
  readonly check_id?: string;
  readonly path?: string;
  readonly start?: { readonly line?: number };
  readonly extra?: { readonly message?: string; readonly severity?: string };
}

export function semgrepStep(process: ScannerProcess): ReviewStep {
  return {
    name: SEMGREP_STEP,
    kind: 'deterministic',
    async run(input: ReviewInput): Promise<StepResult> {
      const output = await process.run({ repoDir: input.repoDir });
      const step = { step: SEMGREP_STEP, kind: 'deterministic' as const };

      // Kein verwertbarer Lauf (Zeitgrenze, Signal, Repo-Konfiguration):
      // blockiert, ohne den Bericht anzusehen. Ein halber Bericht nach einem
      // Abbruch ist kein Nachweis.
      if (output.failure !== undefined) {
        return {
          ...step,
          findings: [],
          error: `semgrep did not run to completion: ${output.failure}`,
        };
      }
      // 0 = gelaufen (ohne `--error` auch mit Funden), 1 = Funde. Alles
      // andere heisst: der Scanner selbst ist gescheitert, und das blockiert.
      if (output.exitCode !== 0 && output.exitCode !== 1) {
        return {
          ...step,
          findings: safeParse(output.stdout),
          error: `semgrep exited with code ${output.exitCode}: ${output.stderr ?? ''}`.trim(),
        };
      }
      // Ab hier lief der Scanner durch. Unser Aufruf schreibt immer einen
      // JSON-Bericht; fehlt er oder ist er unlesbar, ist das ein Fehler und
      // kein „nichts gefunden".
      if (output.stdout.trim() === '') {
        return {
          ...step,
          findings: [],
          error: `semgrep exited with code ${output.exitCode} but wrote no report`,
        };
      }
      let findings: readonly Finding[];
      try {
        findings = parseSemgrepReport(output.stdout);
      } catch (cause) {
        return {
          ...step,
          findings: [],
          error: `semgrep exited with code ${output.exitCode}: ${reason(cause)}`,
        };
      }
      // Code 1 heisst „Funde". Ohne einen einzigen im Bericht ist das ein
      // Widerspruch, und der blockiert.
      if (output.exitCode === 1 && findings.length === 0) {
        return {
          ...step,
          findings,
          error: 'semgrep exited with code 1 but its report lists no findings',
        };
      }
      return { ...step, findings };
    },
  };
}

function safeParse(stdout: string): readonly Finding[] {
  try {
    return parseSemgrepReport(stdout);
  } catch {
    return [];
  }
}

function reason(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

export function parseSemgrepReport(stdout: string): readonly Finding[] {
  const trimmed = stdout.trim();
  if (trimmed === '') return [];

  let payload: unknown;
  try {
    payload = JSON.parse(trimmed);
  } catch {
    throw new Error('semgrep report is not valid JSON');
  }

  const results = (payload as { results?: unknown }).results;
  if (!Array.isArray(results)) {
    throw new Error('semgrep report has no results field');
  }

  return results.map((raw): Finding => {
    const result = raw as SemgrepResult;
    const severity = (result.extra?.severity ?? 'ERROR').toUpperCase();
    const base = {
      step: SEMGREP_STEP,
      severity: severity === 'INFO' ? ('info' as const) : ('blocking' as const),
      code: `semgrep.${result.check_id ?? 'unknown'}`,
      message: result.extra?.message ?? 'semgrep finding',
    };
    return {
      ...base,
      ...(result.path === undefined ? {} : { path: result.path }),
      ...(result.start?.line === undefined ? {} : { line: result.start.line }),
    };
  });
}
