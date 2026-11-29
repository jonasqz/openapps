/**
 * gitleaks — Secret-Scan. Deterministisch: jeder Fund blockiert (DoD 4).
 *
 * Der Prozessaufruf steckt hinter `ScannerProcess` und ist in v1 ein Stub.
 * Das Lesen des Berichts ist echt, weil genau daran haengt, ob ein
 * eingebautes Secret erkannt wird.
 */

import type { Finding, ReviewInput, ReviewStep, ScannerProcess, StepResult } from '../types';

export const GITLEAKS_STEP = 'gitleaks';

interface GitleaksRecord {
  readonly RuleID?: string;
  readonly Description?: string;
  readonly File?: string;
  readonly StartLine?: number;
}

export function gitleaksStep(process: ScannerProcess): ReviewStep {
  return {
    name: GITLEAKS_STEP,
    kind: 'deterministic',
    async run(input: ReviewInput): Promise<StepResult> {
      const output = await process.run({ repoDir: input.repoDir });
      const step = { step: GITLEAKS_STEP, kind: 'deterministic' as const };

      // Kein verwertbarer Lauf (Zeitgrenze, Signal, Repo-Konfiguration):
      // blockiert, ohne den Bericht anzusehen. Ein halber Bericht nach einem
      // Abbruch ist kein Nachweis.
      if (output.failure !== undefined) {
        return {
          ...step,
          findings: [],
          error: `gitleaks did not run to completion: ${output.failure}`,
        };
      }
      // 0 = nichts gefunden, 1 = Funde. Alles andere heisst: der
      // Scanner selbst ist gescheitert, und das blockiert.
      if (output.exitCode !== 0 && output.exitCode !== 1) {
        return {
          ...step,
          findings: safeParse(output.stdout),
          error: `gitleaks exited with code ${output.exitCode}: ${output.stderr ?? ''}`.trim(),
        };
      }
      // Ab hier lief der Scanner durch. Unser Aufruf schreibt immer einen
      // JSON-Bericht; fehlt er oder ist er unlesbar, ist das ein Fehler und
      // kein „nichts gefunden".
      if (output.stdout.trim() === '') {
        return {
          ...step,
          findings: [],
          error: `gitleaks exited with code ${output.exitCode} but wrote no report`,
        };
      }
      let findings: readonly Finding[];
      try {
        findings = parseGitleaksReport(output.stdout);
      } catch (cause) {
        return {
          ...step,
          findings: [],
          error: `gitleaks exited with code ${output.exitCode}: ${reason(cause)}`,
        };
      }
      // Code 1 heisst „Funde". Ohne einen einzigen im Bericht ist das ein
      // Widerspruch, und der blockiert.
      if (output.exitCode === 1 && findings.length === 0) {
        return {
          ...step,
          findings,
          error: 'gitleaks exited with code 1 but its report lists no findings',
        };
      }
      return { ...step, findings };
    },
  };
}

function safeParse(stdout: string): readonly Finding[] {
  try {
    return parseGitleaksReport(stdout);
  } catch {
    return [];
  }
}

function reason(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

export function parseGitleaksReport(stdout: string): readonly Finding[] {
  const trimmed = stdout.trim();
  if (trimmed === '') return [];

  let records: unknown;
  try {
    records = JSON.parse(trimmed);
  } catch {
    // Unlesbarer Bericht ist ein Scanner-Fehler, kein "nichts gefunden".
    throw new Error('gitleaks report is not valid JSON');
  }
  if (!Array.isArray(records)) {
    throw new Error('gitleaks report is not a list');
  }

  return records.map((raw): Finding => {
    const record = raw as GitleaksRecord;
    const base = {
      step: GITLEAKS_STEP,
      // Jedes Secret blockiert. Es gibt keine Abstufung.
      severity: 'blocking' as const,
      code: `gitleaks.${record.RuleID ?? 'secret'}`,
      message: record.Description ?? 'secret found in the code',
    };
    return {
      ...base,
      ...(record.File === undefined ? {} : { path: record.File }),
      ...(record.StartLine === undefined ? {} : { line: record.StartLine }),
    };
  });
}
