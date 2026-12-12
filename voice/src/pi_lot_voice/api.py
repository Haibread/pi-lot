"""Client of the bot's local HTTP API: the worker's only way to reach the agents."""

import json
import logging
from collections.abc import AsyncIterator
from typing import Annotated, Literal
from urllib.parse import quote

import aiohttp
from pydantic import BaseModel, ConfigDict, Field, TypeAdapter, ValidationError
from pydantic.alias_generators import to_camel

logger = logging.getLogger(__name__)

PER_PAGE = 100


class ApiModel(BaseModel):
    model_config = ConfigDict(
        alias_generator=to_camel,
        validate_by_name=True,
        serialize_by_alias=True,
        frozen=True,
    )


class Question(ApiModel):
    id: str
    text: str
    options: list[str]


class LastReply(ApiModel):
    excerpt: str
    at: str


class Conversation(ApiModel):
    id: str
    name: str | None
    topic: str | None
    kind: Literal["lobby", "channel"]
    state: Literal["idle", "running", "waiting_question"]
    question: Question | None
    queue_length: int
    last_reply: LastReply | None


class ConversationPage(ApiModel):
    items: list[Conversation]
    page: int
    per_page: int
    total: int


class QueuedMessage(ApiModel):
    queued: bool
    run_in_progress: bool
    position: int


class QuestionAsked(ApiModel):
    type: Literal["question_asked"]
    conversation_id: str
    question_id: str
    question: str
    options: list[str] = []


class QuestionResolved(ApiModel):
    type: Literal["question_resolved"]
    conversation_id: str
    question_id: str


class QuestionAbandoned(ApiModel):
    type: Literal["question_abandoned"]
    conversation_id: str
    question_id: str


class RunFinished(ApiModel):
    type: Literal["run_finished"]
    conversation_id: str
    reply: str


class RunFailed(ApiModel):
    type: Literal["run_failed"]
    conversation_id: str
    error: str


Event = Annotated[
    QuestionAsked | QuestionResolved | QuestionAbandoned | RunFinished | RunFailed,
    Field(discriminator="type"),
]

_events: TypeAdapter[Event] = TypeAdapter(Event)
EVENT_TYPES = frozenset(
    {
        "question_asked",
        "question_resolved",
        "question_abandoned",
        "run_finished",
        "run_failed",
    }
)


class StreamOpened(ApiModel):
    """Yielded first by an event stream: what happened before it is not replayed."""

    type: Literal["stream_opened"] = "stream_opened"


class ApiError(Exception):
    def __init__(self, status: int, detail: str) -> None:
        super().__init__(f"{status}: {detail}")
        self.status = status
        self.detail = detail


class CoreApi:
    def __init__(self, http: aiohttp.ClientSession, base_url: str, token: str) -> None:
        self._http = http
        self._base_url = base_url.rstrip("/")
        self._headers = {"authorization": f"Bearer {token}"}

    async def conversations(self) -> list[Conversation]:
        conversations: list[Conversation] = []
        page = 1
        # Sequential on purpose: the first page gives the total.
        while True:
            body = await self._request("GET", f"/v1/conversations?page={page}&perPage={PER_PAGE}")
            result = ConversationPage.model_validate(body)
            conversations.extend(result.items)
            if page * PER_PAGE >= result.total:
                return conversations
            page += 1

    async def create_conversation(self, name: str, topic: str, brief: str) -> Conversation:
        body = await self._request(
            "POST",
            "/v1/conversations",
            {"name": name, "topic": topic, "brief": brief},
        )
        return Conversation.model_validate(body)

    async def post_message(self, conversation_id: str, text: str) -> QueuedMessage:
        body = await self._request(
            "POST", f"/v1/conversations/{_segment(conversation_id)}/messages", {"text": text}
        )
        return QueuedMessage.model_validate(body)

    async def answer_question(self, question_id: str, text: str) -> None:
        await self._request(
            "POST", f"/v1/questions/{_segment(question_id)}/answers", {"text": text}
        )

    async def events(self) -> AsyncIterator[Event | StreamOpened]:
        """Streams the runner's events until the server closes the stream."""
        async with self._http.get(
            f"{self._base_url}/v1/events",
            headers={**self._headers, "accept": "text/event-stream"},
            timeout=aiohttp.ClientTimeout(total=None, sock_read=60),
        ) as response:
            await _raise_for_status(response)
            yield StreamOpened()
            event_type = ""
            data: list[str] = []
            async for raw in response.content:
                line = raw.decode("utf-8").rstrip("\r\n")
                if line.startswith(":"):
                    continue
                if line:
                    field, _, value = line.partition(":")
                    value = value.removeprefix(" ")
                    if field == "event":
                        event_type = value
                    elif field == "data":
                        data.append(value)
                    continue
                if event_type in EVENT_TYPES and data:
                    event = _parse_event(event_type, "\n".join(data))
                    if event is not None:
                        yield event
                event_type, data = "", []

    async def _request(self, method: str, path: str, body: object | None = None) -> object:
        async with self._http.request(
            method, f"{self._base_url}{path}", headers=self._headers, json=body
        ) as response:
            await _raise_for_status(response)
            if response.status == 204:
                return None
            return await response.json()


def _segment(value: str) -> str:
    return quote(value, safe="")


def _parse_event(event_type: str, data: str) -> Event | None:
    try:
        return _events.validate_python(json.loads(data))
    except (json.JSONDecodeError, ValidationError) as error:
        logger.warning(
            "skipped a malformed event", extra={"event": event_type, "error": str(error)}
        )
        return None


async def _raise_for_status(response: aiohttp.ClientResponse) -> None:
    if response.status < 400:
        return
    detail = response.reason or ""
    try:
        problem = await response.json(content_type=None)
        if isinstance(problem, dict) and isinstance(problem.get("detail"), str):
            detail = problem["detail"]
    except TimeoutError, aiohttp.ContentTypeError, json.JSONDecodeError:
        pass
    raise ApiError(response.status, detail)
