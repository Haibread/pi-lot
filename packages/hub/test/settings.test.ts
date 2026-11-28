import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SYSTEM_PROMPT } from "../src/agent.ts";
import { loadSettings } from "../src/settings.ts";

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
      settings: { projects: [], rules: SYSTEM_PROMPT, rulesFile: null },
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
