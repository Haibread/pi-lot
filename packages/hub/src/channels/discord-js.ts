import {
  ActionRowBuilder,
  AttachmentBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  Client,
  Events,
  GatewayIntentBits,
  Partials,
  type SendableChannels,
} from "discord.js";
import { log } from "../log.ts";
import type { DiscordButton, DiscordGateway, DiscordOutgoing } from "./discord.ts";

const STYLES: Record<DiscordButton["style"], ButtonStyle> = {
  primary: ButtonStyle.Primary,
  secondary: ButtonStyle.Secondary,
  danger: ButtonStyle.Danger,
};

// Mentions are never parsed: a reply quoting session output cannot ping anyone.
export function messageOptions(message: DiscordOutgoing) {
  const rows: ActionRowBuilder<ButtonBuilder>[] = [];
  for (let start = 0; start < message.buttons.length; start += 5) {
    rows.push(
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        message.buttons
          .slice(start, start + 5)
          .map((button) =>
            button.url === undefined
              ? new ButtonBuilder()
                  .setCustomId(button.id)
                  .setLabel(button.label)
                  .setStyle(STYLES[button.style])
              : new ButtonBuilder()
                  .setURL(button.url)
                  .setLabel(button.label)
                  .setStyle(ButtonStyle.Link),
          ),
      ),
    );
  }
  return {
    content: message.content,
    components: rows,
    files: message.files.map(
      (file) => new AttachmentBuilder(Buffer.from(file.data), { name: file.name }),
    ),
    allowedMentions: { parse: [] },
  };
}

const newClient = () =>
  new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.MessageContent,
      GatewayIntentBits.DirectMessages,
    ],
    // Direct-message channels are not cached: without this, their messages never arrive.
    partials: [Partials.Channel],
  });

export class DiscordJsGateway implements DiscordGateway {
  #token: string;
  #client = newClient();

  constructor(token: string) {
    this.#token = token;
  }

  async start(handlers: Parameters<DiscordGateway["start"]>[0]): Promise<void> {
    // A client that failed to log in is dropped, so a retry does not stack handlers on it.
    await this.#client.destroy();
    this.#client = newClient();
    const client = this.#client;
    client.on(Events.MessageCreate, (message) => {
      handlers.message({
        channelId: message.channelId,
        parentId: message.channel.isThread() ? message.channel.parentId : null,
        direct: !message.inGuild(),
        authorId: message.author.id,
        content: message.content,
        attachments: [...message.attachments.values()].map((attachment) => ({
          name: attachment.name,
          contentType: attachment.contentType,
          url: attachment.url,
          size: attachment.size,
          seconds: attachment.duration,
        })),
      });
    });
    client.on(Events.InteractionCreate, (interaction) => {
      if (!interaction.isButton()) {
        return;
      }
      handlers.click({
        channelId: interaction.channelId,
        direct: !interaction.inGuild(),
        userId: interaction.user.id,
        customId: interaction.customId,
        label: ("label" in interaction.component && interaction.component.label) || "",
        acknowledge: async () => {
          await interaction.deferUpdate();
        },
      });
    });
    client.on(Events.Error, (error) => log.error("discord.error", { error }));
    const ready = new Promise<void>((resolve) => {
      client.once(Events.ClientReady, (ready) => {
        log.info("discord.ready", { user: ready.user.tag });
        resolve();
      });
    });
    await client.login(this.#token);
    await ready;
  }

  async stop(): Promise<void> {
    await this.#client.destroy();
  }

  async #channel(channelId: string): Promise<SendableChannels> {
    const channel = await this.#client.channels.fetch(channelId);
    if (!channel?.isSendable()) {
      throw new Error(`channel ${channelId} cannot receive messages`);
    }
    return channel;
  }

  async send(channelId: string, message: DiscordOutgoing): Promise<string> {
    const sent = await (await this.#channel(channelId)).send(messageOptions(message));
    log.debug("discord.sent", { channel: channelId, message: sent.id });
    return sent.id;
  }

  async createThread(channelId: string, name: string): Promise<string> {
    const channel = await this.#client.channels.fetch(channelId);
    if (channel?.type !== ChannelType.GuildText) {
      throw new Error(`channel ${channelId} cannot hold threads`);
    }
    const thread = await channel.threads.create({ name });
    log.debug("discord.thread", { channel: channelId, thread: thread.id });
    return thread.id;
  }

  async edit(channelId: string, messageId: string, message: DiscordOutgoing): Promise<void> {
    const channel = await this.#channel(channelId);
    const { files: _files, ...options } = messageOptions(message);
    await (await channel.messages.fetch(messageId)).edit(options);
    log.debug("discord.edited", { channel: channelId, message: messageId });
  }
}
