import pytest
from livekit.plugins import openai

from pi_lot_voice.agent import INSTRUCTIONS, SessionSpeaker, VoiceAgent, build_session
from pi_lot_voice.api import CoreApi
from pi_lot_voice.config import WorkerSettings
from pi_lot_voice.tools import CallState, Toolbox

from .conftest import FakeApi, conversation


class FakeSession:
    def __init__(self) -> None:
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


def test_announcements_call_no_tool() -> None:
    session = FakeSession()

    SessionSpeaker(session).announce("say it")  # pyright: ignore[reportArgumentType] -- a fake of the two methods used

    assert session.replies == [{"instructions": "say it", "tool_choice": "none"}]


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
