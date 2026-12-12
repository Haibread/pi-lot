"""Turns the runner's events into what the voice agent says during a call."""

import asyncio
import logging
from collections.abc import AsyncIterator, Awaitable, Callable
from typing import Protocol

import aiohttp
from pydantic import ValidationError

from .api import (
    ApiError,
    Event,
    QuestionAbandoned,
    QuestionAsked,
    QuestionResolved,
    RunFailed,
    RunFinished,
    StreamOpened,
)
from .tools import CallState, Toolbox, WaitingQuestion

logger = logging.getLogger(__name__)

# A reply past this is cut before it reaches the LLM: a spoken summary needs
# the gist, and a long Markdown answer would slow the first word down.
MAX_REPLY_CHARS = 6000
MIN_RETRY_SECONDS = 1.0
MAX_RETRY_SECONDS = 30.0


class Speaker(Protocol):
    def announce(self, instructions: str) -> None: ...


def _question_instructions(name: str, question: WaitingQuestion) -> str:
    options = f" The options are: {'; '.join(question.options)}." if question.options else ""
    return (
        f"The agent of the conversation {name} asks the user a question: "
        f"«{question.text}».{options} Read it to the user, and tell them they can "
        "answer it now."
    )


def _finished_instructions(name: str, reply: str) -> str:
    cut = len(reply) > MAX_REPLY_CHARS
    text = reply[:MAX_REPLY_CHARS] + ("\n[…]" if cut else "")
    return (
        f"The agent of the conversation {name} has finished, with the Markdown answer "
        "below. Tell the user, in two or three spoken sentences, what it says; never "
        "read Markdown syntax, links, code or paths aloud. The whole answer is in "
        f"Matrix.\n\n<answer>\n{text}\n</answer>"
    )


def _failed_instructions(name: str, error: str) -> str:
    return (
        f"The agent of the conversation {name} has failed, with this error: {error}. "
        "Tell the user in one sentence."
    )


class EventRelay:
    def __init__(
        self,
        toolbox: Toolbox,
        events: Callable[[], AsyncIterator[Event | StreamOpened]],
        state: CallState,
        speaker: Speaker,
        sleep: Callable[[float], Awaitable[None]] = asyncio.sleep,
    ) -> None:
        self._toolbox = toolbox
        self._events = events
        self._state = state
        self._speaker = speaker
        self._sleep = sleep

    async def run(self) -> None:
        """Follows the events until cancelled, reconnecting after a failure."""
        delay = MIN_RETRY_SECONDS
        while True:
            try:
                async for event in self._events():
                    await self.handle(event)
                    if isinstance(event, StreamOpened):
                        delay = MIN_RETRY_SECONDS
                logger.info("the event stream ended")
            except (ApiError, aiohttp.ClientError, TimeoutError, ValidationError) as error:
                logger.warning(
                    "the event stream failed",
                    extra={"error": str(error), "retry_seconds": delay},
                )
            await self._sleep(delay)
            delay = min(delay * 2, MAX_RETRY_SECONDS)

    async def handle(self, event: Event | StreamOpened) -> None:
        match event:
            case StreamOpened():
                # The stream is open before the list is read, so nothing that
                # happens in between is missed.
                for question in await self._toolbox.refresh():
                    self._announce_question(question)
            case QuestionAsked():
                self._announce_question(self._state.ask(event))
            case QuestionResolved() | QuestionAbandoned():
                self._state.forget(event.question_id)
            case RunFinished():
                name = await self._name_of(event.conversation_id)
                self._speaker.announce(_finished_instructions(name, event.reply))
            case RunFailed():
                name = await self._name_of(event.conversation_id)
                self._speaker.announce(_failed_instructions(name, event.error))

    def _announce_question(self, question: WaitingQuestion) -> None:
        name = self._state.name_of(question.conversation_id)
        self._speaker.announce(_question_instructions(name, question))

    async def _name_of(self, conversation_id: str) -> str:
        if conversation_id not in self._state.conversations:
            try:
                await self._toolbox.refresh()
            except (ApiError, aiohttp.ClientError, TimeoutError) as error:
                logger.warning("could not read the conversations", extra={"error": str(error)})
        return self._state.name_of(conversation_id)
