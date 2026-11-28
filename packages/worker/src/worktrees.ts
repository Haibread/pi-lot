import { mkdirSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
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
  log.info("worktree.created", { path, branch, base });
  return { path, cwd: join(path, relative(top, options.cwd)), branch, base };
}
