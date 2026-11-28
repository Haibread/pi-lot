// Decides which tool calls of a workstation session need the user's approval, under the profile
// of the directory the session was asked to run in.
// Pattern rules on shell text are bypassable (sh -c, scripts, aliases): they guard a dev
// workstation against mistakes, not against a session set on escaping them.
import {
  type CommandRule,
  commandWords,
  type PolicyProfile,
  PUSH_RULE_DESCRIPTION,
  PUSH_RULE_ID,
} from "@pi-lot/protocol";

export interface PolicyRule {
  id: string;
  description: string;
  sensitive: boolean;
}

// Every rule the call matches, the sensitive ones first.
export type PolicyDecision =
  | { action: "allow" }
  | { action: "ask"; rules: PolicyRule[]; command: string };

export interface ToolCall {
  toolName: string;
  input: unknown;
}

export interface PolicyContext {
  currentBranch: () => Promise<string | null>;
}

const SEPARATORS = /\|\||&&|[;|&\n]/;

// Splits one shell command into words, honouring quotes; enough to read git invocations.
export function shellWords(segment: string): string[] {
  const words: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  let inWord = false;
  for (const char of segment) {
    if (quote) {
      if (char === quote) {
        quote = null;
      } else {
        current += char;
      }
    } else if (char === '"' || char === "'") {
      quote = char;
      inWord = true;
    } else if (/\s/.test(char)) {
      if (inWord) {
        words.push(current);
        current = "";
        inWord = false;
      }
    } else {
      current += char;
      inWord = true;
    }
  }
  if (inWord) {
    words.push(current);
  }
  return words;
}

const GIT_OPTIONS_WITH_VALUE = new Set(["-c", "-C", "--git-dir", "--work-tree", "--namespace"]);
const PUSH_OPTIONS_WITH_VALUE = new Set([
  "-o",
  "--push-option",
  "--repo",
  "--receive-pack",
  "--exec",
]);

interface PushInvocation {
  refspecs: string[];
  all: boolean;
}

export function gitPushes(command: string): PushInvocation[] {
  const pushes: PushInvocation[] = [];
  for (const segment of command.split(SEPARATORS)) {
    const words = shellWords(segment);
    const gitIndex = words.findIndex((word) => word === "git" || word.endsWith("/git"));
    if (gitIndex === -1) {
      continue;
    }
    let i = gitIndex + 1;
    while (i < words.length && words[i]?.startsWith("-")) {
      i += GIT_OPTIONS_WITH_VALUE.has(words[i] ?? "") ? 2 : 1;
    }
    if (words[i] !== "push") {
      continue;
    }
    const positional: string[] = [];
    let all = false;
    for (let j = i + 1; j < words.length; j++) {
      const word = words[j] ?? "";
      if (word === "--all" || word === "--mirror" || word === "--tags") {
        all = true;
      } else if (PUSH_OPTIONS_WITH_VALUE.has(word)) {
        j++;
      } else if (!word.startsWith("-")) {
        positional.push(word);
      }
    }
    pushes.push({ refspecs: positional.slice(1), all });
  }
  return pushes;
}

function destination(refspec: string): string {
  const target = refspec.includes(":") ? refspec.slice(refspec.lastIndexOf(":") + 1) : refspec;
  return target.replace(/^\+/, "").replace(/^refs\/heads\//, "");
}

function program(word: string): string {
  return word.slice(word.lastIndexOf("/") + 1);
}

// The rule's words appear in order in one segment, its first one as a program name or path:
// `sudo docker run` and `/usr/bin/docker run` match `docker run`, and so does `echo docker run`.
export function matchesCommand(command: string, rule: CommandRule): boolean {
  const wanted = commandWords(rule.command);
  const [first, ...rest] = wanted;
  return command.split(SEPARATORS).some((segment) => {
    const words = shellWords(segment);
    return words.some(
      (word, i) => program(word) === first && rest.every((next, j) => words[i + 1 + j] === next),
    );
  });
}

async function pushesToProtected(
  profile: PolicyProfile,
  command: string,
  context: PolicyContext,
): Promise<boolean> {
  for (const push of gitPushes(command)) {
    if (push.all) {
      return profile.push.branches.length > 0;
    }
    const targets =
      push.refspecs.length > 0 ? push.refspecs.map(destination) : [await context.currentBranch()];
    if (targets.some((target) => target !== null && profile.push.branches.includes(target))) {
      return true;
    }
  }
  return false;
}

export async function evaluate(
  profile: PolicyProfile,
  call: ToolCall,
  context: PolicyContext,
): Promise<PolicyDecision> {
  if (call.toolName !== "bash") {
    return { action: "allow" };
  }
  const command = (call.input as { command?: unknown } | null)?.command;
  if (typeof command !== "string") {
    return { action: "allow" };
  }
  const rules: PolicyRule[] = [];
  if (await pushesToProtected(profile, command, context)) {
    rules.push({
      id: PUSH_RULE_ID,
      description: PUSH_RULE_DESCRIPTION,
      sensitive: profile.push.sensitive,
    });
  }
  for (const rule of profile.rules) {
    if (matchesCommand(command, rule)) {
      rules.push({ id: rule.id, description: rule.description, sensitive: rule.sensitive });
    }
  }
  if (rules.length === 0) {
    return { action: "allow" };
  }
  rules.sort((a, b) => Number(b.sensitive) - Number(a.sensitive));
  return { action: "ask", rules, command };
}
