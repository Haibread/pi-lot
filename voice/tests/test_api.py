import pytest

from pi_lot_voice import api as api_module
from pi_lot_voice.api import ApiError, CoreApi, QuestionAsked, RunFinished, StreamOpened

from .conftest import FakeApi, conversation


async def test_lists_every_page(
    fake: FakeApi, api: CoreApi, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(api_module, "PER_PAGE", 2)
    fake.conversations = [conversation(f"!{i}:localhost", f"room {i}") for i in range(3)]

    conversations = await api.conversations()

    assert [c.name for c in conversations] == ["room 0", "room 1", "room 2"]
    assert [path for _, path, _ in fake.requests] == [
        "/v1/conversations?page=1&perPage=2",
        "/v1/conversations?page=2&perPage=2",
    ]


async def test_raises_the_problem_detail(api: CoreApi) -> None:
    with pytest.raises(ApiError) as error:
        await api.post_message("!missing:localhost", "hello")

    assert error.value.status == 404
    assert error.value.detail == "no conversation"


async def test_sends_the_token(fake: FakeApi, api: CoreApi) -> None:
    bad = CoreApi(api._http, api._base_url, "wrong")  # pyright: ignore[reportPrivateUsage] -- same server, other token

    with pytest.raises(ApiError) as error:
        await bad.conversations()

    assert error.value.status == 401


async def test_escapes_ids_in_paths(fake: FakeApi, api: CoreApi) -> None:
    fake.conversations = [conversation("!a/b:localhost", "room")]

    await api.post_message("!a/b:localhost", "hello")

    assert fake.requests[-1][1] == "/v1/conversations/!a%2Fb:localhost/messages"


async def test_streams_the_events_it_knows(fake: FakeApi, api: CoreApi) -> None:
    stream = api.events()
    assert isinstance(await anext(stream), StreamOpened)

    fake.emit("run_progress", {"type": "run_progress", "conversationId": "!a", "runId": "r"})
    fake.emit("run_finished", {"type": "run_finished", "conversationId": "!a"})
    fake.emit(
        "question_asked",
        {
            "type": "question_asked",
            "conversationId": "!a",
            "runId": "r",
            "questionId": "q1",
            "question": "Which one?",
            "options": ["this", "that"],
        },
    )
    fake.emit(
        "run_finished",
        {"type": "run_finished", "conversationId": "!a", "runId": "r", "reply": "**Done**"},
    )
    fake.close_streams()

    events = [event async for event in stream]

    assert events == [
        QuestionAsked(
            type="question_asked",
            conversation_id="!a",
            question_id="q1",
            question="Which one?",
            options=["this", "that"],
        ),
        RunFinished(type="run_finished", conversation_id="!a", reply="**Done**"),
    ]
