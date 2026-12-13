import json
from typing import Any

import pytest
from livekit.agents import Agent, ChatContext
from livekit.plugins import openai
from livekit.plugins.openai import llm as openai_llm

from pi_lot_voice.agent import (
    INSTRUCTIONS,
    MAX_COMPLETION_TOKENS,
    SessionSpeaker,
    VoiceAgent,
    build_session,
)
from pi_lot_voice.api import CoreApi
from pi_lot_voice.config import WorkerSettings
from pi_lot_voice.relay import Announcement
from pi_lot_voice.tools import CallState, Toolbox

from .conftest import FakeApi, conversation


class FakeSession:
    def __init__(self, agent: Agent) -> None:
        self.current_agent = agent
        self.replies: list[dict[str, object]] = []

    def generate_reply(self, **options: object) -> None:
        self.replies.append(options)


@pytest.fixture
def settings(monkeypatch: pytest.MonkeyPatch) -> WorkerSettings:
    for name in ("LIVEKIT_API_KEY", "CORE_API_TOKEN", "MISTRAL_API_KEY", "OPENROUTER_API_KEY"):
        monkeypatch.setenv(name, "test")
    monkeypatch.setenv("LIVEKIT_API_SECRET", "s" * 32)
    return WorkerSettings()  # pyright: ignore[reportCallIssue] -- read from the environment


def test_speaks_the_configured_language(api: CoreApi) -> None:
    agent = VoiceAgent(Toolbox(api, CallState()), "fr")

    assert "ISO 639-1 code is fr" in str(agent.instructions)
    assert INSTRUCTIONS.count("{language}") == 1


async def test_tools_reach_the_api(fake: FakeApi, api: CoreApi) -> None:
    fake.conversations = [conversation("!c", "billing")]
    agent = VoiceAgent(Toolbox(api, CallState()), "fr")
    tools = {tool.id: tool for tool in agent.tools}

    assert set(tools) == {
        "list_conversations",
        "draft_channel",
        "confirm_channel",
        "send_message",
        "answer_question",
    }
    assert "billing (channel): idle" in await agent.list_conversations()
    assert "Not opened yet" in await agent.draft_channel("a", "b", "c")
    assert "is open" in await agent.confirm_channel()
    assert "billing" in await agent.send_message("billing", "hello")


async def test_announcements_stay_in_the_history_and_call_no_tool(api: CoreApi) -> None:
    agent = VoiceAgent(Toolbox(api, CallState()), "fr")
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
    session = build_session(settings)

    assert session.stt is not None and session.stt.model == settings.stt_model
    assert session.llm is not None and session.llm.model == settings.llm_model
    assert session.tts is not None and session.tts.model == settings.tts_model


async def test_calls_openrouter_with_the_prompt_cached(settings: WorkerSettings) -> None:
    llm = build_session(settings).llm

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
    session = build_session(settings)
    assert session.llm is not None
    chat = ChatContext()
    chat.add_message(role="user", content=["hello"])

    async with session.llm.chat(chat_ctx=chat) as stream:  # pyright: ignore[reportAttributeAccessIssue] -- a pipeline LLM, not a realtime model
        async for _ in stream:
            pass

    assert sent[0]["max_completion_tokens"] == MAX_COMPLETION_TOKENS
