/**
 * Die Scanner als Prozessaufruf. Das ist die Stelle, die im Gerüst ein Stub
 * sein darf: `ScannerProcess` hat eine klare Schnittstelle, und das Lesen der
 * Ausgabe sowie die Zusammenfuehrung im Gate sind echt.
 *
 * Laeuft der Scanner nicht, liefert diese Implementierung einen Exit-Code
 * ausserhalb von 0/1 — und das Gate blockiert. Fehlende Pruefung ist keine
 * bestandene Pruefung.
 */

import { spawn } from 'node:child_process';
import { access, constants, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, isAbsolute, join, relative } from 'node:path';
import type { ScannerAvailability } from '../domain/ports';
import type { ScannerOutput, ScannerProcess } from '../domain/review-gate/types';

/** Ein eigenes, leeres Verzeichnis je Lauf, ausserhalb der Arbeitskopie. */
export interface ScannerWorkspace {
  /** Leer und nur fuer diesen Lauf; der Scanner laeuft mit ihm als `cwd`. */
  readonly dir: string;
}

export interface CommandScannerOptions {
  readonly command: string;
  readonly args: (repoDir: string, workspace: ScannerWorkspace) => readonly string[];
  readonly timeoutMs?: number;
  /**
   * Dateinamen, die in der Arbeitskopie nicht vorkommen duerfen, weil der
   * Scanner sie selbst liest und sich damit vom geprueften Repo abschalten
   * liesse. Ein Fund blockiert, bevor der Scanner startet.
   */
  readonly forbiddenRepoFiles?: readonly string[];
  /** Legt vor dem Lauf Dateien im Arbeitsverzeichnis an, etwa eine Konfiguration. */
  readonly prepare?: (workspace: ScannerWorkspace) => Promise<void>;
}

export function createCommandScanner(options: CommandScannerOptions): ScannerProcess {
  return {
    async run({ repoDir }): Promise<ScannerOutput> {
      if (options.forbiddenRepoFiles !== undefined && options.forbiddenRepoFiles.length > 0) {
        const found = await findFiles(repoDir, new Set(options.forbiddenRepoFiles));
        if (found.length > 0) {
          return {
            exitCode: -1,
            stdout: '',
            failure:
              `the repo contains scanner configuration the platform does not accept: ${found.join(', ')}. ` +
              'Remove it; the review gate decides what is scanned.',
          };
        }
      }
      // Nicht in der Arbeitskopie laufen: Beide Scanner lesen Dateien aus
      // ihrem Arbeitsverzeichnis (`.gitleaksignore`, `.semgrepignore`).
      const dir = await mkdtemp(join(tmpdir(), 'openapps-scan-'));
      try {
        const workspace = { dir };
        await options.prepare?.(workspace);
        return await runCommand(
          options.command,
          options.args(repoDir, workspace),
          dir,
          options.timeoutMs ?? 120_000,
        );
      } finally {
        await rm(dir, { recursive: true, force: true }).catch(() => undefined);
      }
    },
  };
}

/**
 * Die Konfiguration, mit der gitleaks laeuft: die eingebauten Regeln, nichts
 * aus dem Repo. Ein ausdrueckliches `--config` hat Vorrang vor einer
 * `.gitleaks.toml` in der Quelle.
 */
export const GITLEAKS_PLATFORM_CONFIG = [
  'title = "openapps review gate"',
  '',
  '[extend]',
  'useDefault = true',
  '',
].join('\n');

/** gitleaks mit JSON-Bericht auf stdout. */
export function gitleaksScanner(binary = 'gitleaks'): ScannerProcess {
  return createCommandScanner({
    command: binary,
    // gitleaks liest `.gitleaksignore` auch aus der Quelle selbst; ein Flag,
    // das das abschaltet, gibt es nicht. Also darf die Datei nicht da sein.
    forbiddenRepoFiles: ['.gitleaks.toml', '.gitleaksignore'],
    prepare: async ({ dir }) => {
      await writeFile(join(dir, 'gitleaks.toml'), GITLEAKS_PLATFORM_CONFIG, { mode: 0o600 });
    },
    args: (repoDir, { dir }) => [
      'detect',
      // Die Arbeitskopie ist ein entpackter Commit ohne `.git`. Ohne diesen
      // Schalter sucht gitleaks eine Historie und bricht ab.
      '--no-git',
      '--no-banner',
      '--config',
      join(dir, 'gitleaks.toml'),
      // Das leere Arbeitsverzeichnis, nicht das Repo: kein Ignore-File.
      '--gitleaks-ignore-path',
      dir,
      '--report-format',
      'json',
      '--report-path',
      '-',
      '--source',
      repoDir,
    ],
  });
}

/** semgrep mit der Sicherheits-Regelmenge. */
export function semgrepScanner(binary = 'semgrep'): ScannerProcess {
  return createCommandScanner({
    command: binary,
    // `.semgrepignore` nimmt semgrep aus dem Projekt; abschalten laesst es
    // sich nicht verlaesslich per Flag.
    forbiddenRepoFiles: ['.semgrepignore'],
    args: (repoDir) => [
      '--config',
      'p/security-audit',
      '--json',
      '--quiet',
      // `nosemgrep`-Kommentare im geprueften Code zaehlen nicht.
      '--disable-nosem',
      '--metrics=off',
      repoDir,
    ],
  });
}

/** Verzeichnisse, die beim Suchen nach verbotenen Dateien nicht betreten werden. */
const SKIP_DIRS = new Set(['node_modules', '.git']);

async function findFiles(root: string, names: ReadonlySet<string>): Promise<string[]> {
  const found: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      // Ein unlesbares Verzeichnis meldet der Scanner selbst.
      return;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (names.has(entry.name)) found.push(relative(root, full));
      if (entry.isDirectory() && !SKIP_DIRS.has(entry.name)) await walk(full);
    }
  };
  await walk(root);
  return found.sort();
}

function runCommand(
  command: string,
  args: readonly string[],
  cwd: string,
  timeoutMs: number,
): Promise<ScannerOutput> {
  return new Promise((resolve) => {
    const child = spawn(command, [...args], { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);

    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', (error: Error) => {
      clearTimeout(timer);
      // Nicht installiert, nicht ausfuehrbar: ein Fehler, der blockiert.
      resolve({
        exitCode: 127,
        stdout: '',
        stderr: `${error.message}${stderr}`,
        failure: `could not start ${command}: ${error.message}`,
      });
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      // Nach einem Abbruch ist `code` null. Frueher wurde daraus 1, also
      // „Funde", und ein leerer Bericht las sich als „nichts gefunden" —
      // ein Scanner, der nicht fertig wurde, liess den Deploy durch.
      if (timedOut) {
        resolve({ exitCode: -1, stdout, stderr, failure: `aborted after ${timeoutMs} ms` });
        return;
      }
      if (code === null) {
        resolve({
          exitCode: -1,
          stdout,
          stderr,
          failure: `terminated by signal ${signal ?? 'unknown'}`,
        });
        return;
      }
      resolve({ exitCode: code, stdout, stderr });
    });
  });
}

/**
 * Wird das Programm gefunden? Fuer `get_setup_status` (ADR 0026, 3). Sucht
 * wie die Shell: ein Pfad mit `/` direkt, sonst in jedem Eintrag von `PATH`.
 * Startet nichts; ausfuehrbar heisst hier nur „Datei mit x-Bit“.
 */
export async function binaryAvailable(
  binary: string,
  pathVariable: string | undefined = process.env.PATH,
): Promise<boolean> {
  const executable = async (file: string): Promise<boolean> =>
    access(file, constants.X_OK).then(
      () => true,
      () => false,
    );
  if (binary.includes('/')) return isAbsolute(binary) ? executable(binary) : false;
  for (const dir of (pathVariable ?? '').split(delimiter)) {
    if (dir !== '' && (await executable(join(dir, binary)))) return true;
  }
  return false;
}

export function createScannerAvailability(binaries: {
  readonly gitleaks: string;
  readonly semgrep: string;
}): ScannerAvailability {
  return { available: (scanner) => binaryAvailable(binaries[scanner]) };
}
