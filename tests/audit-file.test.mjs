import assert from "node:assert/strict";
import {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { RequestAuditFile } from "../dist/audit-file.js";

function setup(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "audit-test-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}
const posix = { skip: process.platform === "win32" };
test("audit enforces private modes and bounds size and file count", posix, (t) => {
  const directory = join(setup(t), "state");
  const audit = new RequestAuditFile({ directory, maxBytes: 80 });
  for (let i = 0; i < 35; i++) audit.append(`${"a".repeat(45)}\n`);
  assert.equal(lstatSync(directory).mode & 0o777, 0o700);
  assert.equal(readdirSync(directory).length, 31);
  for (const f of readdirSync(directory)) {
    const st = lstatSync(join(directory, f));
    assert.equal(st.mode & 0o777, 0o600);
    assert.equal(st.size, 46);
  }
});
test("audit rolls at UTC day change and prunes expired data on restart", posix, (t) => {
  const directory = join(setup(t), "state");
  let now = Date.now();
  const options = { directory, now: () => now };
  const audit = new RequestAuditFile(options);
  audit.append("first\n");
  now += 86400000;
  audit.append("second\n");
  assert.equal(readFileSync(audit.path, "utf8"), "second\n");
  assert.equal(readdirSync(directory).length, 2);
  const unrelated = `${audit.path}.notes`;
  writeFileSync(unrelated, "keep");
  now += 31 * 86400000;
  const next = new RequestAuditFile(options);
  assert.deepEqual(readdirSync(directory), ["requests.jsonl.notes"]);
  next.append("fresh\n");
  assert.equal(readFileSync(next.path, "utf8"), "fresh\n");
});
test("audit refuses symlinks and hard links", posix, (t) => {
  const root = setup(t);
  const target = join(root, "target");
  mkdirSync(target);
  symlinkSync(target, join(root, "link"));
  assert.throws(() => new RequestAuditFile({ directory: join(root, "link", "child") }));
  const outside = join(root, "outside");
  const audit = new RequestAuditFile({ directory: join(root, "state") });
  symlinkSync(outside, audit.path);
  assert.throws(() => audit.append("blocked"));
  assert.equal(existsSync(outside), false);
  writeFileSync(outside, "keep");
  const second = new RequestAuditFile({ directory: join(root, "second") });
  linkSync(outside, second.path);
  assert.throws(() => second.append("blocked"));
  assert.equal(readFileSync(outside, "utf8"), "keep");
});
