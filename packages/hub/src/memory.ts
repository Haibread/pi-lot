// The hub's durable memory: the notes its LLM keeps and the rules the owner accepted, beside
// the owner's RULES.md, in a git repository the hub manages. Every change the hub makes is a
// commit of its own; the owner's edits are committed when the hub loads them.
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative } from "node:path";
import { log } from "./log.ts";
import { POLICY_FILE } from "./policy.ts";
import { ACCEPTED_RULES_FILE, type Project, ProjectName } from "./settings.ts";
import { escapeMarkup, fit, untrusted } from "./untrusted.ts";

export const NOTE_MAX_CHARS = 16_000;
export const NOTE_STATE_CHARS = 2_000;
export const NOTES_STATE_CHARS = 6_000;
// A proposal's notice must fit one Discord message whole, even when every character of the
// rule is one the adapter escapes and every line gets its quote mark: the owner accepts what
// they read, so no part of it may be cut.
export const RULE_MAX_CHARS = 400;
export const MAX_PROPOSALS = 5;
export const GIT_TIMEOUT_MS = 5_000;

const CUT = "\n… (cut: read_note has the whole note)";

// The hub commits unattended, so the owner's global and system git configuration stays out:
// a global `commit.gpgsign` would wait on a pinentry nobody answers, and a global hooks path
// or template could run anything on each note. The repository's own configuration cannot
// start a program either: no hook, no fsmonitor, no signing program (the hub's commits are
// unsigned) and (see `#filterOverrides`) no clean, smudge or process filter. Anything else it
// sets still applies, under a timeout.
const SAFE_CONFIG: Record<string, string> = {
  "commit.gpgsign": "false",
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

// Commands that read or write file contents, and so would run a filter driver.
const FILTERED = new Set(["add", "status", "commit"]);

const GIT_ENV: Record<string, string> = {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_TERMINAL_PROMPT: "0",
  GIT_LITERAL_PATHSPECS: "1",
  GIT_AUTHOR_NAME: "pi-lot hub",
  GIT_AUTHOR_EMAIL: "hub@pi-lot.invalid",
  GIT_COMMITTER_NAME: "pi-lot hub",
  GIT_COMMITTER_EMAIL: "hub@pi-lot.invalid",
};

const INHERITED_GIT =
  /^GIT_(DIR|WORK_TREE|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|COMMON_DIR|PREFIX|NAMESPACE|CEILING_DIRECTORIES)$/;

function gitEnv(config: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !INHERITED_GIT.test(key) && !key.startsWith("GIT_CONFIG")) {
      env[key] = value;
    }
  }
  return { ...env, ...GIT_ENV, ...configEnv({ ...SAFE_CONFIG, ...config }) };
}

export type MemoryEvent =
  | { type: "note"; project: string | null; commit: string }
  | { type: "proposal"; id: string; text: string };

export type MemoryResult<T> = { ok: true; value: T } | { ok: false; error: string };

export interface Proposal {
  id: string;
  text: string;
}

function noteName(project: string | null): string {
  return project === null ? "the hub's note" : `the note on ${project}`;
}

function words(text: string): Set<string> {
  return new Set(text.toLowerCase().split(/[^\p{L}\p{N}._-]+/u));
}

// A project is relevant to a message that names it or one of its keywords.
function mentions(project: Project, message: string): boolean {
  const lower = message.toLowerCase();
  const tokens = words(message);
  return [project.name, ...project.keywords].some((word) => {
    const w = word.toLowerCase();
    return /\s/.test(w) ? lower.includes(w) : tokens.has(w);
  });
}

export class Memory {
  readonly dir: string;
  readonly rulesFile: string;
  readonly acceptedFile: string;
  #owned: string[];
  #timeoutMs: number;
  #proposals = new Map<string, string>();
  #listeners: Array<(event: MemoryEvent) => void> = [];
  #queue: Promise<unknown> = Promise.resolve();

  private constructor(dir: string, configFile: string | undefined, timeoutMs: number) {
    this.dir = dir;
    this.rulesFile = join(dir, "RULES.md");
    this.acceptedFile = join(dir, ACCEPTED_RULES_FILE);
    this.#timeoutMs = timeoutMs;
    this.#owned = ["RULES.md", ACCEPTED_RULES_FILE, POLICY_FILE, "notes"];
    const config = configFile === undefined ? null : relative(dir, configFile);
    if (config !== null && config !== "" && !config.startsWith("..") && !isAbsolute(config)) {
      this.#owned.push(config);
    }
  }

  // Creates the directory and its repository when missing, then commits what the owner changed.
  // A git failure is logged and leaves the hub running: notes still read, and every write
  // reports the error until the repository is fixed.
  static async open(
    dir: string,
    options: { configFile?: string; gitTimeoutMs?: number } = {},
  ): Promise<Memory> {
    const memory = new Memory(dir, options.configFile, options.gitTimeoutMs ?? GIT_TIMEOUT_MS);
    await mkdir(join(dir, "notes", "projects"), { recursive: true });
    try {
      if (!existsSync(join(dir, ".git"))) {
        await memory.#git(["init", "--quiet", "--initial-branch=main"]);
        log.info("memory.initialised", { dir });
      }
      await memory.recordOwnerChanges();
    } catch (error) {
      log.error("memory.unavailable", { dir, error });
    }
    return memory;
  }

  onChange(listener: (event: MemoryEvent) => void): void {
    this.#listeners.push(listener);
  }

  // Tool calls can run in parallel: every change to the repository waits for the previous one,
  // so no commit picks up another call's file and no two gits race for the index lock.
  #exclusive<T>(task: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(task, task);
    this.#queue = run.catch(() => {});
    return run;
  }

  // Every filter driver the repository declares, its programs replaced by `false`: git then
  // warns and uses the content unfiltered instead of running them.
  async #filterOverrides(): Promise<Record<string, string>> {
    const listed = await this.#run(
      ["config", "-z", "--name-only", "--get-regexp", "^filter\\."],
      {},
    ).catch(() => "");
    const overrides: Record<string, string> = {};
    for (const name of listed.split("\0")) {
      const last = name.lastIndexOf(".");
      if (last > "filter.".length) {
        const driver = name.slice("filter.".length, last);
        for (const key of ["clean", "smudge", "process"]) {
          overrides[`filter.${driver}.${key}`] = "false";
        }
        overrides[`filter.${driver}.required`] = "false";
      }
    }
    return overrides;
  }

  async #git(args: string[]): Promise<string> {
    const config = FILTERED.has(args[0] ?? "") ? await this.#filterOverrides() : {};
    return this.#run(args, config);
  }

  async #run(args: string[], config: Record<string, string>): Promise<string> {
    // An explicit git directory: a missing repository fails instead of reaching a parent one.
    const proc = Bun.spawn(
      ["git", `--git-dir=${join(this.dir, ".git")}`, `--work-tree=${this.dir}`, ...args],
      { cwd: this.dir, env: gitEnv(config), stdin: "ignore", stdout: "pipe", stderr: "pipe" },
    );
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      proc.kill();
    }, this.#timeoutMs);
    try {
      const [stdout, stderr, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      if (timedOut) {
        throw new Error(`git ${args[0]} did not finish within ${this.#timeoutMs / 1000}s`);
      }
      if (code !== 0) {
        throw new Error(`git ${args[0]} failed: ${stderr.trim() || `exit ${code}`}`);
      }
      return stdout;
    } finally {
      clearTimeout(timer);
    }
  }

  // Paths under the hub's files that differ from the last commit, deletions and renames included.
  async #changed(paths: string[]): Promise<string[]> {
    const status = await this.#git([
      "status",
      "--porcelain=v1",
      "-z",
      "--untracked-files=all",
      "--",
      ...paths,
    ]);
    const fields = status.split("\0").filter((field) => field !== "");
    const changed: string[] = [];
    for (let i = 0; i < fields.length; i++) {
      const field = fields[i] ?? "";
      changed.push(field.slice(3));
      if (field[0] === "R" || field[0] === "C") {
        i++;
        changed.push(fields[i] ?? "");
      }
    }
    return changed;
  }

  async #commit(paths: string[], message: string): Promise<string | null> {
    const changed = await this.#changed(paths);
    if (changed.length === 0) {
      return null;
    }
    await this.#git(["add", "--all", "--", ...changed]);
    await this.#git(["commit", "--quiet", "--message", message, "--", ...changed]);
    return (await this.#git(["rev-parse", "--short", "HEAD"])).trim();
  }

  async #recordOwnerChanges(): Promise<string | null> {
    const commit = await this.#commit(this.#owned, "record the owner's changes");
    if (commit !== null) {
      log.info("memory.owner_changes", { commit });
    }
    return commit;
  }

  // The owner's own edits to RULES.md, the accepted rules, policy.yaml, the notes and hub.yaml
  // (when it lives here) become a commit before the hub reads them or writes over them. Nothing else
  // in the directory is.
  recordOwnerChanges(): Promise<string | null> {
    return this.#exclusive(() => this.#recordOwnerChanges());
  }

  // A change the owner applied with a click, to hub.yaml (when it lives here) or policy.yaml:
  // a commit of its own, after the owner's own edits.
  recordChange(message: string): Promise<string | null> {
    return this.#exclusive(() => this.#commit(this.#owned, message));
  }

  // The commit that last changed one of the owner's files, when the file matches it; null when
  // it was never committed, differs from its last commit, or git cannot tell.
  version(path: string): Promise<string | null> {
    return this.#exclusive(async () => {
      try {
        if ((await this.#changed([path])).length > 0) {
          return null;
        }
        const commit = (await this.#git(["log", "-1", "--format=%h", "--", path])).trim();
        return commit === "" ? null : commit;
      } catch (error) {
        log.warning("memory.version.unknown", { path, error });
        return null;
      }
    });
  }

  #notePath(project: string | null): string {
    if (project !== null && !ProjectName.safeParse(project).success) {
      throw new Error(`invalid project name ${project}`);
    }
    return project === null ? join("notes", "hub.md") : join("notes", "projects", `${project}.md`);
  }

  async #read(path: string): Promise<string | null> {
    try {
      return await readFile(join(this.dir, path), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return null;
      }
      throw error;
    }
  }

  async readNote(project: string | null): Promise<string | null> {
    return this.#read(this.#notePath(project));
  }

  // Replaces the note, or appends to it; an empty note is removed. Returns the commit, or null
  // when the note is unchanged. A failed commit puts the previous note back.
  async writeNote(
    project: string | null,
    text: string,
    options: { append?: boolean } = {},
  ): Promise<MemoryResult<string | null>> {
    const path = this.#notePath(project);
    return this.#exclusive(async () => {
      try {
        await this.#recordOwnerChanges();
      } catch (error) {
        log.error("memory.note.failed", { project, error });
        return { ok: false, error: (error as Error).message };
      }
      const previous = await this.#read(path);
      const added = text.trim();
      const next =
        options.append && previous !== null && previous.trim() !== ""
          ? `${previous.trimEnd()}\n\n${added}`
          : added;
      if (next.length > NOTE_MAX_CHARS) {
        return {
          ok: false,
          error: `${noteName(project)} would hold ${next.length} characters, over the ${NOTE_MAX_CHARS} limit`,
        };
      }
      await this.#put(path, next === "" ? null : `${next}\n`);
      try {
        const commit = await this.#commit(
          [path],
          `${next === "" ? "remove" : "write"} ${noteName(project)}`,
        );
        if (commit !== null) {
          log.info("memory.note", { project, commit, chars: next.length });
          this.#emit({ type: "note", project, commit });
        }
        return { ok: true, value: commit };
      } catch (error) {
        await this.#put(path, previous);
        log.error("memory.note.failed", { project, error });
        return { ok: false, error: (error as Error).message };
      }
    });
  }

  async #put(path: string, content: string | null): Promise<void> {
    const file = join(this.dir, path);
    if (content === null) {
      await rm(file, { force: true });
      return;
    }
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, content);
  }

  async #projectsWithNotes(): Promise<Set<string>> {
    const files = await readdir(join(this.dir, "notes", "projects")).catch(() => []);
    return new Set(files.filter((f) => f.endsWith(".md")).map((f) => f.slice(0, -3)));
  }

  // What the state block shows of the notes: which exist, as a line of the state, and the
  // hub's note with those of the projects the message names, each cut, within a total budget
  // counted on the escaped text the LLM reads.
  async excerpt(
    projects: readonly Project[],
    message: string,
  ): Promise<{ summary: string; notes: string[] }> {
    const withNotes = await this.#projectsWithNotes();
    const declared = projects.filter((p) => withNotes.has(p.name));
    const own = await this.readNote(null);
    const listed = [...(own === null ? [] : ["the hub's"]), ...declared.map((p) => p.name)];
    const summary = `Notes: ${listed.length > 0 ? listed.join(", ") : "none"}`;
    const shown: Array<[string | null, string]> = own === null ? [] : [[null, own]];
    for (const project of declared.filter((p) => mentions(p, message))) {
      const text = await this.readNote(project.name);
      if (text !== null) {
        shown.push([project.name, text]);
      }
    }
    let budget = NOTES_STATE_CHARS;
    const notes: string[] = [];
    for (const [project, text] of shown) {
      if (budget <= escapeMarkup(CUT).length) {
        break;
      }
      const fitted = fit(text.trimEnd(), Math.min(NOTE_STATE_CHARS, budget), CUT);
      budget -= escapeMarkup(fitted).length;
      notes.push(untrusted(project === null ? "hub note" : `note on ${project}`, fitted));
    }
    return { summary, notes };
  }

  propose(text: string): MemoryResult<string> {
    const rule = text.trim();
    if (rule === "") {
      return { ok: false, error: "the rule is empty" };
    }
    if (rule.length > RULE_MAX_CHARS) {
      return { ok: false, error: `the rule is over ${RULE_MAX_CHARS} characters` };
    }
    if (this.#proposals.size >= MAX_PROPOSALS) {
      return { ok: false, error: `${MAX_PROPOSALS} proposals already wait for the user` };
    }
    let id = randomBytes(3).toString("hex");
    while (this.#proposals.has(id)) {
      id = randomBytes(3).toString("hex");
    }
    this.#proposals.set(id, rule);
    log.info("memory.proposal", { id, chars: rule.length });
    this.#emit({ type: "proposal", id, text: rule });
    return { ok: true, value: id };
  }

  proposals(): Proposal[] {
    return [...this.#proposals].map(([id, text]) => ({ id, text }));
  }

  // Called by the hub's code on the owner's command, never by a tool. The rule goes to the end
  // of the accepted rules, never into RULES.md, which stays the owner's.
  accept(id: string): Promise<MemoryResult<string | null>> {
    return this.#exclusive(async () => {
      const rule = this.#proposals.get(id);
      if (rule === undefined) {
        return { ok: false, error: `No rule proposal ${id} is waiting.` };
      }
      let previous: string | null = null;
      let wrote = false;
      try {
        await this.#recordOwnerChanges();
        previous = await this.#read(ACCEPTED_RULES_FILE);
        const base = previous === null || previous.trim() === "" ? "" : `${previous.trimEnd()}\n\n`;
        await this.#put(ACCEPTED_RULES_FILE, `${base}${rule}\n`);
        wrote = true;
        const commit = await this.#commit(
          [ACCEPTED_RULES_FILE],
          `add the rule the owner accepted (${id})`,
        );
        this.#proposals.delete(id);
        log.info("memory.rule.accepted", { id, commit });
        return { ok: true, value: commit };
      } catch (error) {
        if (wrote) {
          await this.#put(ACCEPTED_RULES_FILE, previous);
        }
        log.error("memory.rule.failed", { id, error });
        return { ok: false, error: `Could not add rule ${id}: ${(error as Error).message}` };
      }
    });
  }

  reject(id: string): boolean {
    const known = this.#proposals.delete(id);
    if (known) {
      log.info("memory.rule.rejected", { id });
    }
    return known;
  }

  #emit(event: MemoryEvent): void {
    for (const listener of this.#listeners) {
      listener(event);
    }
  }
}
