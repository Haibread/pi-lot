// What the owner configures by file rather than by flag: `hub.yaml` (projects, daily budget,
// quiet hours), and `RULES.md` in the memory directory as the hub agent's system prompt. Read at
// start-up and on `/reload`.
import { readFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { BranchName, WorkstationName } from "@pi-lot/protocol";
import { z } from "zod";
import { SYSTEM_PROMPT } from "./agent.ts";
import { isTimezone, type Limits } from "./budget.ts";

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
    quietHours: z
      .strictObject({ from: Clock, to: Clock })
      .refine((hours) => hours.from !== hours.to, "from and to must differ")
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

export interface Settings {
  projects: Project[];
  limits: Limits;
  rules: string;
  rulesFile: string | null;
}

export type SettingsResult = { ok: true; settings: Settings } | { ok: false; error: string };

function readOptional(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

// A missing hub.yaml declares no project, and a missing RULES.md keeps the built-in prompt.
export function loadSettings(
  configFile: string,
  memoryDir: string = dirname(configFile),
): SettingsResult {
  let yaml: string | null;
  let rules: string | null;
  const rulesFile = join(memoryDir, "RULES.md");
  try {
    yaml = readOptional(configFile);
    rules = readOptional(rulesFile);
  } catch (error) {
    return { ok: false, error: (error as Error).message };
  }
  let raw: unknown;
  try {
    raw = yaml === null ? {} : (Bun.YAML.parse(yaml) ?? {});
  } catch (error) {
    return { ok: false, error: `${configFile}: ${(error as Error).message}` };
  }
  const parsed = HubFile.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, error: `${configFile}:\n${z.prettifyError(parsed.error)}` };
  }
  if (rules !== null && rules.trim() === "") {
    return { ok: false, error: `${rulesFile} is empty` };
  }
  return {
    ok: true,
    settings: {
      projects: parsed.data.projects,
      limits: {
        timezone: parsed.data.timezone ?? null,
        dailyBudget: parsed.data.budget?.daily ?? null,
        quietHours: parsed.data.quietHours ?? null,
      },
      rules: rules ?? SYSTEM_PROMPT,
      rulesFile: rules === null ? null : rulesFile,
    },
  };
}
