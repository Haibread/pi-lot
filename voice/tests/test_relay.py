import asyncio
import contextlib

import pytest

from pi_lot_voice import relay as relay_module
from pi_lot_voice.api import CoreApi, RunFinished
from pi_lot_voice.relay import Announcement, EventRelay
from pi_lot_voice.tools import CallState, Toolbox

from .conftest import FakeApi, conversation

QUESTION = {"id": "q1", "text": "Which database?", "options": ["SQLite", "Postgres"]}


class Recorder:
    """Keeps the events announced in `said`, and how to speak them in `directives`."""

    def __init__(self) -> None:
        self.said: list[str] = []
        self.directives: list[str] = []
        self.changed = asyncio.Event()

    async def announce(self, announcement: Announcement) -> None:
        self.said.append(announcement.event)
        self.directives.append(announcement.directive)
        self.changed.set()

    async def wait_for(self, count: int) -> list[str]:
        async with asyncio.timeout(2):
            while len(self.said) < count:
                self.changed.clear()
                await self.changed.wait()
        return self.said


class Sleeps:
    def __init__(self) -> None:
        self.delays: list[float] = []

    async def __call__(self, delay: float) -> None:
        self.delays.append(delay)
        await asyncio.sleep(0)


@contextlib.asynccontextmanager
async def running(relay: EventRelay):
    task = asyncio.create_task(relay.run())
    try:
        yield task
    finally:
        task.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await task


@pytest.fixture
def state() -> CallState:
    return CallState()


@pytest.fixture
def speaker() -> Recorder:
    return Recorder()


@pytest.fixture
def sleeps() -> Sleeps:
    return Sleeps()


@pytest.fixture
def relay(api: CoreApi, state: CallState, speaker: Recorder, sleeps: Sleeps) -> EventRelay:
    return EventRelay(Toolbox(api, state), api.events, state, speaker, sleeps)


async def opened(fake: FakeApi) -> None:
    async with asyncio.timeout(2):
        await fake.stream_opened.wait()
    fake.stream_opened.clear()


async def test_summarises_a_finished_run(
    fake: FakeApi, relay: EventRelay, speaker: Recorder
) -> None:
    fake.conversations = [conversation("!c", "billing")]
    async with running(relay):
        await opened(fake)
        await asyncio.sleep(0.05)
        fake.emit(
            "run_finished",
            {
                "type": "run_finished",
                "conversationId": "!c",
                "runId": "r",
                "reply": "## Fixed\n\nSee `src/app.ts`:\n```ts\nrun();\n```",
            },
        )
        said = await speaker.wait_for(1)

    assert "conversation billing has finished" in said[0]
    assert "<answer>\nFixed.\n\nSee `app.ts`:\n[code]\n</answer>" in said[0]
    assert "never read Markdown" in speaker.directives[0]
    assert "<answer>" not in speaker.directives[0]


async def test_cuts_a_long_reply(relay: EventRelay, speaker: Recorder) -> None:
    reply = "x" * (relay_module.MAX_REPLY_CHARS + 10)

    await relay.handle(RunFinished(type="run_finished", conversation_id="!c", reply=reply))

    assert "x" * relay_module.MAX_REPLY_CHARS + "\n[…]" in speaker.said[0]
    assert "x" * (relay_module.MAX_REPLY_CHARS + 1) not in speaker.said[0]


async def test_reads_a_question_and_forgets_it_once_resolved(
    fake: FakeApi, relay: EventRelay, speaker: Recorder, state: CallState
) -> None:
    fake.conversations = [conversation("!c", "billing")]
    async with running(relay):
        await opened(fake)
        await asyncio.sleep(0.05)
        fake.emit(
            "question_asked",
            {
                "type": "question_asked",
                "conversationId": "!c",
                "runId": "r",
                "questionId": "q1",
                "question": "Which database?",
                "options": ["SQLite", "Postgres"],
            },
        )
        said = await speaker.wait_for(1)
        assert "«Which database?». The options are: SQLite; Postgres." in said[0]
        assert "q1" in state.questions

        fake.emit(
            "question_resolved",
            {
                "type": "question_resolved",
                "conversationId": "!c",
                "runId": "r",
                "questionId": "q1",
                "answer": "Postgres",
                "source": "matrix",
            },
        )
        fake.emit(
            "run_finished",
            {"type": "run_finished", "conversationId": "!c", "runId": "r", "reply": "Done"},
        )
        await speaker.wait_for(2)

    assert "q1" not in state.questions


async def test_announces_a_failed_run(fake: FakeApi, relay: EventRelay, speaker: Recorder) -> None:
    fake.conversations = [conversation("!c", "billing")]
    async with running(relay):
        await opened(fake)
        await asyncio.sleep(0.05)
        fake.emit(
            "run_failed",
            {"type": "run_failed", "conversationId": "!c", "runId": "r", "error": "Not logged in"},
        )
        said = await speaker.wait_for(1)

    assert "billing has failed, with this error: Not logged in" in said[0]


async def test_reads_the_conversations_again_on_reconnection(
    fake: FakeApi, relay: EventRelay, speaker: Recorder, sleeps: Sleeps
) -> None:
    fake.conversations = [conversation("!c", "billing", question=QUESTION)]
    async with running(relay):
        await opened(fake)
        said = await speaker.wait_for(1)
        assert "Which database?" in said[0]

        fake.conversations.append(
            conversation("!d", "search", question={**QUESTION, "id": "q2", "text": "Which index?"})
        )
        fake.close_streams()
        await opened(fake)
        said = await speaker.wait_for(2)

    assert "Which index?" in said[1]
    assert len(said) == 2
    assert sleeps.delays == [relay_module.MIN_RETRY_SECONDS]


async def test_backs_off_while_the_api_fails(
    fake: FakeApi, relay: EventRelay, speaker: Recorder, sleeps: Sleeps
) -> None:
    fake.fail_list = 3
    fake.conversations = [conversation("!c", "billing", question=QUESTION)]
    async with running(relay):
        said = await speaker.wait_for(1)

    assert "Which database?" in said[0]
    assert sleeps.delays[:3] == [1.0, 2.0, 4.0]
