import type { Logger } from "./log.ts";
import type { ChatApi, MatrixEvent } from "./matrix.ts";

export interface NewChannel {
  name: string;
  topic: string;
  botName?: string;
}

export interface ChannelRef {
  roomId: string;
  link: string;
  inSpace: boolean;
}

export interface RoomDescription {
  name?: string;
  topic?: string;
  topicSender?: string;
  spaceId?: string;
}

export function describeRoom(state: MatrixEvent[]): RoomDescription {
  const topicEvent = state.find((event) => event.type === "m.room.topic");
  const topic = topicEvent?.content.topic;
  const parent = state.find(
    (event) =>
      event.type === "m.space.parent" &&
      Array.isArray(event.content.via) &&
      event.content.via.length > 0,
  );
  const hasTopic = typeof topic === "string" && topic.trim() !== "";
  const name = state.find((event) => event.type === "m.room.name")?.content
    .name;
  return {
    name:
      typeof name === "string" && name.trim() !== "" ? name.trim() : undefined,
    topic: hasTopic ? topic.trim() : undefined,
    topicSender: hasTopic ? topicEvent?.sender : undefined,
    spaceId: parent?.state_key,
  };
}

export function roomLink(roomId: string, server: string): string {
  return `https://matrix.to/#/${encodeURIComponent(roomId)}?via=${encodeURIComponent(server)}`;
}

// Creates a room next to the lobby: in the lobby's space, open to its members,
// with the requester invited.
export class ChannelFactory {
  private readonly chat: ChatApi;
  private readonly botUserId: string;
  private readonly server: string;
  private readonly log: Logger;

  constructor(chat: ChatApi, botUserId: string, log: Logger) {
    this.chat = chat;
    this.botUserId = botUserId;
    this.server = botUserId.slice(botUserId.indexOf(":") + 1);
    this.log = log;
  }

  async create(
    lobbyRoomId: string,
    requester: string,
    channel: NewChannel,
  ): Promise<ChannelRef> {
    const { spaceId } = describeRoom(await this.chat.getRoomState(lobbyRoomId));
    const initialState: MatrixEvent[] = spaceId
      ? [
          {
            type: "m.room.join_rules",
            sender: "",
            state_key: "",
            content: {
              join_rule: "restricted",
              allow: [{ type: "m.room_membership", room_id: spaceId }],
            },
          },
          {
            type: "m.space.parent",
            sender: "",
            state_key: spaceId,
            content: { via: [this.server], canonical: true },
          },
        ]
      : [];
    const roomId = await this.chat.createRoom({
      name: channel.name,
      topic: channel.topic,
      invite: [requester],
      initialState,
    });
    if (channel.botName) {
      await this.chat.setRoomState(roomId, "m.room.member", this.botUserId, {
        membership: "join",
        displayname: channel.botName,
      });
    }
    let inSpace = false;
    if (spaceId) {
      try {
        await this.chat.setRoomState(spaceId, "m.space.child", roomId, {
          via: [this.server],
        });
        inSpace = true;
      } catch (error) {
        this.log.warn(
          { spaceId, roomId, err: error },
          "cannot add the channel to the space: give the bot moderator rights there",
        );
      }
    }
    this.log.info(
      { roomId, channel: channel.name, spaceId, requester },
      "created channel",
    );
    return { roomId, link: roomLink(roomId, this.server), inSpace };
  }
}
