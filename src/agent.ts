import { mkdir, readdir, rename } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type AgentSession,
  type CreateAgentSessionServicesOptions,
  createAgentSessionFromServices,
  createAgentSessionServices,
  defineTool,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { Logger } from "./log.ts";
import {
  ASK_USER_TOOL,
  CREATE_CHANNEL_TOOL,
  loadRoomRules,
  roomInstructions,
} from "./prompts.ts";
import type { Agent, Prompt, ReplyOptions, RoomContext } from "./runner.ts";

type ResourceLoaderOptions = NonNullable<
  CreateAgentSessionServicesOptions["resourceLoaderOptions"]
>;

export interface PiAgentOptions {
  rules: string;
  workspaceDir: string;
  sessionsDir: string;
  provider: string;
  model: string;
  log: Logger;
}

function bridgePackageDir(): string {
  return dirname(
    fileURLToPath(import.meta.resolve("pi-claude-bridge/package.json")),
  );
}

export function roomDirectory(roomId: string): string {
  return roomId.replace(/^!/, "").replace(/[^A-Za-z0-9_-]/g, "_");
}

// pi continues the most recent session file of the directory; one moved
// into its `archive` subdirectory is kept but never continued.
export async function archiveSessions(sessionDir: string): Promise<number> {
  const files = await readdir(sessionDir).catch(() => []);
  const sessions = files.filter((file) => file.endsWith(".jsonl"));
  if (sessions.length === 0) {
    return 0;
  }
  const archive = join(sessionDir, "archive");
  await mkdir(archive, { recursive: true });
  for (const file of sessions) {
    await rename(join(sessionDir, file), join(archive, file));
  }
  return sessions.length;
}

// pi otherwise loads extensions, skills, prompt templates, SYSTEM.md and every
// AGENTS.md from its agent directory and from the room's directory and its
// parents. The agent can write all of them: an extension written there would
// run inside the bot's process, and an AGENTS.md in the workspace would steer
// every room.
export function sessionResources(
  extensionPaths: string[],
  instructions: string[],
): ResourceLoaderOptions {
  return {
    additionalExtensionPaths: extensionPaths,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noContextFiles: true,
    systemPromptOverride: () => undefined,
    appendSystemPrompt: instructions,
  };
}

// One pi session per room, each with its own working directory under the
// workspace, its own session files, the room's instructions, and the lobby's
// tools in the lobby.
export class PiAgent implements Agent {
  private readonly sessions = new Map<string, Promise<AgentSession>>();
  private readonly contexts = new Map<string, RoomContext>();
  private readonly options: PiAgentOptions;
  // pi-claude-bridge registers its provider directly only the first time it
  // loads in a process; later loads defer it past model selection, so every
  // room's session would fall back to a model without credentials. Sharing one
  // runtime keeps the first registration for all rooms.
  private modelRuntime?: Promise<ModelRuntime>;

  constructor(options: PiAgentOptions) {
    this.options = options;
    options.log.info(
      {
        workspaceDir: options.workspaceDir,
        sessionsDir: options.sessionsDir,
        provider: options.provider,
        model: options.model,
      },
      "pi agent ready",
    );
  }

  async reply(
    roomId: string,
    prompt: Prompt,
    options: ReplyOptions,
  ): Promise<string> {
    const { log } = this.options;
    const { onProgress, signal } = options;
    this.contexts.set(roomId, options.room);
    const session = await this.sessionFor(roomId, options.room);
    log.debug(
      { roomId, chars: prompt.text.length, images: prompt.images.length },
      "prompting pi",
    );
    const unsubscribe = session.subscribe((event) => {
      if (event.type === "tool_execution_start") {
        log.debug({ roomId, tool: event.toolName }, "tool started");
        onProgress?.({
          type: "tool_start",
          id: event.toolCallId,
          tool: event.toolName,
          args: event.args,
        });
      } else if (event.type === "tool_execution_end") {
        log.debug(
          { roomId, tool: event.toolName, isError: event.isError },
          "tool finished",
        );
        onProgress?.({
          type: "tool_end",
          id: event.toolCallId,
          isError: event.isError,
        });
      }
    });
    const abort = () => {
      void session.abort();
    };
    signal?.addEventListener("abort", abort, { once: true });
    try {
      await session.prompt(prompt.text, {
        images: prompt.images.map((image) => ({ type: "image", ...image })),
      });
    } finally {
      signal?.removeEventListener("abort", abort);
      unsubscribe();
    }
    if (signal?.aborted) {
      throw new Error("the run was aborted");
    }

    const last = session.messages.findLast(
      (message) => message.role === "assistant",
    );
    if (last && "stopReason" in last && last.stopReason === "error") {
      throw new Error(last.errorMessage ?? "the model returned an error");
    }
    return session.getLastAssistantText() ?? "";
  }

  async reset(roomId: string): Promise<void> {
    const session = this.sessions.get(roomId);
    this.sessions.delete(roomId);
    if (session) {
      await session.then(
        (value) => value.dispose(),
        () => undefined,
      );
    }
    const archived = await archiveSessions(this.sessionDir(roomId));
    this.options.log.info({ roomId, archived }, "archived the room's sessions");
  }

  async dispose(): Promise<void> {
    const sessions = await Promise.allSettled(this.sessions.values());
    for (const result of sessions) {
      if (result.status === "fulfilled") {
        result.value.dispose();
      }
    }
    this.sessions.clear();
  }

  private sessionDir(roomId: string): string {
    return join(this.options.sessionsDir, roomDirectory(roomId));
  }

  private sessionFor(roomId: string, room: RoomContext): Promise<AgentSession> {
    let session = this.sessions.get(roomId);
    if (!session) {
      session = this.createSession(roomId, room);
      this.sessions.set(roomId, session);
      session.catch(() => this.sessions.delete(roomId));
    }
    return session;
  }

  private async createSession(
    roomId: string,
    room: RoomContext,
  ): Promise<AgentSession> {
    const { rules, workspaceDir, provider, model, log } = this.options;
    const cwd = join(workspaceDir, roomDirectory(roomId));
    await mkdir(cwd, { recursive: true });
    this.modelRuntime ??= ModelRuntime.create();
    const services = await createAgentSessionServices({
      cwd,
      modelRuntime: await this.modelRuntime,
      settingsManager: SettingsManager.inMemory({
        defaultProvider: provider,
        defaultModel: model,
      }),
      resourceLoaderOptions: sessionResources(
        [bridgePackageDir()],
        roomInstructions(rules, room, await loadRoomRules(cwd)),
      ),
    });
    for (const diagnostic of services.diagnostics) {
      log.warn({ roomId, type: diagnostic.type }, diagnostic.message);
    }
    // The configured model, not the one a session file records: the agent can
    // write that file, and PI_MODEL then applies to rooms already started.
    const configuredModel = services.modelRuntime.getModel(provider, model);
    if (!configuredModel) {
      log.warn({ roomId, provider, model }, "the configured model is unknown");
    }
    const { session, modelFallbackMessage } =
      await createAgentSessionFromServices({
        services,
        sessionManager: SessionManager.continueRecent(
          cwd,
          this.sessionDir(roomId),
        ),
        model: configuredModel,
        customTools: [
          this.askUserTool(roomId),
          ...(room.createChannel ? [this.createChannelTool(roomId)] : []),
        ],
      });
    if (modelFallbackMessage) {
      log.warn({ roomId }, modelFallbackMessage);
    }
    await session.bindExtensions({});
    log.info(
      {
        roomId,
        cwd,
        lobby: room.lobby,
        topic: room.topic,
        model: session.model?.id,
        provider: session.model?.provider,
        sessionFile: session.sessionManager.getSessionFile(),
        restoredMessages: session.messages.length,
      },
      "started a pi session for the room",
    );
    return session;
  }

  private askUserTool(roomId: string): ToolDefinition {
    return defineTool({
      name: ASK_USER_TOOL,
      label: "Ask user",
      // The room holds one question at a time: two calls of one turn run in
      // parallel otherwise, and the second would be refused.
      executionMode: "sequential",
      description:
        "Ask the people in this room a question and wait for their answer before going on. Use it when work you started needs a decision or a missing piece of information.",
      parameters: Type.Object({
        question: Type.String({
          description: "The question, in one or two sentences",
        }),
        options: Type.Optional(
          Type.Array(Type.String(), {
            maxItems: 20,
            description:
              "Choices, when the answer is one of a few; people pick one in a poll or answer in their own words",
          }),
        ),
      }),
      execute: async (_toolCallId, params, signal) => {
        const context = this.contexts.get(roomId);
        if (!context) {
          throw new Error("no room to ask in");
        }
        const answer = await context.askUser(
          params.question,
          params.options,
          signal,
        );
        return {
          content: [{ type: "text", text: `The answer is: ${answer}` }],
          details: { answer },
        };
      },
    });
  }

  private createChannelTool(roomId: string): ToolDefinition {
    return defineTool({
      name: CREATE_CHANNEL_TOOL,
      label: "Create channel",
      description:
        "Create a dedicated chat channel for a substantial topic, invite the person who asked, and hand the topic over to it with a brief. Returns the channel's link.",
      parameters: Type.Object({
        name: Type.String({
          description:
            "Short lowercase channel name, such as postgres-migration",
        }),
        topic: Type.String({ description: "One-line topic of the channel" }),
        brief: Type.String({
          description:
            "Everything the new channel needs to start without this conversation: goal, context, constraints, what was asked",
        }),
        bot_name: Type.Optional(
          Type.String({
            description:
              "Your display name in the new channel, such as pi · postgres",
          }),
        ),
      }),
      execute: async (_toolCallId, params) => {
        const createChannel = this.contexts.get(roomId)?.createChannel;
        if (!createChannel) {
          throw new Error("channels can only be created from the lobby");
        }
        const channel = await createChannel({
          name: params.name,
          topic: params.topic,
          brief: params.brief,
          botName: params.bot_name,
        });
        return {
          content: [
            {
              type: "text",
              text: `Created the channel "${params.name}": ${channel.link}${channel.inSpace ? "" : " (it could not be added to the space)"}. The brief is posted there and the work continues in it.`,
            },
          ],
          details: { roomId: channel.roomId },
        };
      },
    });
  }
}
