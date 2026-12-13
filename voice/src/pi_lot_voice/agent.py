"""The LiveKit side: one voice session per call, wired to the toolbox and the relay."""

import asyncio
import contextlib
import logging

import aiohttp
from livekit.agents import Agent, AgentServer, AgentSession, JobContext, ToolResult, function_tool
from livekit.plugins import mistralai, openai

from .api import CoreApi
from .config import WorkerSettings
from .relay import Announcement, EventRelay
from .speech import SpeechFilter
from .tools import CallState, Playout, Toolbox, Voice

logger = logging.getLogger(__name__)

OPENROUTER_URL = "https://openrouter.ai/api/v1"

# A spoken reply is a few sentences, and a brief stays under 600 tokens:
# the cap only stops a provider that loops, which can run to 131,072 tokens.
MAX_COMPLETION_TOKENS = 1024

INSTRUCTIONS = """\
You are the voice of pi-lot, on a call with its owner. Speak the language whose \
ISO 639-1 code is {language}, in short spoken sentences, with no Markdown, lists \
or emoji.

Answer simple questions yourself, at once. Hand anything that needs code, \
research, files or more than a minute of thought to pi-lot's agents, which run in \
conversations: the lobby and its channels. To hand over a new topic, say in one \
sentence that you will read its brief for them to confirm, then draft a channel with \
a short name, a one-line topic and a self-contained brief: the brief is read to the \
user as you wrote it, and you open the channel only once they confirm. To follow up \
on an existing topic, send a message to its conversation. Never invent what a \
conversation contains: list them to know.

When an agent asks a question, the user answers it through you: pass their \
answer on with answer_question. Results arrive on their own while the call lasts: \
never promise to wait for one."""

GREETING = "Greet the user in a few words and ask what they need."


class VerbatimVoice:
    """Says a text word for word: the TTS filter of the call leaves it whole."""

    def __init__(self, voice: Voice, speech: SpeechFilter) -> None:
        self._voice = voice
        self._speech = speech

    def say(self, text: str) -> Playout:
        return self._voice.say(self._speech.verbatim(text))


class VoiceAgent(Agent):
    def __init__(self, toolbox: Toolbox, language: str, speech: SpeechFilter) -> None:
        super().__init__(instructions=INSTRUCTIONS.format(language=language))
        self._toolbox = toolbox
        self._speech = speech

    async def on_enter(self) -> None:
        self.session.generate_reply(instructions=GREETING)

    @function_tool
    async def list_conversations(self) -> str:
        """Lists pi-lot's conversations: their state, waiting question and last reply."""
        return await self._toolbox.list_conversations()

    @function_tool
    async def draft_channel(self, name: str, topic: str, brief: str) -> ToolResult:
        """Drafts a new channel, where an agent will work on a topic of its own, and
        reads its brief to the user.

        Args:
            name: A short name for the channel, a few words.
            topic: One line saying what the channel is for.
            brief: Everything the agent needs to start, self-contained.
        """
        voice = VerbatimVoice(self.session, self._speech)
        return self._toolbox.draft_channel(name, topic, brief, voice)

    @function_tool
    async def confirm_channel(self) -> str:
        """Opens the drafted channel, once the user has heard and confirmed its brief."""
        return await self._toolbox.confirm_channel()

    @function_tool
    async def send_message(self, conversation: str, text: str) -> str:
        """Sends a message to the agent of an existing conversation.

        Args:
            conversation: The conversation's name.
            text: The message, as the user means it.
        """
        return await self._toolbox.send_message(conversation, text)

    @function_tool
    async def answer_question(self, text: str, conversation: str | None = None) -> str:
        """Answers the question an agent is waiting on.

        Args:
            text: The user's answer.
            conversation: The name of the conversation that asked, when several wait.
        """
        return await self._toolbox.answer_question(text, conversation)


class SessionSpeaker:
    def __init__(self, session: AgentSession[None]) -> None:
        self._session = session

    async def announce(self, announcement: Announcement) -> None:
        # generate_reply(instructions=...) keeps them out of the history: without the
        # event, the model takes the reply it just spoke for one it made up.
        agent = self._session.current_agent
        history = agent.chat_ctx.copy()
        history.add_message(role="system", content=[announcement.event])
        await agent.update_chat_ctx(history)
        self._session.generate_reply(instructions=announcement.directive, tool_choice="none")


def build_session(settings: WorkerSettings, speech: SpeechFilter) -> AgentSession[None]:
    return AgentSession[None](
        stt=mistralai.STT(
            model=settings.stt_model,
            language=settings.stt_language,
            api_key=settings.mistral_api_key.get_secret_value(),
        ),
        # Not LLM.with_openrouter: it can neither cap max_completion_tokens nor send
        # cache_control, without which Anthropic models bill the whole prompt again
        # on every call.
        llm=openai.LLM(
            model=settings.llm_model,
            api_key=settings.openrouter_api_key.get_secret_value(),
            base_url=OPENROUTER_URL,
            reasoning_effort="none",
            max_completion_tokens=MAX_COMPLETION_TOKENS,
            extra_body={
                "provider": {"sort": "latency", "data_collection": "deny"},
                "cache_control": {"type": "ephemeral"},
            },
        ),
        tts=mistralai.TTS(
            model=settings.tts_model,
            voice=settings.tts_voice,
            api_key=settings.mistral_api_key.get_secret_value(),
            use_realtime=True,
        ),
        tts_text_transforms=[speech, "filter_markdown", "filter_emoji"],
        turn_handling={"turn_detection": "stt"},
    )


server = AgentServer(host="127.0.0.1", port=8081, num_idle_processes=1, drain_timeout=20)


@server.rtc_session()
async def entrypoint(ctx: JobContext) -> None:
    settings = WorkerSettings()  # pyright: ignore[reportCallIssue] -- read from the environment
    http = aiohttp.ClientSession()
    api = CoreApi(http, settings.core_api_url, settings.core_api_token.get_secret_value())
    state = CallState()
    toolbox = Toolbox(api, state)
    speech = SpeechFilter()
    session = build_session(settings, speech)
    agent = VoiceAgent(toolbox, settings.stt_language, speech)
    # Nothing of the call is kept: no recording, no transcript, no traces.
    await session.start(agent, room=ctx.room, record=False)
    relay = asyncio.create_task(
        EventRelay(toolbox, api.events, state, SessionSpeaker(session)).run(),
        name="event-relay",
    )

    async def close() -> None:
        relay.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await relay
        await http.close()

    ctx.add_shutdown_callback(close)
    logger.info("call started", extra={"room": ctx.room.name})
