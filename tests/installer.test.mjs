// Offline test for scripts/install-power-helper.sh --print-unit: renders a root
// unit without root, without touching /etc or systemd.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("--print-unit prints a root unit without touching the system", () => {
  const out = execFileSync("bash", ["scripts/install-power-helper.sh", "--print-unit"], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  assert.match(out, /^User=root$/m);
  assert.match(out, /^Group=\S+$/m);
  assert.doesNotMatch(out, /@BRIDGE_USER@/);
  assert.match(out, /^ExecStart=\/usr\/bin\/node \/usr\/local\/libexec\/muse-power-helper\.js$/m);
  assert.match(out, /^RuntimeDirectory=muse-power$/m);
  assert.match(out, /^NoNewPrivileges=yes$/m);
  assert.match(out, /^RestrictAddressFamilies=AF_UNIX$/m);
});
