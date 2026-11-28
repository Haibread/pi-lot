// What the owner configures by file rather than by flag: `hub.yaml` (projects, daily budget,
// session limits, quiet hours, the archive's retention, the hub session's rotation, how long a
// request waits for an offline workstation, the encrypted backup), and the hub agent's system
// prompt in the memory directory. Read at start-up and on `/reload`.
import { readFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { BranchName, WorkstationName } from "@pi-lot/protocol";
import { z } from "zod";
import { SYSTEM_PROMPT } from "./agent.ts";
import { DEFAULT_RETENTION_DAYS } from "./archive.ts";
import { type BackupConfig, DEFAULT_KEEP } from "./backup.ts";
import { isTimezone, type Limits } from "./budget.ts";
import { DEFAULT_ROTATION, type Rotation } from "./handover.ts";
import { checkPolicyFile, POLICY_FILE, PolicyFile } from "./policy.ts";
import { DEFAULT_WAIT_HOURS, MAX_WAIT_HOURS } from "./waiting.ts";

export const ProjectName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/);

export const Project = z.strictObject({
  name: ProjectName,
  description: z.string().min(1).optional(),
  keywords: z.array(z.string().min(1)).default([]),
  repository: z.string().min(1).optional(),
  path: z.string().refine(isAbsolute, "expected an absolute path"),
  workstations: z.array(WorkstationName).min(1),
  baseBranch: BranchName.optional(),
  offline: z.enum(["fallback", "refuse"]).default("fallback"),
});
export type Project = z.infer<typeof Project>;

const Clock = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "expected HH:MM, 24-hour");

export const HubFile = z
  .strictObject({
    timezone: z
      .string()
      .refine(isTimezone, "expected an IANA time zone, such as Europe/Paris")
      .optional(),
    budget: z.strictObject({ daily: z.number().positive() }).optional(),
    sessions: z
      .strictObject({
        perWorkstation: z.number().int().positive().optional(),
        total: z.number().int().positive().optional(),
      })
      .optional(),
    quietHours: z
      .strictObject({ from: Clock, to: Clock })
      .refine((hours) => hours.from !== hours.to, "from and to must differ")
      .optional(),
    archive: z.strictObject({ retentionDays: z.number().int().positive().max(3650) }).optional(),
    rotation: z
      .strictObject({
        idleHours: z.number().positive().max(720).optional(),
        contextPercent: z.number().int().min(10).max(95).optional(),
      })
      .optional(),
    waiting: z.strictObject({ hours: z.number().positive().max(MAX_WAIT_HOURS) }).optional(),
    backup: z
      .strictObject({
        directory: z.string().refine(isAbsolute, "expected an absolute path"),
        recipient: z.string().regex(/^age1[a-z0-9]{58}$/, "expected an age public key (age1…)"),
        keep: z.number().int().positive().max(3650).optional(),
      })
      .optional(),
    projects: z
      .array(Project)
      .default([])
      .refine((projects) => new Set(projects.map((p) => p.name)).size === projects.length, {
        message: "project names must be unique",
      }),
  })
  .refine((file) => file.timezone !== undefined || (!file.budget && !file.quietHours), {
    path: ["timezone"],
    message: "required with budget or quietHours: the day and the quiet hours are in this zone",
  });
export type HubFile = z.infer<typeof HubFile>;

// The rules the owner accepted from the hub's proposals, which follow RULES.md, or the built-in
// prompt when there is none: the hub appends to this file and never writes RULES.md.
export const ACCEPTED_RULES_FILE = "RULES.accepted.md";

export interface Rules {
  rules: string;
  rulesFile: string | null;
}

export interface Settings {
  projects: Project[];
  limits: Limits;
  retentionDays: number;
  rotation: Rotation;
  waitHours: number;
  backup: BackupConfig | null;
  rules: string;
  rulesFile: string | null;
  policy: PolicyFile;
  // The policy file's path, null when the memory directory has none.
  policyFile: string | null;
}

export type SettingsResult = { ok: true; settings: Settings } | { ok: false; error: string };

export function readOptional(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

export function loadRules(
  memoryDir: string,
): { ok: true; value: Rules } | { ok: false; error: string } {
  const rulesFile = join(memoryDir, "RULES.md");
  let rules: string | null;
  let accepted: string | null;
  try {
    rules = readOptional(rulesFile);
    accepted = readOptional(join(memoryDir, ACCEPTED_RULES_FILE));
  } catch (error) {
    return { ok: false, error: (error as Error).message };
  }
  if (rules !== null && rules.trim() === "") {
    return { ok: false, error: `${rulesFile} is empty` };
  }
  const base = (rules ?? SYSTEM_PROMPT).trimEnd();
  const added = accepted?.trim() ?? "";
  return {
    ok: true,
    value: {
      rules: added === "" ? base : `${base}\n\n${added}`,
      rulesFile: rules === null ? null : rulesFile,
    },
  };
}

// The text of policy.yaml, null when the file is missing; `name` prefixes the errors.
export function parsePolicyFile(
  yaml: string | null,
  name: string,
  projects: readonly Project[],
): { ok: true; data: PolicyFile } | { ok: false; error: string } {
  let raw: unknown;
  try {
    raw = yaml === null ? {} : (Bun.YAML.parse(yaml) ?? {});
  } catch (error) {
    return { ok: false, error: `${name}: ${(error as Error).message}` };
  }
  const parsed = PolicyFile.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, error: `${name}:\n${z.prettifyError(parsed.error)}` };
  }
  const problem = checkPolicyFile(parsed.data, projects);
  if (problem !== null) {
    return { ok: false, error: `${name}: ${problem}` };
  }
  return { ok: true, data: parsed.data };
}

// A missing policy.yaml keeps the built-in policy on every workstation.
export function loadPolicy(
  memoryDir: string,
  projects: readonly Project[],
):
  | { ok: true; value: { policy: PolicyFile; policyFile: string | null } }
  | { ok: false; error: string } {
  const policyFile = join(memoryDir, POLICY_FILE);
  let yaml: string | null;
  try {
    yaml = readOptional(policyFile);
  } catch (error) {
    return { ok: false, error: `${policyFile}: ${(error as Error).message}` };
  }
  const parsed = parsePolicyFile(yaml, policyFile, projects);
  if (!parsed.ok) {
    return parsed;
  }
  return {
    ok: true,
    value: { policy: parsed.data, policyFile: yaml === null ? null : policyFile },
  };
}

// The text of hub.yaml, null when the file is missing; `name` prefixes the errors.
export function parseHubFile(
  yaml: string | null,
  name: string,
): { ok: true; data: HubFile } | { ok: false; error: string } {
  let raw: unknown;
  try {
    raw = yaml === null ? {} : (Bun.YAML.parse(yaml) ?? {});
  } catch (error) {
    return { ok: false, error: `${name}: ${(error as Error).message}` };
  }
  const parsed = HubFile.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, error: `${name}:\n${z.prettifyError(parsed.error)}` };
  }
  return { ok: true, data: parsed.data };
}

// A missing hub.yaml declares no project, and a missing RULES.md keeps the built-in prompt.
export function loadSettings(
  configFile: string,
  memoryDir: string = dirname(configFile),
): SettingsResult {
  let yaml: string | null;
  try {
    yaml = readOptional(configFile);
  } catch (error) {
    return { ok: false, error: (error as Error).message };
  }
  const parsed = parseHubFile(yaml, configFile);
  if (!parsed.ok) {
    return parsed;
  }
  const rules = loadRules(memoryDir);
  if (!rules.ok) {
    return rules;
  }
  const policy = loadPolicy(memoryDir, parsed.data.projects);
  if (!policy.ok) {
    return policy;
  }
  return {
    ok: true,
    settings: {
      projects: parsed.data.projects,
      limits: {
        timezone: parsed.data.timezone ?? null,
        dailyBudget: parsed.data.budget?.daily ?? null,
        quietHours: parsed.data.quietHours ?? null,
        sessions: {
          perWorkstation: parsed.data.sessions?.perWorkstation ?? null,
          total: parsed.data.sessions?.total ?? null,
        },
      },
      retentionDays: parsed.data.archive?.retentionDays ?? DEFAULT_RETENTION_DAYS,
      rotation: {
        idleHours: parsed.data.rotation?.idleHours ?? DEFAULT_ROTATION.idleHours,
        contextPercent: parsed.data.rotation?.contextPercent ?? DEFAULT_ROTATION.contextPercent,
      },
      waitHours: parsed.data.waiting?.hours ?? DEFAULT_WAIT_HOURS,
      backup: parsed.data.backup
        ? { ...parsed.data.backup, keep: parsed.data.backup.keep ?? DEFAULT_KEEP }
        : null,
      ...rules.value,
      ...policy.value,
    },
  };
}
