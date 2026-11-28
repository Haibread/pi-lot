import { describe, expect, test } from "bun:test";
import { NO_LIMITS } from "../src/budget.ts";
import { parseDesignation, Router } from "../src/routing.ts";
import { Project } from "../src/settings.ts";
import { MAX_WAITING, type WaitingRequest } from "../src/waiting.ts";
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

  test("refuses when no workstation of the project is enrolled", () => {
    const { router } = setup();
    expect(router.createSession({ project: "app", prompt: "go" })).toEqual({
      ok: false,
      error: "no workstation of project app is enrolled (dev-1, dev-2)",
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
    expect(
      elsewhere.ok &&
        elsewhere.value.kind === "started" &&
        router.sendToSession(elsewhere.value.session.sessionId, "x"),
    ).toEqual({
      ok: false,
      error: "the user designated dev-2 for this message; s-1 runs on dev-1",
    });
  });

  describe("an offline workstation", () => {
    const offline = (registry: Registry, name: string) => {
      const sent = fakeWorker(registry, { name });
      registry.disconnectWorker(name);
      return sent;
    };

    test("an urgent request is refused with the alternatives: another workstation of the project, or waiting", () => {
      const { registry, router } = setup([{ ...app, offline: "refuse" }]);
      offline(registry, "dev-1");
      fakeWorker(registry, { name: "dev-2" });
      const result = router.createSession({ project: "app", prompt: "go" });
      expect(result.ok).toBe(false);
      const error = result.ok ? "" : result.error;
      expect(error).toStartWith("dev-1 is offline. Offer the user: ");
      expect(error).toContain("start it now on dev-2, with workstation dev-2");
      expect(error).toContain('urgency "background"');
      expect(error).toContain("when dev-1 is back, within 24 h");
      expect(router.waiting.list()).toEqual([]);
    });

    test("a designated workstation that is offline points the user to another one by @", () => {
      const { registry, router } = setup();
      offline(registry, "dev-1");
      fakeWorker(registry, { name: "dev-2" });
      router.designate("dev-1");
      const result = router.createSession({ project: "app", prompt: "go" });
      expect(result.ok ? "" : result.error).toContain(
        "the user designated dev-1: they can send the message again starting with @dev-2",
      );
    });

    test("a request without a project is offered the online workstations that allow its directory", () => {
      const { registry, router } = setup();
      offline(registry, "dev-1");
      fakeWorker(registry, { name: "dev-2", allowedDirs: ["/elsewhere"] });
      fakeWorker(registry, { name: "dev-3" });
      const result = router.createSession({
        workstation: "dev-1",
        cwd: "/srv/repos/app",
        prompt: "go",
      });
      const error = result.ok ? "" : result.error;
      expect(error).toContain("start it now on dev-3, with workstation dev-3");
      expect(error).not.toContain("dev-2");
    });

    test("a background request waits, past the budget and the limits, which apply when it starts", () => {
      const { registry, router } = setup([{ ...app, offline: "refuse" }]);
      const sent = offline(registry, "dev-1");
      router.budget.configure({ ...NO_LIMITS, sessions: { perWorkstation: null, total: 0 } });
      const queued: WaitingRequest[] = [];
      router.queued = (request) => queued.push(request);
      router.origin = "web:c1";
      const result = router.createSession({
        project: "app",
        prompt: "run the benchmarks",
        label: "bench",
        urgency: "background",
      });
      expect(result).toMatchObject({
        ok: true,
        value: {
          kind: "waiting",
          request: {
            workstations: ["dev-1"],
            project: "app",
            cwd: null,
            prompt: "run the benchmarks",
            label: "bench",
            readOnly: false,
            conversation: "web:c1",
          },
        },
      });
      expect(queued).toHaveLength(1);
      expect(sent).toEqual([]);
      expect(registry.sessions.size).toBe(0);
    });

    test("waits for any workstation of a fallback project, and starts on the first one back", () => {
      const { registry, router } = setup();
      offline(registry, "dev-1");
      offline(registry, "dev-2");
      const result = router.createSession({ project: "app", prompt: "go", urgency: "background" });
      const request = result.ok && result.value.kind === "waiting" ? result.value.request : null;
      expect(request?.workstations).toEqual(["dev-1", "dev-2"]);
      if (!request) {
        return;
      }
      expect(router.launch(request)).toEqual({ kind: "offline" });
      const sent = fakeWorker(registry, { name: "dev-2" });
      expect(router.launch(request)).toMatchObject({
        kind: "started",
        session: { worker: "dev-2", cwd: "/srv/repos/app", label: "app" },
      });
      expect(sent[0]).toMatchObject({
        type: "session.create",
        body: { cwd: "/srv/repos/app", prompt: "go", baseBranch: "develop" },
      });
    });

    test("an enrolled workstation not connected since the hub started is known, an unknown one is not", () => {
      const { registry, router } = setup();
      registry.enrolled = () => ["dev-1"];
      expect(
        router.createSession({
          workstation: "dev-1",
          cwd: "/srv/repos",
          prompt: "go",
          urgency: "background",
        }),
      ).toMatchObject({ ok: true, value: { kind: "waiting" } });
      expect(
        router.createSession({
          workstation: "dev-9",
          cwd: "/srv/repos",
          prompt: "go",
          urgency: "background",
        }),
      ).toEqual({ ok: false, error: "unknown workstation dev-9" });
      expect(registry.describe()).toContain(
        "- dev-1 (offline, not connected since the hub started)",
      );
    });

    test("refuses to wait for a directory the workstation does not allow", () => {
      const { registry, router } = setup();
      offline(registry, "dev-1");
      expect(
        router.createSession({
          workstation: "dev-1",
          cwd: "/etc",
          prompt: "go",
          urgency: "background",
        }),
      ).toEqual({ ok: false, error: "/etc is not inside a directory dev-1 allows" });
    });

    test("holds a request back while the limits or the budget refuse it, and fails one whose project is gone", () => {
      const { registry, router } = setup();
      offline(registry, "dev-1");
      offline(registry, "dev-2");
      const result = router.createSession({ project: "app", prompt: "go", urgency: "background" });
      const request = result.ok && result.value.kind === "waiting" ? result.value.request : null;
      if (!request) {
        throw new Error("expected a waiting request");
      }
      fakeWorker(registry, { name: "dev-1" });
      router.budget.configure({ ...NO_LIMITS, sessions: { perWorkstation: 0, total: null } });
      expect(router.launch(request)).toEqual({
        kind: "held",
        workstation: "dev-1",
        reason: expect.stringContaining("the limit is 0"),
      });
      router.budget.configure(NO_LIMITS);
      router.setProjects([]);
      expect(router.launch(request)).toEqual({
        kind: "failed",
        error: "project app is no longer declared",
      });
    });

    test("refuses a request past the most that may wait", () => {
      const { registry, router } = setup();
      offline(registry, "dev-1");
      const wait = () =>
        router.createSession({
          workstation: "dev-1",
          cwd: "/srv/repos",
          prompt: "go",
          urgency: "background",
        });
      for (let n = 0; n < MAX_WAITING; n++) {
        expect(wait().ok).toBe(true);
      }
      expect(wait()).toEqual({
        ok: false,
        error: expect.stringContaining(
          `dev-1 is offline, and ${MAX_WAITING} requests already wait`,
        ),
      });
    });
  });

  describe("session limits", () => {
    const limit = (router: Router, sessions: { perWorkstation?: number; total?: number }) =>
      router.budget.configure({
        ...NO_LIMITS,
        sessions: { perWorkstation: null, total: null, ...sessions },
      });
    const start = (router: Router, workstation: string) =>
      router.createSession({ workstation, cwd: "/srv/repos/app", prompt: "go" });

    test("refuses a session past the limit of its workstation, and only there", () => {
      const { registry, router } = setup();
      fakeWorker(registry, { name: "dev-1" });
      fakeWorker(registry, { name: "dev-2" });
      limit(router, { perWorkstation: 2 });
      expect(start(router, "dev-1").ok).toBe(true);
      expect(start(router, "dev-1").ok).toBe(true);
      expect(start(router, "dev-1")).toEqual({
        ok: false,
        error: expect.stringContaining("2 sessions are active on dev-1, the limit is 2"),
      });
      expect(start(router, "dev-2").ok).toBe(true);
    });

    test("refuses a session past the limit over every workstation", () => {
      const { registry, router } = setup();
      fakeWorker(registry, { name: "dev-1" });
      fakeWorker(registry, { name: "dev-2" });
      limit(router, { total: 2 });
      expect(start(router, "dev-1").ok).toBe(true);
      expect(start(router, "dev-2").ok).toBe(true);
      expect(start(router, "dev-2")).toEqual({
        ok: false,
        error: expect.stringContaining("2 sessions are active, the limit is 2"),
      });
    });

    test("counts sessions that start or run, not those waiting, ended or lost", () => {
      const { registry, router } = setup();
      fakeWorker(registry);
      limit(router, { perWorkstation: 1 });
      for (const status of ["idle", "exited", "failed", "interrupted", "lost"] as const) {
        registry.sessions.set(status, {
          sessionId: status,
          worker: "dev-1",
          cwd: "/srv/repos/app",
          label: undefined,
          status,
          cost: 0,
        });
      }
      expect(start(router, "dev-1").ok).toBe(true);
      expect(start(router, "dev-1").ok).toBe(false);
    });

    test("a limit raised again lets sessions start", () => {
      const { registry, router } = setup();
      fakeWorker(registry);
      limit(router, { total: 1 });
      expect(start(router, "dev-1").ok).toBe(true);
      expect(start(router, "dev-1").ok).toBe(false);
      limit(router, { total: 2 });
      expect(start(router, "dev-1").ok).toBe(true);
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
