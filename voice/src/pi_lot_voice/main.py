"""Command line of the voice worker: the worker itself, the call page, a call link."""

import datetime
import logging
from typing import Annotated
from urllib.parse import urlencode

import typer
from aiohttp import web
from livekit import api as livekit

from .config import LiveKitSettings, WebSettings, WorkerSettings

ROOM = "pi-lot-call"
IDENTITY = "owner"

app = typer.Typer(no_args_is_help=True, add_completion=False)


@app.command()
def worker() -> None:
    """Runs the voice agent, which answers every call in LiveKit."""
    from livekit.agents.__main__ import main as livekit_main

    from . import agent

    settings = WorkerSettings()  # pyright: ignore[reportCallIssue] -- read from the environment
    livekit_main(
        [
            "start",
            agent.__file__,
            "--log-level",
            settings.log_level.upper(),
            "--log-format",
            "json" if settings.log_format == "json" else "colored",
        ]
    )


@app.command()
def page() -> None:
    """Serves the call page."""
    from .web import build_app

    settings = WebSettings()
    logging.basicConfig(level=logging.INFO)
    web.run_app(build_app(), host=settings.listen_host, port=settings.listen_port, print=None)


@app.command()
def link(
    page_url: Annotated[
        str, typer.Option(envvar="PI_LOT_VOICE_PAGE_URL", help="Address of the call page")
    ] = "http://127.0.0.1:8070/",
    ttl_minutes: Annotated[
        int,
        typer.Option(envvar="PI_LOT_VOICE_TTL_MINUTES", min=1, help="Validity of the link"),
    ] = 60,
) -> None:
    """Prints a call link, which holds a LiveKit token: keep it to yourself."""
    settings = LiveKitSettings()  # pyright: ignore[reportCallIssue] -- read from the environment
    token = (
        livekit.AccessToken(
            settings.livekit_api_key, settings.livekit_api_secret.get_secret_value()
        )
        .with_identity(IDENTITY)
        .with_ttl(datetime.timedelta(minutes=ttl_minutes))
        .with_grants(livekit.VideoGrants(room_join=True, room=ROOM))
        .to_jwt()
    )
    typer.echo(f"{page_url}#{urlencode({'url': settings.livekit_url, 'token': token})}")


def main() -> None:
    app()
