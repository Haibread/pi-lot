import pytest
from pydantic import ValidationError

from pi_lot_voice.config import WorkerSettings


def test_a_missing_setting_shows_no_other_value(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("CORE_API_TOKEN", "canary-token")
    monkeypatch.delenv("MISTRAL_API_KEY", raising=False)

    with pytest.raises(ValidationError) as error:
        WorkerSettings()  # pyright: ignore[reportCallIssue] -- read from the environment

    assert "mistral_api_key" in str(error.value)
    assert "canary-token" not in str(error.value)
