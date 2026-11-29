// Test fuer scripts/secrets-check.mjs:  node --test scripts/
//
// Riskant ist der Weg mit gitleaks: Vorher liefen die Pfad-Regeln (`.env*`,
// `infra/lokal/.agents/`) nur ohne gitleaks, und eine gestagte `.env` mit
// einem Wert, den gitleaks nicht kennt, ging durch. Der Test legt ein
// Wegwerf-Repo an und setzt ein falsches `gitleaks` auf den PATH, das immer
// "sauber" meldet.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "secrets-check.mjs");

function sandbox({ withGitleaks }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openapps-secrets-test-"));
  const repo = path.join(dir, "repo");
  const bin = path.join(dir, "bin");
  fs.mkdirSync(repo);
  fs.mkdirSync(bin);
  const run = (args) => {
    const res = spawnSync("git", args, { cwd: repo, encoding: "utf8" });
    assert.equal(res.status, 0, res.stderr);
  };
  run(["init", "-q"]);
  run(["config", "user.email", "test@example.invalid"]);
  run(["config", "user.name", "test"]);
  if (withGitleaks) {
    // Meldet eine moderne Version und findet nie etwas.
    fs.writeFileSync(
      path.join(bin, "gitleaks"),
      '#!/bin/sh\nif [ "$1" = version ]; then echo 8.21.0; fi\nexit 0\n',
      { mode: 0o755 },
    );
  }
  const env = {
    ...process.env,
    PATH: withGitleaks ? `${bin}${path.delimiter}${process.env.PATH}` : process.env.PATH,
  };
  const check = (args) =>
    spawnSync(process.execPath, [SCRIPT, ...args], { cwd: repo, env, encoding: "utf8" });
  return { repo, run, check, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

function stage(box, rel, content) {
  const abs = path.join(box.repo, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
  box.run(["add", "-f", rel]);
}

for (const withGitleaks of [true, false]) {
  const label = withGitleaks ? "mit gitleaks" : "ohne gitleaks";

  test(`${label}: eine gestagte .env blockiert den Commit`, () => {
    const box = sandbox({ withGitleaks });
    try {
      stage(box, "apps/x/.env", "SOME_VALUE=not-a-known-token-format\n");
      const res = box.check(["--staged"]);
      assert.equal(res.status, 1, res.stderr);
      assert.match(res.stderr, /apps\/x\/\.env\s+\[env-file\]/);
      // Den Wert gibt die Pruefung nie aus.
      assert.doesNotMatch(res.stderr, /not-a-known-token-format/);
    } finally {
      box.cleanup();
    }
  });

  test(`${label}: Zugangsdaten unter infra/lokal/.agents/ blockieren`, () => {
    const box = sandbox({ withGitleaks });
    try {
      stage(box, "infra/lokal/.agents/agent.json", "{}\n");
      const res = box.check(["--staged"]);
      assert.equal(res.status, 1, res.stderr);
      assert.match(res.stderr, /\[local-agent-credentials\]/);
    } finally {
      box.cleanup();
    }
  });

  test(`${label}: auch im Arbeitsbaum-Modus`, () => {
    const box = sandbox({ withGitleaks });
    try {
      stage(box, ".env.production", "X=1\n");
      const res = box.check([]);
      assert.equal(res.status, 1, res.stderr);
      assert.match(res.stderr, /\.env\.production\s+\[env-file\]/);
    } finally {
      box.cleanup();
    }
  });

  test(`${label}: .env.example und normale Dateien gehen durch`, () => {
    const box = sandbox({ withGitleaks });
    try {
      stage(box, ".env.example", "X=\n");
      stage(box, "src/index.ts", "export const x = 1;\n");
      const res = box.check(["--staged"]);
      assert.equal(res.status, 0, res.stderr);
    } finally {
      box.cleanup();
    }
  });
}
