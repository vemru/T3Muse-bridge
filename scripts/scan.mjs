import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync } from "node:fs";

const files = execFileSync("git", ["ls-files", "-co", "--exclude-standard", "-z"], {
  encoding: "utf8",
}).split("\0");
const patterns = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----|AKIA[A-Z\d]{16}|gh[pousr]_[\w]{20,}|github_pat_[\w]{20,}|xox[baprs]-[\w-]{10,}/,
  /\bBearer\s+[\w.~+/-]{20,}|eyJ[\w-]{10,}\.eyJ[\w-]{10,}\.[\w-]{10,}/i,
  /(?:auth[_-]?token|api[_-]?key|password|client[_-]?secret|access[_-]?token)["']?\s*[:=]\s*(?:process\.env\.[A-Z_]+\s*\?\?\s*)?["'][\w.~+/-]{12,}["']/i,
  /^\s*(?:BRIDGE_AUTH_TOKEN|API_KEY|PASSWORD|ACCESS_TOKEN)=[\w.~+/-]{8,}/i,
  /https?:\/\/[^\s/]+:[^\s/]+@|[\w-]+\.(?:ts\.net|trycloudflare\.com|ngrok-free\.app)\b/i,
];
for (const file of files) {
  if (!file || !existsSync(file) || !lstatSync(file).isFile()) continue;
  const lines = readFileSync(file, "utf8").split("\n");
  lines.forEach((line, i) => {
    if (patterns.some((p) => p.test(line))) {
      console.error(`Possible secret in ${file}:${i + 1} (redacted)`);
      process.exitCode = 1;
    }
  });
}
