import { mkdirSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import {
  CHANGES_MAX_FILES,
  type Changes,
  type FileChange,
  truncateExcerpt,
} from "@pi-lot/protocol";
import { log } from "./log.ts";

export async function git(cwd: string, args: string[]): Promise<{ ok: boolean; stdout: string }> {
  const proc = Bun.spawn(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0) {
    log.debug("git.failed", { cwd, args, code, stderr: stderr.trim() });
  }
  return { ok: code === 0, stdout: stdout.trim() };
}

export async function repoRoot(cwd: string): Promise<string | null> {
  const result = await git(cwd, ["rev-parse", "--show-toplevel"]);
  return result.ok ? result.stdout : null;
}

export async function currentBranch(cwd: string): Promise<string | null> {
  const result = await git(cwd, ["branch", "--show-current"]);
  return result.ok && result.stdout.length > 0 ? result.stdout : null;
}

export interface Worktree {
  path: string;
  cwd: string;
  branch: string;
  base: string;
  commit: string;
}

async function hasRef(top: string, ref: string): Promise<boolean> {
  return (await git(top, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`])).ok;
}

// The base is the remote's branch as last fetched, so a session never starts from whatever
// the user has checked out; the local branch, or HEAD, when the repository has no remote.
async function baseRef(top: string, branch: string | undefined): Promise<string> {
  if (branch === undefined) {
    return (await hasRef(top, "origin/HEAD")) ? "origin/HEAD" : "HEAD";
  }
  for (const ref of [`origin/${branch}`, `refs/heads/${branch}`]) {
    if (await hasRef(top, ref)) {
      return ref;
    }
  }
  throw new Error(`base branch ${branch} not found`);
}

export async function createWorktree(options: {
  cwd: string;
  root: string;
  sessionId: string;
  baseBranch?: string | undefined;
}): Promise<Worktree | null> {
  const top = await repoRoot(options.cwd);
  if (top === null) {
    return null;
  }
  const base = await baseRef(top, options.baseBranch);
  const path = join(options.root, basename(top), options.sessionId);
  const branch = `pi-lot/${options.sessionId}`;
  mkdirSync(dirname(path), { recursive: true });
  const added = await git(top, ["worktree", "add", "-b", branch, path, base]);
  if (!added.ok) {
    throw new Error("git worktree add failed");
  }
  const commit = (await git(path, ["rev-parse", "HEAD"])).stdout;
  log.info("worktree.created", { path, branch, base, commit });
  return { path, cwd: join(path, relative(top, options.cwd)), branch, base, commit };
}

// Past this size an untracked file's lines are not counted.
const COUNTED_MAX_BYTES = 1 << 20;

const PATH_MAX_CHARS = 1024;

async function untrackedChange(top: string, name: string): Promise<FileChange> {
  const file = Bun.file(join(top, name));
  const path = truncateExcerpt(name, PATH_MAX_CHARS);
  if (file.size > COUNTED_MAX_BYTES) {
    return { path, added: null, removed: null };
  }
  const bytes = await file.bytes().catch(() => null);
  if (bytes === null || bytes.includes(0)) {
    return { path, added: null, removed: null };
  }
  let lines = 0;
  for (const byte of bytes) {
    lines += byte === 10 ? 1 : 0;
  }
  if (bytes.length > 0 && bytes[bytes.length - 1] !== 10) {
    lines += 1;
  }
  return { path, added: lines, removed: 0 };
}

// The files a session changed since `base`, committed or not, untracked ones included, with
// their line counts. Null outside a git repository.
export async function changedFiles(cwd: string, base: string): Promise<Changes | null> {
  const top = await repoRoot(cwd);
  if (top === null) {
    return null;
  }
  const diff = await git(top, ["diff", "--numstat", "--no-renames", "-z", base]);
  const untracked = await git(top, ["ls-files", "--others", "--exclude-standard", "-z"]);
  if (!diff.ok || !untracked.ok) {
    return null;
  }
  const files: FileChange[] = [];
  for (const record of diff.stdout.split("\0")) {
    const [added, removed, path] = record.split("\t");
    if (path) {
      const count = (n: string | undefined) => (n === undefined || n === "-" ? null : Number(n));
      files.push({
        path: truncateExcerpt(path, PATH_MAX_CHARS),
        added: count(added),
        removed: count(removed),
      });
    }
  }
  const others = untracked.stdout.split("\0").filter((path) => path.length > 0);
  const total = files.length + others.length;
  for (const path of others.slice(0, Math.max(0, CHANGES_MAX_FILES - files.length))) {
    files.push(await untrackedChange(top, path));
  }
  files.sort((a, b) => a.path.localeCompare(b.path));
  return { files: files.slice(0, CHANGES_MAX_FILES), total };
}
