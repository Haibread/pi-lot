// What a workstation's policy says, and whether a new one hardens or loosens it. The hub and
// the worker run the same comparison: the hub to know what needs the owner's click, the worker
// to refuse a loosening that does not carry it.
import { z } from "zod";
import { BranchName } from "./names.ts";

export const PUSH_RULE_ID = "push-protected-branch";
export const PUSH_RULE_DESCRIPTION = "push to a protected branch";

export const RuleId = z
  .string()
  .max(64)
  .regex(/^[a-z0-9][a-z0-9-]*$/, "expected lowercase letters, digits and dashes")
  .refine((id) => id !== PUSH_RULE_ID, `${PUSH_RULE_ID} is the push rule's own id`);

// A command is the words a shell segment must hold in order, the first one a program name.
export const RuleCommand = z
  .string()
  .max(200)
  .refine((command) => commandWords(command).length > 0, "expected at least one word");

export const CommandRule = z.strictObject({
  id: RuleId,
  command: RuleCommand,
  description: z.string().min(1).max(200),
  sensitive: z.boolean(),
});
export type CommandRule = z.infer<typeof CommandRule>;

export const PolicyProfile = z.strictObject({
  push: z.strictObject({ branches: z.array(BranchName), sensitive: z.boolean() }),
  rules: z.array(CommandRule),
});
export type PolicyProfile = z.infer<typeof PolicyProfile>;

// An absolute path in its one written form: no empty, `.` or `..` segment, no trailing slash.
export function isNormalPath(path: string): boolean {
  if (path === "/") {
    return true;
  }
  const [first, ...segments] = path.split("/");
  return first === "" && segments.every((s) => s !== "" && s !== "." && s !== "..");
}

// The base profile, and a full profile for each directory that differs from it: a session
// gets the profile of the longest directory holding the one it was asked to run in.
export const WorkstationPolicy = z.strictObject({
  base: PolicyProfile,
  directories: z.array(
    z.strictObject({
      path: z.string().refine(isNormalPath, "expected a normalised absolute path"),
      profile: PolicyProfile,
    }),
  ),
});
export type WorkstationPolicy = z.infer<typeof WorkstationPolicy>;

// The policy a workstation holds: `version` is the memory commit of the file it came from,
// null for the built-in policy.
export const AppliedPolicy = z.object({
  policy: WorkstationPolicy,
  version: z.string().min(1).nullable(),
  hash: z.string().regex(/^[0-9a-f]{64}$/),
});
export type AppliedPolicy = z.infer<typeof AppliedPolicy>;

// The owner's click on one exact change on one workstation, from one policy to another, by
// their hashes.
export const PolicyApproval = z.object({
  workstation: z.string().min(1),
  from: z.string().regex(/^[0-9a-f]{64}$/),
  to: z.string().regex(/^[0-9a-f]{64}$/),
});
export type PolicyApproval = z.infer<typeof PolicyApproval>;

export const PolicyChange = z.object({
  kind: z.enum(["harden", "loosen"]),
  // The directory whose sessions the change concerns; null for the base profile.
  directory: z.string().min(1).nullable(),
  text: z.string().min(1),
});
export type PolicyChange = z.infer<typeof PolicyChange>;

export const DEFAULT_PROFILE: PolicyProfile = {
  push: { branches: ["main", "master"], sensitive: true },
  rules: [],
};

export const DEFAULT_POLICY: WorkstationPolicy = { base: DEFAULT_PROFILE, directories: [] };

export function commandWords(command: string): string[] {
  return command.split(/\s+/).filter((word) => word !== "");
}

function trimSlash(path: string): string {
  return path.length > 1 ? path.replace(/\/+$/, "") : path;
}

export function within(dir: string, root: string): boolean {
  const d = trimSlash(dir);
  const r = trimSlash(root);
  return d === r || d.startsWith(r === "/" ? "/" : `${r}/`);
}

export function profileFor(policy: WorkstationPolicy, dir: string | null): PolicyProfile {
  let best: { path: string; profile: PolicyProfile } | null = null;
  for (const entry of policy.directories) {
    if (
      dir !== null &&
      within(dir, entry.path) &&
      (!best || entry.path.length > best.path.length)
    ) {
      best = entry;
    }
  }
  return best?.profile ?? policy.base;
}

// Key order fixed by code, so the hub and the worker hash the same policy the same way.
export function canonicalPolicy(policy: WorkstationPolicy): string {
  const profile = (p: PolicyProfile) => ({
    push: { branches: p.push.branches, sensitive: p.push.sensitive },
    rules: p.rules.map((r) => ({
      id: r.id,
      command: commandWords(r.command).join(" "),
      description: r.description,
      sensitive: r.sensitive,
    })),
  });
  return JSON.stringify({
    base: profile(policy.base),
    directories: policy.directories.map((d) => ({ path: d.path, profile: profile(d.profile) })),
  });
}

function startsWithWords(words: string[], prefix: string[]): boolean {
  return prefix.length <= words.length && prefix.every((word, i) => words[i] === word);
}

// A rule of the old profile still asks under the new one when a new rule matches every
// command it matched (its words are a prefix of the old rule's) and offers no more: it is
// sensitive, or the old rule was not and it keeps the old rule's id, so no grant given to
// another rule covers it.
function covers(next: CommandRule, previous: CommandRule): boolean {
  return (
    startsWithWords(commandWords(previous.command), commandWords(next.command)) &&
    (next.sensitive || (!previous.sensitive && next.id === previous.id))
  );
}

function quoted(rule: CommandRule): string {
  return `\`${commandWords(rule.command).join(" ")}\` (${rule.description})`;
}

// Hardening asks before something the old profile let run, or offers fewer scopes for it.
// Loosening is the reverse: a protected branch removed, a push rule no longer sensitive, a
// command rule gone, narrowed, or no longer sensitive. A change in a description alone is
// neither.
export function compareProfiles(
  previous: PolicyProfile,
  next: PolicyProfile,
  directory: string | null,
): PolicyChange[] {
  const changes: PolicyChange[] = [];
  const add = (kind: PolicyChange["kind"], text: string) => changes.push({ kind, directory, text });
  for (const branch of previous.push.branches) {
    if (!next.push.branches.includes(branch)) {
      add("loosen", `A push to \`${branch}\` no longer asks.`);
    }
  }
  for (const branch of next.push.branches) {
    if (!previous.push.branches.includes(branch)) {
      add("harden", `A push to \`${branch}\` asks.`);
    }
  }
  if (previous.push.sensitive && !next.push.sensitive) {
    add("loosen", "A push to a protected branch can be allowed for a session or always.");
  } else if (!previous.push.sensitive && next.push.sensitive) {
    add("harden", "A push to a protected branch is allowed once at a time.");
  }
  for (const rule of previous.rules) {
    if (next.rules.some((n) => covers(n, rule))) {
      continue;
    }
    const narrowed = next.rules.some((n) =>
      startsWithWords(commandWords(rule.command), commandWords(n.command)),
    );
    add(
      "loosen",
      narrowed
        ? `${quoted(rule)} can be allowed for a session or always.`
        : `${quoted(rule)} no longer asks.`,
    );
  }
  for (const rule of next.rules) {
    if (!previous.rules.some((p) => covers(p, rule))) {
      add(
        "harden",
        rule.sensitive ? `${quoted(rule)} asks, once at a time.` : `${quoted(rule)} asks.`,
      );
    }
  }
  return changes;
}

// Each place a session can run is a directory either policy lists, or none of them: comparing
// the profiles there covers every directory, since any other resolves as the longest of those
// that holds it. A change a directory shares with the directory it falls back to is reported
// once, for the latter.
export function comparePolicies(
  previous: WorkstationPolicy,
  next: WorkstationPolicy,
): PolicyChange[] {
  const paths = [
    ...new Set([...previous.directories, ...next.directories].map((d) => d.path)),
  ].sort((a, b) => a.length - b.length || a.localeCompare(b));
  const byPlace = new Map<string | null, PolicyChange[]>();
  byPlace.set(null, compareProfiles(previous.base, next.base, null));
  const changes = [...(byPlace.get(null) ?? [])];
  for (const path of paths) {
    const parent =
      paths.filter((p) => p !== path && within(path, p)).sort((a, b) => b.length - a.length)[0] ??
      null;
    const inherited = new Set((byPlace.get(parent) ?? []).map((c) => `${c.kind}\n${c.text}`));
    const here = compareProfiles(profileFor(previous, path), profileFor(next, path), path);
    byPlace.set(path, here);
    changes.push(...here.filter((c) => !inherited.has(`${c.kind}\n${c.text}`)));
  }
  return changes;
}

export function loosens(changes: readonly PolicyChange[]): boolean {
  return changes.some((change) => change.kind === "loosen");
}

export function strictestProfile(a: PolicyProfile, b: PolicyProfile): PolicyProfile {
  const rules = [...a.rules];
  for (const rule of b.rules) {
    if (!rules.some((r) => canonicalRule(r) === canonicalRule(rule))) {
      rules.push(rule);
    }
  }
  return {
    push: {
      branches: [...new Set([...a.push.branches, ...b.push.branches])],
      sensitive: a.push.sensitive || b.push.sensitive,
    },
    rules,
  };
}

function canonicalRule(rule: CommandRule): string {
  return JSON.stringify([rule.id, commandWords(rule.command).join(" "), rule.sensitive]);
}

// A policy at least as strict as both, everywhere: what a change applies at once when it
// hardens some things and loosens others.
export function strictestPolicy(a: WorkstationPolicy, b: WorkstationPolicy): WorkstationPolicy {
  const paths = [...new Set([...a.directories, ...b.directories].map((d) => d.path))];
  return {
    base: strictestProfile(a.base, b.base),
    directories: paths.map((path) => ({
      path,
      profile: strictestProfile(profileFor(a, path), profileFor(b, path)),
    })),
  };
}

// The definition each rule id has across the policy's profiles: a grant for a rule lasts only
// while that definition is unchanged.
export function ruleDefinitions(policy: WorkstationPolicy): Map<string, string> {
  const definitions = new Map<string, Set<string>>();
  const note = (id: string, definition: string) =>
    definitions.set(id, (definitions.get(id) ?? new Set()).add(definition));
  for (const profile of [policy.base, ...policy.directories.map((d) => d.profile)]) {
    note(PUSH_RULE_ID, JSON.stringify([profile.push.branches, profile.push.sensitive]));
    for (const rule of profile.rules) {
      note(rule.id, canonicalRule(rule));
    }
  }
  return new Map([...definitions].map(([id, set]) => [id, JSON.stringify([...set].sort())]));
}
