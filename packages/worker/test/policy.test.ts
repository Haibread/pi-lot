import { describe, expect, test } from "bun:test";
import { DEV_DEFAULT_POLICY, evaluate, gitPushes, shellWords } from "../src/policy.ts";

function bash(command: string, branch: string | null = "pi-lot/s-1") {
  return evaluate(
    DEV_DEFAULT_POLICY,
    { toolName: "bash", input: { command } },
    { currentBranch: async () => branch },
  );
}

describe("shellWords", () => {
  test("keeps quoted words whole", () => {
    expect(shellWords(`git commit -m "fix the thing" --author='A B'`)).toEqual([
      "git",
      "commit",
      "-m",
      "fix the thing",
      "--author=A B",
    ]);
  });
});

describe("gitPushes", () => {
  test("finds pushes in chained commands and skips git's own options", () => {
    expect(gitPushes("bun test && git -C repo -c a=b push origin feat:main; echo done")).toEqual([
      { refspecs: ["feat:main"], all: false },
    ]);
  });
});

describe("dev-default policy", () => {
  test.each([
    "git push origin main",
    "git push origin fix/x:main",
    "git push --force-with-lease origin fix/flaky-calendar-test:main",
    "git push origin +HEAD:refs/heads/master",
    "cd repo && git push -u origin HEAD:main",
    "/usr/bin/git push origin main",
    "git push --all origin",
    "git push -o ci.skip origin main",
  ])("asks before %s", async (command) => {
    expect(await bash(command)).toMatchObject({
      action: "ask",
      rule: { id: "push-protected-branch", sensitive: true },
      command,
    });
  });

  test.each([
    "git push origin pi-lot/s-1",
    "git push -u origin HEAD:feat/routing",
    "git push origin main-fixes",
    "git status && git log --oneline",
  ])("allows %s", async (command) => {
    expect((await bash(command)).action).toBe("allow");
  });

  test("a push mentioned as text errs toward asking", async () => {
    expect((await bash("echo git push origin main")).action).toBe("ask");
  });

  test("a push without a refspec asks only when the current branch is protected", async () => {
    expect((await bash("git push", "pi-lot/s-1")).action).toBe("allow");
    expect((await bash("git push", "main")).action).toBe("ask");
  });

  test("every tool other than bash is allowed", async () => {
    const decision = await evaluate(
      DEV_DEFAULT_POLICY,
      { toolName: "write", input: { path: ".git/config", content: "" } },
      { currentBranch: async () => "main" },
    );
    expect(decision.action).toBe("allow");
  });
});
