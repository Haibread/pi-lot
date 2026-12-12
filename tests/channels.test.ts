import { pino } from "pino";
import { describe, expect, it } from "vitest";
import { ChannelFactory, describeRoom, roomLink } from "../src/channels.ts";
import type { MatrixEvent } from "../src/matrix.ts";
import { fakeChat } from "./fakes.ts";

const BOT = "@pi:localhost";
const LOBBY = "!lobby:localhost";
const SPACE = "!space:localhost";

function state(
  type: string,
  stateKey: string,
  content: Record<string, unknown>,
): MatrixEvent {
  return { type, sender: "@admin:localhost", state_key: stateKey, content };
}

function setup(lobbyState: MatrixEvent[]) {
  const chat = fakeChat();
  chat.getRoomState.mockResolvedValue(lobbyState);
  const factory = new ChannelFactory(chat, BOT, pino({ level: "silent" }));
  return { chat, factory };
}

describe("describeRoom", () => {
  it("reads the topic and the parent space", () => {
    expect(
      describeRoom([
        state("m.room.topic", "", { topic: "  Terraform only  " }),
        state("m.space.parent", SPACE, { via: ["localhost"] }),
      ]),
    ).toEqual({
      topic: "Terraform only",
      topicSender: "@admin:localhost",
      spaceId: SPACE,
    });
  });

  it("ignores an empty topic and a removed parent", () => {
    expect(
      describeRoom([
        state("m.room.topic", "", { topic: " " }),
        state("m.space.parent", SPACE, {}),
      ]),
    ).toEqual({ topic: undefined, spaceId: undefined });
  });
});

describe("ChannelFactory", () => {
  it("creates the channel in the lobby's space and invites the requester", async () => {
    const { chat, factory } = setup([
      state("m.space.parent", SPACE, { via: ["localhost"] }),
    ]);
    const ref = await factory.create(LOBBY, "@admin:localhost", {
      name: "postgres",
      topic: "Migrate to Postgres 18",
    });

    const options = chat.createRoom.mock.calls[0][0];
    expect(options.name).toBe("postgres");
    expect(options.topic).toBe("Migrate to Postgres 18");
    expect(options.invite).toEqual(["@admin:localhost"]);
    expect(options.initialState.map((event) => event.type)).toEqual([
      "m.room.join_rules",
      "m.space.parent",
    ]);
    expect(chat.setRoomState).toHaveBeenCalledWith(
      SPACE,
      "m.space.child",
      "!new:localhost",
      { via: ["localhost"] },
    );
    expect(ref).toEqual({
      roomId: "!new:localhost",
      link: roomLink("!new:localhost", "localhost"),
      inSpace: true,
    });
  });

  it("creates a standalone channel when the lobby is in no space", async () => {
    const { chat, factory } = setup([]);
    const ref = await factory.create(LOBBY, "@admin:localhost", {
      name: "solo",
      topic: "t",
    });
    expect(chat.createRoom.mock.calls[0][0].initialState).toEqual([]);
    expect(chat.setRoomState).not.toHaveBeenCalled();
    expect(ref.inSpace).toBe(false);
  });

  it("still returns the channel when the space refuses it", async () => {
    const { chat, factory } = setup([
      state("m.space.parent", SPACE, { via: ["localhost"] }),
    ]);
    chat.setRoomState.mockRejectedValueOnce(new Error("M_FORBIDDEN"));
    const ref = await factory.create(LOBBY, "@admin:localhost", {
      name: "x",
      topic: "t",
    });
    expect(ref.inSpace).toBe(false);
  });

  it("sets the bot's display name in the channel", async () => {
    const { chat, factory } = setup([]);
    await factory.create(LOBBY, "@admin:localhost", {
      name: "postgres",
      topic: "t",
      botName: "pi · postgres",
    });
    expect(chat.setRoomState).toHaveBeenCalledWith(
      "!new:localhost",
      "m.room.member",
      BOT,
      { membership: "join", displayname: "pi · postgres" },
    );
  });
});
