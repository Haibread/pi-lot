from urllib.parse import parse_qs, urlsplit

import jwt
import pytest
from typer.testing import CliRunner

from pi_lot_voice.main import ROOM, app

SECRET = "s" * 32


def test_link_carries_a_token_for_the_call_room(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("LIVEKIT_API_KEY", "key")
    monkeypatch.setenv("LIVEKIT_API_SECRET", SECRET)
    monkeypatch.setenv("LIVEKIT_URL", "ws://127.0.0.1:7880")

    result = CliRunner().invoke(app, ["link", "--ttl-minutes", "5"])

    assert result.exit_code == 0, result.output
    link = urlsplit(result.output.strip())
    assert f"{link.scheme}://{link.netloc}{link.path}" == "http://127.0.0.1:8070/"
    fragment = parse_qs(link.fragment)
    assert fragment["url"] == ["ws://127.0.0.1:7880"]
    claims = jwt.decode(fragment["token"][0], SECRET, algorithms=["HS256"])
    assert claims["iss"] == "key"
    assert claims["video"]["room"] == ROOM
    assert claims["video"]["roomJoin"] is True
    assert claims["exp"] - claims["nbf"] == 300


def test_link_needs_the_keys(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("LIVEKIT_API_KEY", raising=False)
    monkeypatch.delenv("LIVEKIT_API_SECRET", raising=False)

    result = CliRunner().invoke(app, ["link"])

    assert result.exit_code != 0
