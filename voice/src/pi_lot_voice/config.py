from typing import Literal

from pydantic import SecretStr
from pydantic_settings import BaseSettings, SettingsConfigDict


class LiveKitSettings(BaseSettings):
    model_config = SettingsConfigDict(extra="ignore", frozen=True, hide_input_in_errors=True)

    livekit_url: str = "ws://127.0.0.1:7880"
    livekit_api_key: str
    livekit_api_secret: SecretStr


class WorkerSettings(LiveKitSettings):
    core_api_url: str = "http://pi-bot:8090"
    core_api_token: SecretStr
    mistral_api_key: SecretStr
    openrouter_api_key: SecretStr
    llm_model: str = "anthropic/claude-haiku-5.5"
    stt_model: str = "voxtral-mini-transcribe-realtime-3"
    stt_language: str = "fr"
    tts_model: str = "voxtral-mini-tts-3"
    tts_voice: str = "voice_3141"
    log_level: Literal["debug", "info", "warn", "error"] = "info"
    log_format: Literal["text", "json"] = "text"


class WebSettings(BaseSettings):
    model_config = SettingsConfigDict(extra="ignore", frozen=True, hide_input_in_errors=True)

    listen_host: str = "127.0.0.1"
    listen_port: int = 8070
