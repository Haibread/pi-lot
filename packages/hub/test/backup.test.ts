import { afterEach, describe, expect, test } from "bun:test";
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Decrypter, generateIdentity, identityToRecipient } from "age-encryption";
import { Backup, type BackupConfig } from "../src/backup.ts";
import { Store } from "../src/store.ts";

const DAY = 86_400_000;
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

async function setup(keep = 3) {
  const dir = mkdtempSync(join(tmpdir(), "pi-lot-backup-"));
  dirs.push(dir);
  const identity = await generateIdentity();
  const config: BackupConfig = {
    directory: join(dir, "out"),
    recipient: await identityToRecipient(identity),
    keep,
  };
  const store = new Store(join(dir, "state", "hub.db"));
  store.addSpend(1, 4.2);
  const failures: string[] = [];
  let now = Date.UTC(2026, 10, 1, 3);
  const backup = new Backup({
    source: store,
    onFailure: (text) => failures.push(text),
    now: () => now,
  });
  backup.configure(config);
  return {
    dir,
    identity,
    config,
    store,
    backup,
    failures,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

describe("Backup", () => {
  test("writes a 0600 file the owner's private key opens to the database", async () => {
    const { backup, config, identity, dir } = await setup();
    expect(await backup.run()).toBe(true);
    const file = join(config.directory, "hub-2026-11-01.db.age");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const decrypter = new Decrypter();
    decrypter.addIdentity(identity);
    const plain = await decrypter.decrypt(readFileSync(file));
    const restored = join(dir, "restored.db");
    writeFileSync(restored, plain);
    const copy = new Store(restored);
    expect(copy.spendSince(0)).toEqual([{ at: 1, amount: 4.2 }]);
    copy.close();
  });

  test("leaves no plaintext on the disk", async () => {
    const { backup, config, dir } = await setup();
    await backup.run();
    const files = [...readdirSync(dir, { recursive: true, encoding: "utf8" })];
    expect(files.filter((name) => name.endsWith(".db.age"))).toHaveLength(1);
    expect(files.filter((name) => name.endsWith(".partial"))).toEqual([]);
    const header = readFileSync(join(config.directory, "hub-2026-11-01.db.age")).subarray(0, 21);
    expect(new TextDecoder().decode(header)).toBe("age-encryption.org/v1");
    for (const name of files.filter((n) => n.endsWith(".age"))) {
      expect(readFileSync(join(dir, name)).includes(Buffer.from("SQLite format 3"))).toBe(false);
    }
  });

  test("keeps the newest `keep` backups", async () => {
    const { backup, config, advance } = await setup(2);
    for (let i = 0; i < 4; i++) {
      await backup.run();
      advance(DAY);
    }
    expect(readdirSync(config.directory).sort()).toEqual([
      "hub-2026-11-03.db.age",
      "hub-2026-11-04.db.age",
    ]);
  });

  test("runs once a day, and again after a restart only when the last one is old", async () => {
    const { backup, config, advance, store, failures } = await setup();
    await backup.runIfDue();
    expect(backup.lastSuccess).not.toBeNull();
    const first = backup.lastSuccess;
    advance(DAY / 2);
    await backup.runIfDue();
    expect(backup.lastSuccess).toBe(first);
    const file = join(config.directory, "hub-2026-11-01.db.age");
    utimesSync(file, (first ?? 0) / 1000, (first ?? 0) / 1000);
    const restarted = new Backup({
      source: store,
      onFailure: (t) => failures.push(t),
      now: () => (first ?? 0) + DAY / 2,
    });
    restarted.configure(config);
    expect(restarted.lastSuccess).toBe(first);
    advance(DAY);
    await backup.runIfDue();
    expect(backup.lastSuccess).toBeGreaterThan(first ?? 0);
  });

  test("tells the owner once of a failure, then again after a success", async () => {
    const { backup, config, failures, advance } = await setup();
    backup.configure({ ...config, recipient: "age1nope" });
    expect(await backup.run()).toBe(false);
    expect(await backup.run()).toBe(false);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toContain("The daily backup failed");
    expect(backup.lastSuccess).toBeNull();
    backup.configure(config);
    expect(await backup.run()).toBe(true);
    advance(DAY);
    backup.configure({ ...config, recipient: "age1nope" });
    await backup.run();
    expect(failures).toHaveLength(2);
  });

  test("does nothing without a configuration", async () => {
    const { backup, dir } = await setup();
    backup.configure(null);
    await backup.runIfDue();
    expect(backup.enabled).toBe(false);
    expect(readdirSync(dir)).toEqual(["state"]);
  });
});
