import pytest
from livekit.agents import ToolError

from pi_lot_voice.api import CoreApi
from pi_lot_voice.tools import CallState, Toolbox

from .conftest import FakeApi, FakeVoice, conversation

QUESTION = {"id": "q1", "text": "Which database?", "options": ["SQLite", "Postgres"]}


@pytest.fixture
def toolbox(api: CoreApi) -> Toolbox:
    return Toolbox(api, CallState())


def posts(fake: FakeApi) -> list[tuple[str, object]]:
    return [(path, body) for method, path, body in fake.requests if method == "POST"]


async def test_lists_the_conversations(fake: FakeApi, toolbox: Toolbox) -> None:
    fake.conversations = [
        conversation("!lobby", "general", kind="lobby"),
        conversation("!c", "billing", question=QUESTION),
    ]

    text = await toolbox.list_conversations()

    assert "general (lobby): idle" in text
    assert "billing (channel): waiting question; asks: Which database?" in text


async def test_lists_the_last_reply_without_markdown(fake: FakeApi, toolbox: Toolbox) -> None:
    excerpt = "## Migration\n- script écrit (`scripts/migrate.ts`)\n- **tests** en cours"
    fake.conversations = [conversation("!c", "migration", last_reply=excerpt)]

    text = await toolbox.list_conversations()

    assert text.endswith("last reply: Migration. script écrit (`migrate.ts`). tests en cours.")


async def test_opens_a_channel_with_the_brief_read_to_the_user(
    fake: FakeApi, toolbox: Toolbox, voice: FakeVoice
) -> None:
    result = toolbox.draft_channel("billing", "Fix the invoices", "The totals are wrong.", voice)

    assert not result.reply_required
    assert "The totals are wrong." not in result.output
    assert [p.text for p in voice.playouts] == ["The totals are wrong."]
    with pytest.raises(ToolError, match="not heard"):
        await toolbox.confirm_channel()

    voice.playouts[0].finish()
    reply = await toolbox.confirm_channel()

    assert "billing is open" in reply
    assert posts(fake) == [
        (
            "/v1/conversations",
            {"name": "billing", "topic": "Fix the invoices", "brief": voice.playouts[0].text},
        )
    ]
    with pytest.raises(ToolError, match="No channel"):
        await toolbox.confirm_channel()


async def test_an_interrupted_brief_cannot_be_confirmed(
    fake: FakeApi, toolbox: Toolbox, voice: FakeVoice
) -> None:
    toolbox.draft_channel("billing", "Fix the invoices", "The totals are wrong.", voice)
    voice.playouts[0].finish(interrupted=True)

    with pytest.raises(ToolError, match="not heard"):
        await toolbox.confirm_channel()

    assert posts(fake) == []


async def test_confirms_only_the_last_brief_heard(
    fake: FakeApi, toolbox: Toolbox, voice: FakeVoice
) -> None:
    toolbox.draft_channel("arm64", "Fix the build", "The arm64 build fails.", voice)
    toolbox.draft_channel("arm64", "Fix the build", "The arm64 build fails on CI.", voice)
    voice.playouts[0].finish()

    with pytest.raises(ToolError, match="not heard"):
        await toolbox.confirm_channel()

    voice.playouts[1].finish()
    await toolbox.confirm_channel()

    assert posts(fake) == [
        (
            "/v1/conversations",
            {"name": "arm64", "topic": "Fix the build", "brief": "The arm64 build fails on CI."},
        )
    ]


async def test_confirm_without_a_draft_fails(fake: FakeApi, toolbox: Toolbox) -> None:
    with pytest.raises(ToolError):
        await toolbox.confirm_channel()

    assert posts(fake) == []


async def test_sends_to_a_spoken_name(fake: FakeApi, toolbox: Toolbox) -> None:
    fake.conversations = [conversation("!c", "pi-lot-voice"), conversation("!d", "billing")]

    reply = await toolbox.send_message("Pi Lot Voice", "Add a test")

    assert "behind 2 other message(s)" in reply
    assert posts(fake) == [("/v1/conversations/!c/messages", {"text": "Add a test"})]


async def test_refuses_an_ambiguous_name(fake: FakeApi, toolbox: Toolbox) -> None:
    fake.conversations = [conversation("!c", "voice-api"), conversation("!d", "voice-ui")]

    with pytest.raises(ToolError, match="several"):
        await toolbox.send_message("voice", "hello")

    assert posts(fake) == []


async def test_refuses_an_unknown_name(fake: FakeApi, toolbox: Toolbox) -> None:
    with pytest.raises(ToolError, match="No conversation"):
        await toolbox.send_message("nowhere", "hello")


async def test_answers_the_only_waiting_question(fake: FakeApi, toolbox: Toolbox) -> None:
    fake.conversations = [conversation("!c", "billing", question=QUESTION)]
    await toolbox.refresh()

    reply = await toolbox.answer_question("Postgres")

    assert reply == "Answered the question of billing."
    assert posts(fake) == [("/v1/questions/q1/answers", {"text": "Postgres"})]


async def test_asks_which_question_when_several_wait(fake: FakeApi, toolbox: Toolbox) -> None:
    fake.conversations = [
        conversation("!c", "billing", question=QUESTION),
        conversation("!d", "search", question={**QUESTION, "id": "q2"}),
    ]
    await toolbox.refresh()

    with pytest.raises(ToolError, match="billing, search"):
        await toolbox.answer_question("Postgres")

    await toolbox.answer_question("Postgres", conversation="search")

    assert posts(fake) == [("/v1/questions/q2/answers", {"text": "Postgres"})]


async def test_forgets_a_question_answered_elsewhere(fake: FakeApi, toolbox: Toolbox) -> None:
    fake.conversations = [conversation("!c", "billing", question=QUESTION)]
    fake.answer_status = 409
    await toolbox.refresh()

    with pytest.raises(ToolError, match="already answered"):
        await toolbox.answer_question("Postgres")
    with pytest.raises(ToolError, match="No question"):
        await toolbox.answer_question("Postgres")
