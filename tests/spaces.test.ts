import { pino } from "pino";
import { describe, expect, it } from "vitest";
import type { MatrixEvent, SyncResponse } from "../src/matrix.ts";
import { isSpaceInvite, SpaceFollower } from "../src/spaces.ts";
import { fakeChat } from "./fakes.ts";

const SPACE = "!space:localhost";
const OTHER_SPACE = "!other:localhost";

function setup(allowed: string[] = [SPACE]) {
  const chat = fakeChat();
  chat.getSpaceHierarchy.mockImplementation(async (spaceId) =>
    spaceId === SPACE
      ? [
          { room_id: SPACE, room_type: "m.space" },
          { room_id: "!general:localhost" },
          { room_id: "!sub:localhost", room_type: "m.space" },
          { room_id: "!sub-room:localhost" },
        ]
      : [{ room_id: spaceId, room_type: "m.space" }],
  );
  const follower = new SpaceFollower({
    allowedSpaces: new Set(allowed),
    chat,
    log: pino({ level: "silent" }),
  });
  return { chat, follower };
}

function joinedSync(...roomIds: string[]): SyncResponse {
  return {
    next_batch: "s1",
    rooms: { join: Object.fromEntries(roomIds.map((id) => [id, {}])) },
  };
}

const childEvent: MatrixEvent = {
  type: "m.space.child",
  sender: "@admin:localhost",
  state_key: "!new:localhost",
  content: { via: ["localhost"] },
};

describe("SpaceFollower", () => {
  it("joins an allowlisted space and every room in it, subspaces included", async () => {
    const { chat, follower } = setup();
    follower.onSpaceInvite(SPACE, "@anyone:localhost");
    await follower.drain();
    expect(chat.joinRoom.mock.calls.map(([id]) => id)).toEqual([
      SPACE,
      "!general:localhost",
      "!sub:localhost",
      "!sub-room:localhost",
    ]);
  });

  it("ignores an invite to a space outside the allowlist", async () => {
    const { chat, follower } = setup();
    follower.onSpaceInvite(OTHER_SPACE, "@admin:localhost");
    await follower.drain();
    expect(chat.joinRoom).not.toHaveBeenCalled();
    expect(chat.getSpaceHierarchy).not.toHaveBeenCalled();
  });

  it("does not rejoin rooms it is already in at start-up", async () => {
    const { chat, follower } = setup();
    follower.trackMembership(joinedSync(SPACE, "!general:localhost"));
    follower.start();
    await follower.drain();
    expect(chat.joinRoom.mock.calls.map(([id]) => id)).toEqual([
      "!sub:localhost",
      "!sub-room:localhost",
    ]);
  });

  it("does not rejoin the rooms the homeserver lists as joined, without a full sync", async () => {
    const { chat, follower } = setup();
    chat.getJoinedRooms.mockResolvedValue([SPACE, "!general:localhost"]);
    follower.start();
    await follower.drain();
    expect(chat.joinRoom.mock.calls.map(([id]) => id)).toEqual([
      "!sub:localhost",
      "!sub-room:localhost",
    ]);
  });

  it("joins the rooms a followed space gains", async () => {
    const { chat, follower } = setup();
    follower.trackMembership(joinedSync(SPACE));
    follower.start();
    await follower.drain();
    chat.joinRoom.mockClear();
    chat.getSpaceHierarchy.mockResolvedValueOnce([
      { room_id: SPACE, room_type: "m.space" },
      { room_id: "!general:localhost" },
      { room_id: "!new:localhost" },
    ]);
    follower.onTimeline(SPACE, [childEvent]);
    await follower.drain();
    expect(chat.joinRoom.mock.calls.map(([id]) => id)).toEqual([
      "!new:localhost",
    ]);
  });

  it("follows the subspaces it discovers", async () => {
    const { chat, follower } = setup();
    follower.onSpaceInvite(SPACE, "@admin:localhost");
    await follower.drain();
    chat.getSpaceHierarchy.mockClear();
    follower.onTimeline("!sub:localhost", [childEvent]);
    await follower.drain();
    expect(chat.getSpaceHierarchy).toHaveBeenCalledWith("!sub:localhost");
  });

  it("ignores child events in rooms it does not follow", async () => {
    const { chat, follower } = setup();
    follower.onTimeline("!random:localhost", [childEvent]);
    await follower.drain();
    expect(chat.getSpaceHierarchy).not.toHaveBeenCalled();
  });

  it("keeps joining the other rooms when one refuses the bot", async () => {
    const { chat, follower } = setup();
    chat.joinRoom.mockImplementation(async (roomId) => {
      if (roomId === "!general:localhost") {
        throw new Error("M_FORBIDDEN");
      }
    });
    follower.onSpaceInvite(SPACE, "@admin:localhost");
    await follower.drain();
    expect(chat.joinRoom).toHaveBeenCalledWith("!sub-room:localhost");
  });

  it("waits for an invite when it cannot join an allowlisted space", async () => {
    const { chat, follower } = setup();
    chat.joinRoom.mockRejectedValueOnce(new Error("M_FORBIDDEN"));
    follower.start();
    await follower.drain();
    expect(chat.getSpaceHierarchy).not.toHaveBeenCalled();
  });
});

describe("isSpaceInvite", () => {
  it("recognises a space from the invite's create event", () => {
    const create = (type?: string): MatrixEvent => ({
      type: "m.room.create",
      sender: "@admin:localhost",
      state_key: "",
      content: type ? { type } : {},
    });
    expect(isSpaceInvite([create("m.space")])).toBe(true);
    expect(isSpaceInvite([create()])).toBe(false);
    expect(isSpaceInvite([])).toBe(false);
  });
});
