import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SYSTEM_PROMPT } from "../src/agent.ts";
import { DEFAULT_RETENTION_DAYS } from "../src/archive.ts";
import { NO_LIMITS } from "../src/budget.ts";
import { DEFAULT_ROTATION } from "../src/handover.ts";
import { EMPTY_POLICY_FILE } from "../src/policy.ts";
import { loadSettings } from "../src/settings.ts";
import { DEFAULT_WAIT_HOURS } from "../src/waiting.ts";

const dirs: string[] = [];

function configDir(files: Record<string, string> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "pi-lot-settings-"));
  dirs.push(dir);
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(dir, name), content);
  }
  return join(dir, "hub.yaml");
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("loadSettings", () => {
  test("without hub.yaml nor RULES.md, declares no project and keeps the built-in rules", () => {
    expect(loadSettings(configDir())).toEqual({
      ok: true,
      settings: {
        projects: [],
        limits: NO_LIMITS,
        retentionDays: DEFAULT_RETENTION_DAYS,
        rotation: DEFAULT_ROTATION,
        waitHours: DEFAULT_WAIT_HOURS,
        backup: null,
        rules: SYSTEM_PROMPT,
        rulesFile: null,
        accepted: null,
        policy: EMPTY_POLICY_FILE,
        policyFile: null,
      },
    });
  });

  test("reads the projects of hub.yaml with their defaults, and RULES.md beside it", () => {
    const file = configDir({
      "hub.yaml": `projects:
  - name: pi-lot
    description: the hub and its workers
    keywords: [hub, routing]
    repository: https://github.com/Haibread/pi-lot
    path: /srv/repos/pi-lot
    workstations: [dev-1, dev-2]
    baseBranch: main
  - name: notes
    path: /srv/notes
    workstations: [dev-2]
    offline: refuse
`,
      "RULES.md": "You route.",
    });
    const result = loadSettings(file);
    expect(result).toMatchObject({
      ok: true,
      settings: {
        rules: "You route.",
        rulesFile: join(file, "..", "RULES.md"),
        projects: [
          {
            name: "pi-lot",
            keywords: ["hub", "routing"],
            workstations: ["dev-1", "dev-2"],
            baseBranch: "main",
            offline: "fallback",
          },
          { name: "notes", keywords: [], offline: "refuse" },
        ],
      },
    });
  });

  test("reads RULES.md from the memory directory when it is another one", () => {
    const file = configDir({ "RULES.md": "beside hub.yaml" });
    const memory = join(configDir({ "RULES.md": "in the memory" }), "..");
    expect(loadSettings(file, memory)).toMatchObject({
      ok: true,
      settings: { rules: "in the memory", rulesFile: join(memory, "RULES.md") },
    });
  });

  test("follows RULES.md, or the built-in prompt, with the accepted rules", () => {
    expect(loadSettings(configDir({ "RULES.accepted.md": "Be brief.\n" }))).toMatchObject({
      ok: true,
      settings: { rules: `${SYSTEM_PROMPT}\n\nBe brief.`, rulesFile: null, accepted: "Be brief." },
    });
    expect(
      loadSettings(configDir({ "RULES.md": "You route.\n", "RULES.accepted.md": "Be brief.\n" })),
    ).toMatchObject({ ok: true, settings: { rules: "You route.\n\nBe brief." } });
  });

  test("refuses an unknown key, a relative path or a project declared twice", () => {
    const project = "name: app\n    path: /srv/app\n    workstations: [dev-1]";
    for (const yaml of [
      `projects:\n  - ${project}\n    trust: high`,
      "projects:\n  - name: app\n    path: srv/app\n    workstations: [dev-1]",
      `projects:\n  - ${project}\n  - ${project}`,
      "projets: []",
    ]) {
      expect(loadSettings(configDir({ "hub.yaml": yaml })).ok).toBe(false);
    }
  });

  test("reads the daily budget and the quiet hours, in the zone hub.yaml names", () => {
    const yaml =
      "timezone: Europe/Paris\nbudget:\n  daily: 12.5\nquietHours:\n  from: '22:00'\n  to: '07:00'\n";
    expect(loadSettings(configDir({ "hub.yaml": yaml }))).toMatchObject({
      ok: true,
      settings: {
        limits: {
          timezone: "Europe/Paris",
          dailyBudget: 12.5,
          quietHours: { from: "22:00", to: "07:00" },
        },
      },
    });
  });

  test("reads the session limits, each one optional", () => {
    const limits = (yaml: string) => {
      const result = loadSettings(configDir({ "hub.yaml": yaml }));
      return result.ok ? result.settings.limits.sessions : result.error;
    };
    expect(limits("sessions:\n  perWorkstation: 3\n  total: 8\n")).toEqual({
      perWorkstation: 3,
      total: 8,
    });
    expect(limits("sessions:\n  total: 8\n")).toEqual({ perWorkstation: null, total: 8 });
  });

  test("refuses session limits that are not positive whole numbers, or unknown keys", () => {
    for (const yaml of [
      "sessions:\n  total: 0\n",
      "sessions:\n  perWorkstation: 1.5\n",
      "sessions:\n  perWorkstation: -1\n",
      "sessions:\n  perHour: 4\n",
    ]) {
      expect(loadSettings(configDir({ "hub.yaml": yaml })).ok).toBe(false);
    }
  });

  test("refuses a budget or quiet hours without a zone, and values that make no sense", () => {
    for (const yaml of [
      "budget:\n  daily: 10\n",
      "quietHours:\n  from: '22:00'\n  to: '07:00'\n",
      "timezone: Mars/Olympus\nbudget:\n  daily: 10\n",
      "timezone: UTC\nbudget:\n  daily: 0\n",
      "timezone: UTC\nbudget:\n  daily: 10\n  weekly: 50\n",
      "timezone: UTC\nquietHours:\n  from: '25:00'\n  to: '07:00'\n",
      "timezone: UTC\nquietHours:\n  from: '22:00'\n  to: '22:00'\n",
    ]) {
      expect(loadSettings(configDir({ "hub.yaml": yaml })).ok).toBe(false);
    }
  });

  test("reads the archive's retention, and refuses one that is not a whole number of days", () => {
    expect(
      loadSettings(configDir({ "hub.yaml": "archive:\n  retentionDays: 30\n" })),
    ).toMatchObject({ ok: true, settings: { retentionDays: 30 } });
    for (const yaml of [
      "archive:\n  retentionDays: 0\n",
      "archive:\n  retentionDays: 1.5\n",
      "archive:\n  retentionDays: 30\n  size: 10\n",
      "archive: {}\n",
    ]) {
      expect(loadSettings(configDir({ "hub.yaml": yaml })).ok).toBe(false);
    }
  });

  test("reads the rotation of the hub session, each key optional, and refuses odd values", () => {
    expect(loadSettings(configDir({ "hub.yaml": "rotation:\n  idleHours: 1.5\n" }))).toMatchObject({
      ok: true,
      settings: { rotation: { idleHours: 1.5, contextPercent: DEFAULT_ROTATION.contextPercent } },
    });
    expect(
      loadSettings(configDir({ "hub.yaml": "rotation:\n  contextPercent: 70\n" })),
    ).toMatchObject({
      ok: true,
      settings: { rotation: { idleHours: DEFAULT_ROTATION.idleHours, contextPercent: 70 } },
    });
    for (const yaml of [
      "rotation:\n  idleHours: 0\n",
      "rotation:\n  contextPercent: 5\n",
      "rotation:\n  contextPercent: 99\n",
      "rotation:\n  contextPercent: 50.5\n",
      "rotation:\n  turns: 10\n",
    ]) {
      expect(loadSettings(configDir({ "hub.yaml": yaml })).ok).toBe(false);
    }
  });

  test("reads how long a request waits for an offline workstation, and refuses odd values", () => {
    expect(loadSettings(configDir({ "hub.yaml": "waiting:\n  hours: 2.5\n" }))).toMatchObject({
      ok: true,
      settings: { waitHours: 2.5 },
    });
    for (const yaml of [
      "waiting:\n  hours: 0\n",
      "waiting:\n  hours: 721\n",
      "waiting:\n  days: 1\n",
    ]) {
      expect(loadSettings(configDir({ "hub.yaml": yaml })).ok).toBe(false);
    }
  });

  test("reads the backup, with seven kept by default, and refuses what age cannot encrypt to", () => {
    const recipient = `age1${"q".repeat(58)}`;
    const yaml = (extra: string) =>
      `backup:\n  directory: /srv/backups\n  recipient: ${recipient}\n${extra}`;
    expect(loadSettings(configDir({ "hub.yaml": yaml("") }))).toMatchObject({
      ok: true,
      settings: { backup: { directory: "/srv/backups", recipient, keep: 7 } },
    });
    expect(loadSettings(configDir({ "hub.yaml": yaml("  keep: 30\n") }))).toMatchObject({
      settings: { backup: { keep: 30 } },
    });
    for (const bad of [
      `backup:\n  directory: backups\n  recipient: ${recipient}\n`,
      "backup:\n  directory: /srv/backups\n  recipient: AGE-SECRET-KEY-1ABC\n",
      "backup:\n  directory: /srv/backups\n",
      yaml("  keep: 0\n"),
    ]) {
      expect(loadSettings(configDir({ "hub.yaml": bad })).ok).toBe(false);
    }
  });

  test("refuses a base branch git could read as an option", () => {
    const yaml =
      "projects:\n  - name: app\n    path: /srv/app\n    workstations: [dev-1]\n    baseBranch: --upload-pack=x";
    expect(loadSettings(configDir({ "hub.yaml": yaml })).ok).toBe(false);
  });

  test("refuses YAML that does not parse and an empty RULES.md", () => {
    expect(loadSettings(configDir({ "hub.yaml": "projects: [" })).ok).toBe(false);
    expect(loadSettings(configDir({ "RULES.md": "\n" })).ok).toBe(false);
  });
});
