import { mkdirSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { log } from "./log.ts";

// A session can edit its repository's config, hooks and attributes, so nothing git runs for
// the worker may start a program they name: no fsmonitor, no hook, and (see `filterOverrides`)
// no clean, smudge or process filter.
const SAFE_CONFIG: Record<string, string> = {
  "core.fsmonitor": "false",
  "core.hooksPath": "/dev/null",
};

// Passed as GIT_CONFIG_* variables, not `-c`, so a key holding "=" cannot be misparsed.
function configEnv(config: Record<string, string>): Record<string, string> {
  const entries = Object.entries(config);
  const env: Record<string, string> = { GIT_CONFIG_COUNT: String(entries.length) };
  entries.forEach(([key, value], index) => {
    env[`GIT_CONFIG_KEY_${index}`] = key;
    env[`GIT_CONFIG_VALUE_${index}`] = value;
  });
  return env;
}

export async function git(
  cwd: string,
  args: string[],
  config: Record<string, string> = {},
): Promise<{ ok: boolean; stdout: string }> {
  const proc = Bun.spawn(["git", ...args], {
    cwd,
    env: { ...process.env, ...configEnv({ ...SAFE_CONFIG, ...config }) },
    stdout: "pipe",
    stderr: "pipe",
  });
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

// Every filter driver the config declares, its programs replaced by `false`: git then warns
// and uses the content unfiltered instead of running what the session put there.
async function filterOverrides(cwd: string): Promise<Record<string, string>> {
  const listed = await git(cwd, ["config", "-z", "--name-only", "--get-regexp", "^filter\\."]);
  const drivers = new Set<string>();
  for (const name of listed.stdout.split("\0")) {
    const last = name.lastIndexOf(".");
    if (last > "filter.".length) {
      drivers.add(name.slice("filter.".length, last));
    }
  }
  const overrides: Record<string, string> = {};
  for (const driver of drivers) {
    for (const key of ["clean", "smudge", "process"]) {
      overrides[`filter.${driver}.${key}`] = "false";
    }
    overrides[`filter.${driver}.required`] = "false";
  }
  return overrides;
}

export async function repoRoot(cwd: string): Promise<string | null> {
  const result = await git(cwd, ["rev-parse", "--show-toplevel"]);
  return result.ok ? result.stdout : null;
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

// The remote's default branch as last fetched, so a session never starts from whatever the
// user has checked out; HEAD when the repository has no remote.
async function baseRef(top: string): Promise<string> {
  return (await hasRef(top, "origin/HEAD")) ? "origin/HEAD" : "HEAD";
}

export async function createWorktree(options: {
  cwd: string;
  root: string;
  sessionId: string;
}): Promise<Worktree | null> {
  const top = await repoRoot(options.cwd);
  if (top === null) {
    return null;
  }
  const base = await baseRef(top);
  const path = join(options.root, basename(top), options.sessionId);
  const branch = `pi-lot/${options.sessionId}`;
  mkdirSync(dirname(path), { recursive: true });
  const added = await git(
    top,
    ["worktree", "add", "-b", branch, path, base],
    await filterOverrides(top),
  );
  if (!added.ok) {
    throw new Error("git worktree add failed");
  }
  const commit = (await git(path, ["rev-parse", "HEAD"])).stdout;
  log.info("worktree.created", { path, branch, base, commit });
  return { path, cwd: join(path, relative(top, options.cwd)), branch, base, commit };
}
