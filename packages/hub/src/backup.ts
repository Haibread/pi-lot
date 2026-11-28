// The hub's daily backup: a consistent snapshot of its database, encrypted for the owner's age
// public key and written to a directory the owner synchronises. The snapshot is taken in memory,
// so no plaintext copy ever reaches the disk, and the private key is never on the hub.
import {
  chmodSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { Encrypter } from "age-encryption";
import { log } from "./log.ts";

export interface BackupConfig {
  directory: string;
  recipient: string;
  keep: number;
}

export const DEFAULT_KEEP = 7;
const DAY_MS = 86_400_000;
const NAME = /^hub-\d{4}-\d{2}-\d{2}\.db\.age$/;

export interface BackupSource {
  snapshot(): Uint8Array;
}

export interface BackupOptions {
  source: BackupSource;
  onFailure: (text: string) => void;
  now?: () => number;
}

export class Backup {
  readonly #source: BackupSource;
  readonly #onFailure: (text: string) => void;
  readonly #now: () => number;
  #config: BackupConfig | null = null;
  #lastSuccess: number | null = null;
  #failing = false;
  #running = false;

  constructor({ source, onFailure, now = Date.now }: BackupOptions) {
    this.#source = source;
    this.#onFailure = onFailure;
    this.#now = now;
  }

  configure(config: BackupConfig | null): void {
    this.#config = config;
    this.#lastSuccess = config === null ? null : newestBackupAt(config.directory);
  }

  get lastSuccess(): number | null {
    return this.#lastSuccess;
  }

  get enabled(): boolean {
    return this.#config !== null;
  }

  // Called on a timer: runs a backup when the last good one is a day old or there is none.
  async runIfDue(): Promise<void> {
    const due = this.#lastSuccess === null || this.#now() - this.#lastSuccess >= DAY_MS;
    if (this.#config !== null && due) {
      await this.run();
    }
  }

  async run(): Promise<boolean> {
    const config = this.#config;
    if (config === null || this.#running) {
      return false;
    }
    this.#running = true;
    try {
      const at = this.#now();
      await writeEncrypted(config, this.#source.snapshot(), at);
      rotate(config);
      this.#lastSuccess = at;
      this.#failing = false;
      log.info("backup.done", { directory: config.directory });
      return true;
    } catch (error) {
      log.error("backup.failed", { error });
      if (!this.#failing) {
        this.#failing = true;
        this.#onFailure(`The daily backup failed: ${(error as Error).message}`);
      }
      return false;
    } finally {
      this.#running = false;
    }
  }
}

export const backupName = (at: number): string =>
  `hub-${new Date(at).toISOString().slice(0, 10)}.db.age`;

async function writeEncrypted(config: BackupConfig, data: Uint8Array, at: number): Promise<void> {
  const encrypter = new Encrypter();
  encrypter.addRecipient(config.recipient);
  const encrypted = await encrypter.encrypt(data);
  mkdirSync(config.directory, { recursive: true, mode: 0o700 });
  const target = join(config.directory, backupName(at));
  // Written under a name rotation ignores and renamed, so a crash never leaves a truncated backup.
  const partial = `${target}.partial`;
  try {
    writeFileSync(partial, encrypted, { mode: 0o600 });
    chmodSync(partial, 0o600);
    renameSync(partial, target);
  } catch (error) {
    rmSync(partial, { force: true });
    throw error;
  }
}

function backupNames(directory: string): string[] {
  try {
    return readdirSync(directory)
      .filter((name) => NAME.test(name))
      .sort();
  } catch {
    return [];
  }
}

function newestBackupAt(directory: string): number | null {
  const newest = backupNames(directory).at(-1);
  return newest === undefined ? null : statSync(join(directory, newest)).mtimeMs;
}

function rotate({ directory, keep }: BackupConfig): void {
  for (const name of backupNames(directory).slice(0, -keep)) {
    rmSync(join(directory, name), { force: true });
  }
}
