from collections.abc import AsyncIterator

import aiohttp
import pytest
from aiohttp import web

from pi_lot_voice.web import build_app


@pytest.fixture
async def page() -> AsyncIterator[str]:
    runner = web.AppRunner(build_app())
    await runner.setup()
    site = web.TCPSite(runner, "127.0.0.1", 0)
    await site.start()
    port = site._server.sockets[0].getsockname()[1]  # pyright: ignore[reportOptionalMemberAccess,reportAttributeAccessIssue] -- aiohttp exposes the bound port nowhere else
    yield f"http://127.0.0.1:{port}"
    await runner.cleanup()


@pytest.mark.parametrize(
    ("path", "content_type", "marker"),
    [
        ("/", "text/html", "livekit-client.umd.js"),
        ("/call.js", "text/javascript", "LivekitClient.Room"),
        ("/call.css", "text/css", "button"),
    ],
)
async def test_serves_the_page(page: str, path: str, content_type: str, marker: str) -> None:
    async with aiohttp.ClientSession() as http, http.get(page + path) as response:
        assert response.status == 200
        assert response.content_type == content_type
        assert marker in await response.text()
        policy = response.headers["content-security-policy"]
        assert "script-src 'self' https://cdn.jsdelivr.net" in policy
        assert response.headers["referrer-policy"] == "no-referrer"


async def test_serves_nothing_else(page: str) -> None:
    async with aiohttp.ClientSession() as http, http.get(page + "/../pyproject.toml") as response:
        assert response.status == 404
