import json
from collections.abc import AsyncIterator, Sequence
from typing import Any

import pytest
from livekit.agents import DEFAULT_API_CONNECT_OPTIONS, Agent, AgentSession, ChatContext, llm
from livekit.agents.voice.transcription.text_transforms import (
    TextTransforms,
    _apply_text_transforms,
)
from livekit.plugins import openai
from livekit.plugins.openai import llm as openai_llm

from pi_lot_voice.agent import (
    INSTRUCTIONS,
    MAX_COMPLETION_TOKENS,
    SessionSpeaker,
    VerbatimVoice,
    VoiceAgent,
    build_session,
)
from pi_lot_voice.api import CoreApi
from pi_lot_voice.config import WorkerSettings
from pi_lot_voice.relay import Announcement
from pi_lot_voice.speech import SpeechFilter
from pi_lot_voice.tools import CallState, Toolbox

from .conftest import FakeApi, FakeVoice, conversation


class FakeSession:
    def __init__(self, agent: Agent) -> None:
        self.current_agent = agent
        self.replies: list[dict[str, object]] = []

    def generate_reply(self, **options: object) -> None:
        self.replies.append(options)


class ScriptedLLM(llm.LLM):
    """Answers each request with the next of its replies, and keeps what it was sent."""

    def __init__(self, replies: list[llm.ChoiceDelta]) -> None:
        super().__init__()
        self._replies = replies
        self.requests: list[ChatContext] = []

    def chat(
        self,
        *,
        chat_ctx: ChatContext,
        tools: list[llm.Tool] | None = None,
        conn_options: Any = DEFAULT_API_CONNECT_OPTIONS,
        **_: Any,
    ) -> llm.LLMStream:
        self.requests.append(chat_ctx.copy())
        return ScriptedStream(
            self,
            self._replies.pop(0),
            chat_ctx=chat_ctx,
            tools=tools or [],
            conn_options=conn_options,
        )


class ScriptedStream(llm.LLMStream):
    def __init__(self, owner: llm.LLM, reply: llm.ChoiceDelta, **options: Any) -> None:
        super().__init__(owner, **options)
        self._reply = reply

    async def _run(self) -> None:
        self._event_ch.send_nowait(llm.ChatChunk(id="chunk", delta=self._reply))


def said(text: str) -> llm.ChoiceDelta:
    return llm.ChoiceDelta(role="assistant", content=text)


def calls(tool: str, **arguments: str) -> llm.ChoiceDelta:
    call = llm.FunctionToolCall(name=tool, arguments=json.dumps(arguments), call_id=tool)
    return llm.ChoiceDelta(role="assistant", tool_calls=[call])


@pytest.fixture
def settings(monkeypatch: pytest.MonkeyPatch) -> WorkerSettings:
    for name in ("LIVEKIT_API_KEY", "CORE_API_TOKEN", "MISTRAL_API_KEY", "OPENROUTER_API_KEY"):
        monkeypatch.setenv(name, "test")
    monkeypatch.setenv("LIVEKIT_API_SECRET", "s" * 32)
    return WorkerSettings()  # pyright: ignore[reportCallIssue] -- read from the environment


def test_speaks_the_configured_language(api: CoreApi) -> None:
    agent = VoiceAgent(Toolbox(api, CallState()), "fr", SpeechFilter())

    assert "ISO 639-1 code is fr" in str(agent.instructions)
    assert INSTRUCTIONS.count("{language}") == 1


async def test_tools_reach_the_api(
    fake: FakeApi, api: CoreApi, voice: FakeVoice, monkeypatch: pytest.MonkeyPatch
) -> None:
    fake.conversations = [conversation("!c", "billing")]
    agent = VoiceAgent(Toolbox(api, CallState()), "fr", SpeechFilter())
    monkeypatch.setattr(VoiceAgent, "session", property(lambda _: voice))
    tools = {tool.id: tool for tool in agent.tools}

    assert set(tools) == {
        "list_conversations",
        "draft_channel",
        "confirm_channel",
        "send_message",
        "answer_question",
    }
    assert "billing (channel): idle" in await agent.list_conversations()
    assert "Not opened yet" in (await agent.draft_channel("a", "b", "c")).output
    voice.playouts[0].finish()
    assert "is open" in await agent.confirm_channel()
    assert "billing" in await agent.send_message("billing", "hello")


async def test_the_brief_opened_is_the_one_read_to_the_user(fake: FakeApi, api: CoreApi) -> None:
    brief = "Compare the mobile plans of three carriers, for two lines with 50 GB each."
    model = ScriptedLLM(
        [
            said("Hello."),
            calls("draft_channel", name="plans", topic="Compare mobile plans", brief=brief),
            calls("confirm_channel"),
            said("It is open."),
        ]
    )
    agent = VoiceAgent(Toolbox(api, CallState()), "en", SpeechFilter())

    async with AgentSession[None](llm=model) as session:
        await session.start(agent)
        await session.run(user_input="Have an agent compare mobile plans.")
        spoken = [m.text_content for m in agent.chat_ctx.messages() if m.role == "assistant"]

        assert spoken[-1] == brief
        assert len(model.requests) == 2
        assert fake.requests == []

        await session.run(user_input="Yes, go.")

    assert fake.requests == [
        (
            "POST",
            "/v1/conversations",
            {"name": "plans", "topic": "Compare mobile plans", "brief": spoken[-1]},
        )
    ]


async def test_announcements_stay_in_the_history_and_call_no_tool(api: CoreApi) -> None:
    agent = VoiceAgent(Toolbox(api, CallState()), "fr", SpeechFilter())
    session = FakeSession(agent)
    speaker = SessionSpeaker(session)  # pyright: ignore[reportArgumentType] -- a fake of the two members used

    await speaker.announce(Announcement(event="it happened", directive="say it"))
    await speaker.announce(Announcement(event="that happened", directive="say that"))

    kept = [item for item in agent.chat_ctx.items if item.type == "message"]
    assert [(m.role, m.text_content) for m in kept] == [
        ("system", "it happened"),
        ("system", "that happened"),
    ]
    assert session.replies == [
        {"instructions": "say it", "tool_choice": "none"},
        {"instructions": "say that", "tool_choice": "none"},
    ]


async def test_builds_the_configured_models(settings: WorkerSettings) -> None:
    session = build_session(settings, SpeechFilter())

    assert session.stt is not None and session.stt.model == settings.stt_model
    assert session.llm is not None and session.llm.model == settings.llm_model
    assert session.tts is not None and session.tts.model == settings.tts_model


async def spoken_by(transforms: Sequence[TextTransforms], chunks: list[str]) -> str:
    async def written() -> AsyncIterator[str]:
        for chunk in chunks:
            yield chunk

    return "".join([piece async for piece in _apply_text_transforms(written(), transforms)])


async def test_speaks_no_code_link_or_path(settings: WorkerSettings) -> None:
    transforms = build_session(settings, SpeechFilter()).options.tts_text_transforms
    reply = (
        "## Fait\n\nLe script **`scripts/migrate.ts`** :\n"
        "```ts\nrun();\n```\nVoir https://x.org/a 😀"
    )

    assert transforms is not None
    spoken = await spoken_by(transforms, [f"{word} " for word in reply.split(" ")])

    assert spoken.split() == ["Fait", "Le", "script", ":", "Voir"]


async def test_reads_a_brief_word_for_word(settings: WorkerSettings, voice: FakeVoice) -> None:
    speech = SpeechFilter()
    transforms = build_session(settings, speech).options.tts_text_transforms
    brief = "Fix scripts/migrate.ts, then add a test in api.test.ts, as in https://x.org/a."

    VerbatimVoice(voice, speech).say(brief)

    assert transforms is not None
    assert [playout.text for playout in voice.playouts] == [brief]
    assert await spoken_by(transforms, [brief]) == brief


async def test_calls_openrouter_with_the_prompt_cached(settings: WorkerSettings) -> None:
    llm = build_session(settings, SpeechFilter()).llm

    assert isinstance(llm, openai.LLM)
    assert llm.provider == "openrouter.ai"
    assert llm._opts.extra_body == {
        "provider": {"sort": "latency", "data_collection": "deny"},
        "cache_control": {"type": "ephemeral"},
    }


async def test_caps_the_reply_length(
    settings: WorkerSettings, monkeypatch: pytest.MonkeyPatch
) -> None:
    sent: list[dict[str, Any]] = []
    httpx = openai_llm.httpx

    def answer(request: Any) -> Any:
        sent.append(json.loads(request.content))
        return httpx.Response(
            200, headers={"content-type": "text/event-stream"}, content=b"data: [DONE]\n\n"
        )

    class Offline(httpx.AsyncClient):
        def __init__(self, **options: Any) -> None:
            super().__init__(**options, transport=httpx.MockTransport(answer))

    monkeypatch.setattr(httpx, "AsyncClient", Offline)
    session = build_session(settings, SpeechFilter())
    assert session.llm is not None
    chat = ChatContext()
    chat.add_message(role="user", content=["hello"])

    async with session.llm.chat(chat_ctx=chat) as stream:  # pyright: ignore[reportAttributeAccessIssue] -- a pipeline LLM, not a realtime model
        async for _ in stream:
            pass

    assert sent[0]["max_completion_tokens"] == MAX_COMPLETION_TOKENS
