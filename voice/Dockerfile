FROM python:3.14.11-slim-trixie@sha256:03d49e06b761277805c529646a538515c22d7b1e2240fc62b704b0e027a2ae2e AS builder

COPY --from=ghcr.io/astral-sh/uv:0.13.13@sha256:b22461f453ec935bce4a4c3f81f6a0b108868936a28d19ba268187a561bb27af /uv /usr/local/bin/uv

ENV UV_COMPILE_BYTECODE=1 \
    UV_LINK_MODE=copy \
    UV_PYTHON_DOWNLOADS=never \
    UV_PROJECT_ENVIRONMENT=/usr/local/lib/pi-lot-voice

WORKDIR /usr/local/src/pi-lot-voice
COPY pyproject.toml uv.lock ./
RUN uv sync --locked --no-dev --no-install-project
COPY src ./src
RUN uv sync --locked --no-dev --no-editable

FROM python:3.14.11-slim-trixie@sha256:03d49e06b761277805c529646a538515c22d7b1e2240fc62b704b0e027a2ae2e

# The upgrade picks up Debian security fixes newer than the base image. pip is
# removed: the runtime needs no package manager, and Trivy reports a HIGH CVE in
# the setuptools code its base layer carries.
RUN apt-get update \
 && apt-get upgrade --yes \
 && rm -rf /var/lib/apt/lists/* \
      /usr/local/lib/python3.14/site-packages/pip /usr/local/lib/python3.14/site-packages/pip-*.dist-info \
      /usr/local/lib/python3.14/ensurepip /usr/local/bin/pip /usr/local/bin/pip3 /usr/local/bin/pip3.14 \
 && groupadd --system --gid 65532 pi-lot-voice \
 && useradd --system --uid 65532 --gid pi-lot-voice \
      --home /nonexistent --no-create-home --shell /usr/sbin/nologin pi-lot-voice

COPY --from=builder /usr/local/lib/pi-lot-voice /usr/local/lib/pi-lot-voice

ENV PATH=/usr/local/lib/pi-lot-voice/bin:$PATH \
    PYTHONUNBUFFERED=1 \
    XDG_CACHE_HOME=/tmp/.cache

USER 65532:65532

# The worker's own HTTP server answers 503 until LiveKit has registered it.
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s \
  CMD ["python", "-c", "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8081/', timeout=4)"]

ENTRYPOINT ["pi-lot-voice"]
CMD ["worker"]
