"""Serves the call page. It holds no secret: the call link carries the token."""

from importlib.resources import files

from aiohttp import web

PAGES = {
    "/": ("index.html", "text/html"),
    "/call.js": ("call.js", "text/javascript"),
    "/call.css": ("call.css", "text/css"),
}

# The page loads the LiveKit client from jsDelivr, pinned by its hash, and
# talks to a LiveKit server on the host's loopback only.
SECURITY_HEADERS = {
    "content-security-policy": (
        "default-src 'none'; "
        "script-src 'self' https://cdn.jsdelivr.net; "
        "style-src 'self'; "
        "media-src 'self' blob:; "
        "connect-src ws://127.0.0.1:* ws://localhost:* "
        "http://127.0.0.1:* http://localhost:*; "
        "base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
    ),
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
    "cache-control": "no-store",
}


async def _page(request: web.Request) -> web.Response:
    name, content_type = PAGES[request.path]
    body = files(__package__).joinpath("web", name).read_bytes()
    return web.Response(body=body, content_type=content_type, headers=SECURITY_HEADERS)


async def _health(_: web.Request) -> web.Response:
    return web.Response(text="ok")


def build_app() -> web.Application:
    app = web.Application()
    for path in PAGES:
        app.router.add_get(path, _page)
    app.router.add_get("/healthz", _health)
    return app
