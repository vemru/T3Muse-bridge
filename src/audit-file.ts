import { randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, parse, resolve, sep } from "node:path";

const DAY = 86_400_000;
const MAX_BYTES = 1024 * 1024;
const MAX_FILES = 31;
const NAME = "requests.jsonl";
const ARCHIVE = /^requests\.jsonl\.\d+\.[a-f0-9-]{36}$/;

function privateDirectory(path: string) {
  const absolute = resolve(path);
  let current = parse(absolute).root;
  for (const part of absolute.slice(current.length).split(sep)) {
    current = join(current, part);
    if (!lstatSync(current, { throwIfNoEntry: false })) mkdirSync(current, { mode: 0o700 });
    if (!lstatSync(current).isDirectory()) throw new Error("Unsafe state directory");
  }
  const st = lstatSync(absolute);
  if (absolute === parse(absolute).root || st.uid !== process.getuid?.())
    throw new Error("Unsafe state directory owner");
  chmodSync(absolute, 0o700);
  return absolute;
}

function checkedFile(path: string) {
  const st = lstatSync(path, { throwIfNoEntry: false });
  if (st && (!st.isFile() || st.nlink !== 1 || st.uid !== process.getuid?.()))
    throw new Error("Unsafe audit file");
  return st;
}

export class RequestAuditFile {
  readonly path: string;
  private readonly now: () => number;
  private readonly maxBytes: number;
  private lastDay = -1;

  constructor(options: { directory: string; now?: () => number; maxBytes?: number }) {
    this.path = join(privateDirectory(options.directory), NAME);
    this.now = options.now ?? Date.now;
    this.maxBytes = options.maxBytes ?? MAX_BYTES;
    this.maintain(0);
  }

  private maintain(bytes: number) {
    const directory = dirname(this.path);
    if (!lstatSync(directory).isDirectory()) throw new Error("Unsafe state directory");
    const now = this.now();
    const day = Math.floor(now / DAY);
    const cutoff = (day - 29) * DAY;
    const st = checkedFile(this.path);
    const rotate = st && (st.size + bytes > this.maxBytes || st.mtimeMs < day * DAY);
    if (rotate) {
      if (st.mtimeMs < cutoff) unlinkSync(this.path);
      else renameSync(this.path, `${this.path}.${now}.${randomUUID()}`);
    }
    if (!rotate && day === this.lastDay) return;
    this.lastDay = day;
    const archives = readdirSync(directory)
      .filter((name) => ARCHIVE.test(name))
      .map((name) => join(directory, name))
      .map((path) => ({ path, time: checkedFile(path)?.mtimeMs ?? 0 }))
      .sort((a, b) => b.time - a.time);
    for (const [index, file] of archives.entries()) {
      if (file.time < cutoff || index >= MAX_FILES - 1) unlinkSync(file.path);
    }
  }

  append(line: string) {
    const bytes = Buffer.byteLength(line);
    if (bytes > this.maxBytes) throw new Error("Oversize audit record");
    this.maintain(bytes);
    const fd = openSync(
      this.path,
      constants.O_WRONLY |
        constants.O_CREAT |
        constants.O_APPEND |
        constants.O_NOFOLLOW |
        constants.O_NONBLOCK,
      0o600,
    );
    try {
      const st = fstatSync(fd);
      if (!st.isFile() || st.nlink !== 1 || st.uid !== process.getuid?.())
        throw new Error("Unsafe audit file");
      if ((st.mode & 0o777) !== 0o600) fchmodSync(fd, 0o600);
      writeFileSync(fd, line);
    } finally {
      closeSync(fd);
    }
  }
}

export function auditStateDirectory() {
  const base = process.env.XDG_STATE_HOME;
  return join(
    base && isAbsolute(base) ? base : join(homedir(), ".local", "state"),
    "muse-laptop-bridge",
  );
}
