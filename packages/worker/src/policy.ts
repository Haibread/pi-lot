// Decides which tool calls of a workstation session need the user's approval.
// Pattern rules on shell text are bypassable (sh -c, scripts, aliases): they guard a dev
// workstation against mistakes, not against a session set on escaping them.

export interface PolicyRule {
  id: string;
  description: string;
  sensitive: boolean;
}

export type PolicyDecision =
  | { action: "allow" }
  | { action: "ask"; rule: PolicyRule; command: string };

export interface ToolCall {
  toolName: string;
  input: unknown;
}

export interface PolicyContext {
  currentBranch: () => Promise<string | null>;
}

export interface Policy {
  protectedBranches: string[];
  pushRule: PolicyRule;
}

export const PUSH_PROTECTED_RULE: PolicyRule = {
  id: "push-protected-branch",
  description: "push to a protected branch",
  sensitive: true,
};

export const DEV_DEFAULT_POLICY: Policy = {
  protectedBranches: ["main", "master"],
  pushRule: PUSH_PROTECTED_RULE,
};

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

export async function evaluate(
  policy: Policy,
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
  for (const push of gitPushes(command)) {
    if (push.all) {
      return { action: "ask", rule: policy.pushRule, command };
    }
    const targets =
      push.refspecs.length > 0 ? push.refspecs.map(destination) : [await context.currentBranch()];
    if (targets.some((target) => target !== null && policy.protectedBranches.includes(target))) {
      return { action: "ask", rule: policy.pushRule, command };
    }
  }
  return { action: "allow" };
}
