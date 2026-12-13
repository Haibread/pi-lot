"""What the voice agent can do with pi-lot, and what it knows of it during a call."""

import logging
import re
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from typing import Protocol, Self

import aiohttp
from livekit.agents import ToolError, ToolResult

from .api import ApiError, Conversation, CoreApi, QuestionAsked
from .speech import plain_text

logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class WaitingQuestion:
    question_id: str
    conversation_id: str
    text: str
    options: tuple[str, ...]


@dataclass(frozen=True)
class ChannelDraft:
    name: str
    topic: str
    brief: str


class Playout(Protocol):
    @property
    def interrupted(self) -> bool: ...

    def add_done_callback(self, callback: Callable[[Self], None]) -> None: ...


class Voice(Protocol):
    def say(self, text: str) -> Playout: ...


def _normalize(text: str) -> str:
    return re.sub(r"[^0-9a-z]+", "", text.casefold())


class CallState:
    """The conversations and their waiting questions, as last read or announced."""

    def __init__(self) -> None:
        self.conversations: dict[str, Conversation] = {}
        self.questions: dict[str, WaitingQuestion] = {}

    def replace(self, conversations: list[Conversation]) -> list[WaitingQuestion]:
        """Takes a fresh list, and returns the questions not known before."""
        self.conversations = {c.id: c for c in conversations}
        questions = {
            c.question.id: WaitingQuestion(
                question_id=c.question.id,
                conversation_id=c.id,
                text=c.question.text,
                options=tuple(c.question.options),
            )
            for c in conversations
            if c.question is not None
        }
        new = [q for qid, q in questions.items() if qid not in self.questions]
        self.questions = questions
        return new

    def ask(self, event: QuestionAsked) -> WaitingQuestion:
        question = WaitingQuestion(
            question_id=event.question_id,
            conversation_id=event.conversation_id,
            text=event.question,
            options=tuple(event.options),
        )
        self.questions[question.question_id] = question
        return question

    def forget(self, question_id: str) -> None:
        self.questions.pop(question_id, None)

    def name_of(self, conversation_id: str) -> str:
        conversation = self.conversations.get(conversation_id)
        if conversation is None:
            return conversation_id
        return conversation.name or conversation.topic or conversation_id

    def find(self, query: str) -> list[Conversation]:
        """Matches a spoken name: exactly first, then as a part of the name."""
        if query in self.conversations:
            return [self.conversations[query]]
        wanted = _normalize(query)
        if not wanted:
            return []
        names = [(c, _normalize(c.name or "")) for c in self.conversations.values()]
        exact = [c for c, name in names if name == wanted]
        return exact or [c for c, name in names if wanted in name]


class Toolbox:
    """The tools of the voice agent, apart from LiveKit so they can be tested."""

    def __init__(self, api: CoreApi, state: CallState) -> None:
        self._api = api
        self._state = state
        self._draft: ChannelDraft | None = None
        self._heard: ChannelDraft | None = None

    async def refresh(self) -> list[WaitingQuestion]:
        return self._state.replace(await self._api.conversations())

    async def list_conversations(self) -> str:
        await self._call(self.refresh())
        conversations = self._state.conversations.values()
        if not conversations:
            return "pi-lot has no conversation."
        return "\n".join(self._describe(c) for c in conversations)

    def draft_channel(self, name: str, topic: str, brief: str, voice: Voice) -> ToolResult:
        """Reads the brief aloud itself, with no reply after it: the model would
        paraphrase the brief, even when told not to."""
        draft = ChannelDraft(name=name, topic=topic, brief=brief)
        self._draft = draft

        def played(playout: Playout) -> None:
            logger.debug(
                "brief read back",
                extra={"channel": name, "interrupted": playout.interrupted},
            )
            if not playout.interrupted and self._draft is draft:
                self._heard = draft

        voice.say(brief).add_done_callback(played)
        return ToolResult(
            f"Not opened yet: the brief of {name} is read to the user, word for word. "
            "Call confirm_channel once they say yes; if they change anything, call "
            "draft_channel again.",
            reply_required=False,
        )

    async def confirm_channel(self) -> str:
        draft = self._draft
        if draft is None:
            raise ToolError("No channel is drafted: call draft_channel first.")
        if self._heard is not draft:
            raise ToolError(
                "The user has not heard the whole brief: call draft_channel again to read it."
            )
        conversation = await self._call(
            self._api.create_conversation(draft.name, draft.topic, draft.brief)
        )
        self._draft = self._heard = None
        self._state.conversations[conversation.id] = conversation
        return (
            f"The channel {conversation.name or draft.name} is open, and the agent "
            "has started on the brief. Its result will be announced."
        )

    async def send_message(self, conversation: str, text: str) -> str:
        target = await self._resolve(conversation)
        queued = await self._call(self._api.post_message(target.id, text))
        name = self._state.name_of(target.id)
        if queued.run_in_progress:
            return (
                f"Queued in {name}, behind {queued.position} other message(s): "
                "the agent is busy there."
            )
        return f"Sent to {name}; the agent is on it."

    async def answer_question(self, text: str, conversation: str | None = None) -> str:
        questions = list(self._state.questions.values())
        if conversation is not None:
            target = await self._resolve(conversation)
            questions = [q for q in questions if q.conversation_id == target.id]
        if not questions:
            raise ToolError("No question is waiting there.")
        if len(questions) > 1:
            names = ", ".join(self._state.name_of(q.conversation_id) for q in questions)
            raise ToolError(f"Several questions are waiting, in: {names}. Ask which one.")
        question = questions[0]
        try:
            await self._api.answer_question(question.question_id, text)
        except ApiError as error:
            if error.status in (404, 409):
                self._state.forget(question.question_id)
                raise ToolError("That question is already answered or gone.") from error
            raise ToolError(f"pi-lot refused the answer: {error.detail}") from error
        self._state.forget(question.question_id)
        return f"Answered the question of {self._state.name_of(question.conversation_id)}."

    async def _resolve(self, query: str) -> Conversation:
        matches = self._state.find(query)
        if not matches:
            await self._call(self.refresh())
            matches = self._state.find(query)
        if not matches:
            raise ToolError(f"No conversation is called {query}.")
        if len(matches) > 1:
            names = ", ".join(self._state.name_of(c.id) for c in matches)
            raise ToolError(f"{query} matches several conversations: {names}. Ask which one.")
        return matches[0]

    async def _call[T](self, request: Awaitable[T]) -> T:
        try:
            return await request
        except ApiError as error:
            raise ToolError(f"pi-lot refused: {error.detail}") from error
        except (aiohttp.ClientError, TimeoutError) as error:
            raise ToolError("pi-lot cannot be reached.") from error

    def _describe(self, conversation: Conversation) -> str:
        parts = [
            f"{self._state.name_of(conversation.id)} ({conversation.kind}): "
            f"{conversation.state.replace('_', ' ')}"
        ]
        if conversation.queue_length:
            parts.append(f"{conversation.queue_length} queued")
        if conversation.question is not None:
            parts.append(f"asks: {conversation.question.text}")
        if conversation.last_reply is not None:
            excerpt = " ".join(plain_text(conversation.last_reply.excerpt).split())
            parts.append(f"last reply: {excerpt}")
        return "; ".join(parts)
