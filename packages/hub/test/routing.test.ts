import { describe, expect, test } from "bun:test";
import { parseDesignation, Router } from "../src/routing.ts";
import { Project } from "../src/settings.ts";
import { fakeWorker, Registry, sequentialIds } from "./support.ts";

const app = Project.parse({
  name: "app",
  path: "/srv/repos/app",
  workstations: ["dev-1", "dev-2"],
  baseBranch: "develop",
});

function setup(projects = [app]) {
  const registry = new Registry({ newId: sequentialIds() });
  return { registry, router: new Router(registry, projects) };
}

describe("parseDesignation", () => {
  test("reads @<workstation> at the start of a message", () => {
    expect(parseDesignation("@dev-2 run the tests")).toEqual({
      workstation: "dev-2",
      text: "run the tests",
    });
    expect(parseDesignation("  @dev-2\nrun\nthe tests ")).toEqual({
      workstation: "dev-2",
      text: "run\nthe tests",
    });
    expect(parseDesignation("@dev-2")).toEqual({ workstation: "dev-2", text: "" });
  });

  test("leaves any other message to the LLM", () => {
    expect(parseDesignation("run the tests on @dev-2")).toBeNull();
    expect(parseDesignation("@dev-2, run the tests")).toBeNull();
    expect(parseDesignation("email@example.org")).toBeNull();
  });
});

describe("Router", () => {
  test("starts a project's session on its first online workstation, from its base branch", () => {
    const { registry, router } = setup();
    const sent = fakeWorker(registry, { name: "dev-2" });
    const result = router.createSession({ project: "app", prompt: "go" });
    expect(result).toMatchObject({
      ok: true,
      value: {
        session: { worker: "dev-2", cwd: "/srv/repos/app", label: "app" },
        skipped: ["dev-1"],
      },
    });
    expect(sent[0]).toEqual({
      type: "session.create",
      body: {
        sessionId: "s-1",
        cwd: "/srv/repos/app",
        prompt: "go",
        label: "app",
        baseBranch: "develop",
      },
    });
  });

  test("passes over an offline preferred workstation and says so", () => {
    const { registry, router } = setup();
    fakeWorker(registry, { name: "dev-1" });
    registry.disconnectWorker("dev-1");
    fakeWorker(registry, { name: "dev-2" });
    expect(router.createSession({ project: "app", prompt: "go" })).toMatchObject({
      ok: true,
      value: { session: { worker: "dev-2" }, skipped: ["dev-1"] },
    });
  });

  test("a project whose offline rule refuses only runs on its first workstation", () => {
    const { registry, router } = setup([{ ...app, offline: "refuse" }]);
    fakeWorker(registry, { name: "dev-2" });
    expect(router.createSession({ project: "app", prompt: "go" })).toEqual({
      ok: false,
      error: "unknown workstation dev-1",
    });
  });

  test("refuses when no workstation of the project is online", () => {
    const { router } = setup();
    expect(router.createSession({ project: "app", prompt: "go" })).toEqual({
      ok: false,
      error: "no workstation of project app is online (dev-1, dev-2)",
    });
  });

  test("refuses an unknown project, a project with a cwd, and a cwd without workstation", () => {
    const { registry, router } = setup();
    fakeWorker(registry);
    expect(router.createSession({ project: "nope", prompt: "go" })).toMatchObject({
      error: "unknown project nope",
    });
    expect(router.createSession({ project: "app", cwd: "/srv/repos", prompt: "go" })).toMatchObject(
      { error: "give a project or a cwd, not both" },
    );
    expect(router.createSession({ cwd: "/srv/repos", prompt: "go" })).toMatchObject({
      error: "give a workstation with the cwd",
    });
    expect(registry.sessions.size).toBe(0);
  });

  test("holds the tools to the designated workstation", () => {
    const { registry, router } = setup();
    fakeWorker(registry, { name: "dev-1" });
    fakeWorker(registry, { name: "dev-2" });
    const elsewhere = router.createSession({
      workstation: "dev-1",
      cwd: "/srv/repos",
      prompt: "a",
    });
    router.designate("dev-2");
    expect(router.createSession({ workstation: "dev-1", cwd: "/srv/repos", prompt: "b" })).toEqual({
      ok: false,
      error: "the user designated dev-2 for this message",
    });
    expect(router.createSession({ project: "app", prompt: "c" })).toMatchObject({
      ok: true,
      value: { session: { worker: "dev-2" } },
    });
    expect(router.createSession({ cwd: "/srv/repos", prompt: "d" })).toMatchObject({
      ok: true,
      value: { session: { worker: "dev-2" } },
    });
    expect(elsewhere.ok && router.sendToSession(elsewhere.value.session.sessionId, "x")).toEqual({
      ok: false,
      error: "the user designated dev-2 for this message; s-1 runs on dev-1",
    });
  });

  test("lists the projects for the state", () => {
    const { router } = setup([
      { ...app, description: "the app", keywords: ["web"] },
      Project.parse({
        name: "notes",
        path: "/srv/notes",
        workstations: ["dev-2"],
        offline: "refuse",
      }),
    ]);
    router.designate("dev-2");
    expect(router.describe()).toBe(
      [
        "Projects:",
        "- app: the app; keywords web; in /srv/repos/app; on dev-1, dev-2; base branch develop",
        "- notes: in /srv/notes; on dev-2; only on dev-2",
        "The user designated workstation dev-2 for this message: start and message sessions there only.",
      ].join("\n"),
    );
    expect(setup([]).router.describe()).toBe("Projects:\n- none declared");
  });
});
