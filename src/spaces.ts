import type { Logger } from "./log.ts";
import type { ChatApi, MatrixEvent, SyncResponse } from "./matrix.ts";

export interface SpaceFollowerOptions {
  allowedSpaces: ReadonlySet<string>;
  chat: ChatApi;
  log: Logger;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// From a room's state, or the stripped state of an invite.
export function isSpace(events: MatrixEvent[]): boolean {
  return events.some(
    (event) =>
      event.type === "m.room.create" && event.content.type === "m.space",
  );
}

// Keeps the bot in every room of the allowlisted spaces, subspaces included:
// on start-up, when invited to one, and whenever a space gains a child.
export class SpaceFollower {
  private readonly options: SpaceFollowerOptions;
  private readonly followed = new Set<string>();
  private readonly joined = new Set<string>();
  private chain: Promise<void> = Promise.resolve();

  constructor(options: SpaceFollowerOptions) {
    this.options = options;
  }

  // A sync resumed from a token lists only the rooms that changed, so the
  // rooms already joined come from the homeserver.
  start(): void {
    this.chain = this.chain
      .then(async () => {
        for (const roomId of await this.options.chat.getJoinedRooms()) {
          this.joined.add(roomId);
        }
      })
      .catch((error: unknown) => {
        this.options.log.warn({ err: error }, "cannot list the joined rooms");
      });
    for (const spaceId of this.options.allowedSpaces) {
      this.schedule(spaceId);
    }
  }

  trackMembership(sync: SyncResponse): void {
    for (const roomId of Object.keys(sync.rooms?.join ?? {})) {
      this.joined.add(roomId);
    }
    for (const roomId of Object.keys(sync.rooms?.leave ?? {})) {
      this.joined.delete(roomId);
    }
  }

  onSpaceInvite(spaceId: string, inviter: string): void {
    if (!this.options.allowedSpaces.has(spaceId)) {
      this.options.log.info(
        { spaceId, inviter },
        "ignoring invite to a space outside the allowlist",
      );
      return;
    }
    this.schedule(spaceId);
  }

  onTimeline(roomId: string, events: MatrixEvent[]): void {
    if (
      this.followed.has(roomId) &&
      events.some((event) => event.type === "m.space.child")
    ) {
      this.schedule(roomId);
    }
  }

  async drain(): Promise<void> {
    await this.chain;
  }

  private schedule(spaceId: string): void {
    this.chain = this.chain
      .then(() => this.follow(spaceId))
      .catch((error: unknown) => {
        this.options.log.error(
          { spaceId, err: error },
          "following space failed",
        );
      });
  }

  private async follow(spaceId: string): Promise<void> {
    const { chat, log } = this.options;
    if (!this.joined.has(spaceId)) {
      try {
        await chat.joinRoom(spaceId);
      } catch (error) {
        log.info(
          { spaceId, reason: errorMessage(error) },
          "cannot join allowlisted space yet: invite the bot to it",
        );
        return;
      }
      this.joined.add(spaceId);
      log.info({ spaceId }, "joined space");
    }
    this.followed.add(spaceId);

    for (const room of await chat.getSpaceHierarchy(spaceId)) {
      if (room.room_id === spaceId) {
        continue;
      }
      if (room.room_type === "m.space") {
        this.followed.add(room.room_id);
      }
      if (this.joined.has(room.room_id)) {
        continue;
      }
      try {
        await chat.joinRoom(room.room_id);
        this.joined.add(room.room_id);
        log.info({ spaceId, roomId: room.room_id }, "joined space room");
      } catch (error) {
        log.info(
          { spaceId, roomId: room.room_id, reason: errorMessage(error) },
          "cannot join space room",
        );
      }
    }
  }
}
