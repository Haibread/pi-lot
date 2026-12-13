"""A fake of the bot's local API, served on a local port, with its event stream."""

import asyncio
import json
from collections.abc import AsyncIterator, Callable
from dataclasses import dataclass, field

import aiohttp
import pytest
from aiohttp import web

from pi_lot_voice.api import CoreApi

TOKEN = "test-token"


@dataclass
class FakeApi:
    conversations: list[dict[str, object]] = field(default_factory=list)
    requests: list[tuple[str, str, object]] = field(default_factory=list)
    streams: list[asyncio.Queue[str | None]] = field(default_factory=list)
    stream_opened: asyncio.Event = field(default_factory=asyncio.Event)
    answer_status: int = 204
    fail_list: int = 0

    def emit(self, event_type: str, data: dict[str, object]) -> None:
        for stream in self.streams:
            stream.put_nowait(f"event: {event_type}\ndata: {json.dumps(data)}\n\n")

    def close_streams(self) -> None:
        for stream in self.streams:
            stream.put_nowait(None)


def conversation(
    id: str,
    name: str,
    *,
    kind: str = "channel",
    question: dict[str, object] | None = None,
    last_reply: str | None = None,
) -> dict[str, object]:
    return {
        "id": id,
        "name": name,
        "topic": None,
        "kind": kind,
        "state": "waiting_question" if question else "idle",
        "question": question,
        "queueLength": 0,
        "lastReply": (
            {"excerpt": last_reply, "at": "2026-12-13T09:12:00Z"} if last_reply else None
        ),
    }


class FakePlayout:
    def __init__(self, text: str) -> None:
        self.text = text
        self.interrupted = False
        self._callbacks: list[Callable[[FakePlayout], None]] = []

    def add_done_callback(self, callback: Callable[[FakePlayout], None]) -> None:
        self._callbacks.append(callback)

    def finish(self, *, interrupted: bool = False) -> None:
        self.interrupted = interrupted
        for callback in self._callbacks:
            callback(self)


class FakeVoice:
    def __init__(self) -> None:
        self.playouts: list[FakePlayout] = []

    def say(self, text: str) -> FakePlayout:
        self.playouts.append(FakePlayout(text))
        return self.playouts[-1]


def _app(fake: FakeApi) -> web.Application:
    @web.middleware
    async def authenticate(request: web.Request, handler):
        if request.headers.get("authorization") != f"Bearer {TOKEN}":
            return web.json_response({"detail": "a valid bearer token is required"}, status=401)
        body = await request.json() if request.can_read_body else None
        fake.requests.append((request.method, request.path_qs, body))
        return await handler(request)

    async def list_conversations(request: web.Request) -> web.Response:
        if fake.fail_list:
            fake.fail_list -= 1
            return web.json_response({"detail": "down"}, status=503)
        page = int(request.query["page"])
        per_page = int(request.query["perPage"])
        start = (page - 1) * per_page
        return web.json_response(
            {
                "items": fake.conversations[start : start + per_page],
                "page": page,
                "perPage": per_page,
                "total": len(fake.conversations),
            }
        )

    async def create_conversation(request: web.Request) -> web.Response:
        body = await request.json()
        created = conversation("!new:localhost", body["name"])
        fake.conversations.append(created)
        return web.json_response(created, status=201)

    async def post_message(request: web.Request) -> web.Response:
        if request.match_info["id"] not in {c["id"] for c in fake.conversations}:
            return web.json_response({"detail": "no conversation"}, status=404)
        return web.json_response({"queued": True, "runInProgress": True, "position": 2}, status=202)

    async def answer(request: web.Request) -> web.Response:
        if fake.answer_status == 204:
            return web.Response(status=204)
        return web.json_response({"detail": "already answered"}, status=fake.answer_status)

    async def events(request: web.Request) -> web.StreamResponse:
        response = web.StreamResponse(headers={"content-type": "text/event-stream"})
        await response.prepare(request)
        await response.write(b": connected\n\n")
        queue: asyncio.Queue[str | None] = asyncio.Queue()
        fake.streams.append(queue)
        fake.stream_opened.set()
        while (chunk := await queue.get()) is not None:
            await response.write(chunk.encode())
        fake.streams.remove(queue)
        return response

    app = web.Application(middlewares=[authenticate])
    app.router.add_get("/v1/conversations", list_conversations)
    app.router.add_post("/v1/conversations", create_conversation)
    app.router.add_post("/v1/conversations/{id}/messages", post_message)
    app.router.add_post("/v1/questions/{id}/answers", answer)
    app.router.add_get("/v1/events", events)
    return app


@pytest.fixture
def voice() -> FakeVoice:
    return FakeVoice()


@pytest.fixture
def fake() -> FakeApi:
    return FakeApi()


@pytest.fixture
async def api(fake: FakeApi) -> AsyncIterator[CoreApi]:
    runner = web.AppRunner(_app(fake), shutdown_timeout=0.1)
    await runner.setup()
    site = web.TCPSite(runner, "127.0.0.1", 0)
    await site.start()
    port = site._server.sockets[0].getsockname()[1]  # pyright: ignore[reportOptionalMemberAccess,reportAttributeAccessIssue] -- aiohttp exposes the bound port nowhere else
    async with aiohttp.ClientSession() as http:
        yield CoreApi(http, f"http://127.0.0.1:{port}", TOKEN)
        fake.close_streams()
    await runner.cleanup()
