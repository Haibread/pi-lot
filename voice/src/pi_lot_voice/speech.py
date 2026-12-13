"""Text without what a voice should not read: Markdown, code, links and paths."""

import re
from collections.abc import AsyncIterable, AsyncIterator
from urllib.parse import urlsplit

CODE = "[code]"

_FENCE = re.compile(r"^ {0,3}(?:`{3,}|~{3,})")
_HEADING = re.compile(r"^ {0,3}#{1,6}\s+(.*?)(?:\s+#+)?\s*$")
_RULE = re.compile(r"^ {0,3}(?:(?:-\s*){3,}|(?:\*\s*){3,}|(?:_\s*){3,}|=+\s*)$")
_TABLE_DIVIDER = re.compile(r"^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)+\|?\s*$")
_QUOTE = re.compile(r"^\s*(?:>\s?)+")
_LIST_ITEM = re.compile(r"^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?")
_LINK_DEFINITION = re.compile(r"^ {0,3}\[[^\]]+\]:\s+\S+")

_CODE_SPAN = re.compile(r"(`+)(.+?)\1")
_CODE_LIKE = re.compile(r"[(){}\[\];=<>|&$\"]|(?:^|\s)--?[A-Za-z]")
_PLACEHOLDER = re.compile(r"\x00(\d+)\x00")
_LINK = re.compile(r"!?\[([^\]]*)\]\([^)\s]*(?:\s+\"[^\"]*\")?\)")
_REFERENCE_LINK = re.compile(r"\[([^\]]+)\]\[[^\]]*\]")
_URL = re.compile(r"<?\bhttps?://[^\s<>]+?(?=[.,;:!?)\]>]*(?:\s|$))>?")
_PATH = re.compile(r"(?<![\w/.~@-])(?:~|\.{1,2})?/?(?:[\w@+.-]+/)+[\w@+.-]*")
_FILE_NAME = re.compile(r"(?<![\w.@-])[\w-]+(?:\.[\w-]+)*\.[A-Za-z]\w{0,5}(?![\w-]|\.\w)")
_EXTENSION = re.compile(r"\.[A-Za-z]\w{0,5}$")
_EMPHASIS = [
    re.compile(r"(?<![\w*])(\*{1,3})(?=[^\s*])(.+?)(?<=[^\s*])\1(?![\w*])"),
    re.compile(r"(?<!\w)(_{1,3})(?=[^\s_])(.+?)(?<=[^\s_])\1(?!\w)"),
]
_EMPTY_EMPHASIS = re.compile(r"(?<![\w*])(\*{1,3}|_{1,3})\1(?![\w*])")
_STRUCK = re.compile(r"~~(?=\S)(.+?)(?<=\S)~~ ?")
_SENTENCE_END = (".", "!", "?", ":", ";", "…")


def plain_text(markdown: str) -> str:
    """An agent's Markdown as plain text, for the model: code as `[code]`, a path as its name.

    Code spans keep their backticks, and a file's name gets them: they are what keeps
    the model from reading an identifier or a file name aloud.
    """
    lines: list[str] = []
    in_code = False
    for line in markdown.splitlines():
        if _FENCE.match(line):
            if not in_code:
                lines.append(CODE)
            in_code = not in_code
            continue
        if in_code or _RULE.match(line) or _TABLE_DIVIDER.match(line):
            continue
        if _LINK_DEFINITION.match(line):
            continue
        lines.append(_plain_line(line))
    return re.sub(r"\n{3,}", "\n\n", "\n".join(lines)).strip()


def _plain_line(line: str) -> str:
    if heading := _HEADING.match(line):
        return _sentence(_plain_inline(heading[1]))
    line = _QUOTE.sub("", line)
    if line.lstrip().startswith("|"):
        cells = [_plain_inline(cell.strip()) for cell in line.strip().strip("|").split("|")]
        return _sentence(", ".join(cell for cell in cells if cell))
    if item := _LIST_ITEM.match(line):
        return _sentence(_plain_inline(line[item.end() :]))
    return _plain_inline(line).rstrip()


def _plain_inline(text: str) -> str:
    spans: list[str] = []

    def keep(span: str) -> str:
        spans.append(span)
        return f"\x00{len(spans) - 1}\x00"

    def code_span(span: re.Match[str]) -> str:
        code = span[2].strip()
        if _CODE_LIKE.search(code):
            return keep(CODE)
        if _URL.fullmatch(code):
            return _host(code)
        return keep(f"`{_name(code) if _is_path(code) else code}`")

    text = _CODE_SPAN.sub(code_span, text)
    text = _LINK.sub(r"\1", text)
    text = _REFERENCE_LINK.sub(r"\1", text)
    text = _URL.sub(lambda url: _host(url[0]), text)
    text = _PATH.sub(
        lambda path: keep(f"`{_name(path[0])}`") if _is_path(path[0]) else path[0], text
    )
    text = _STRUCK.sub("", text.replace("`", ""))
    for _ in range(2):  # **_both_** takes a pass for each kind of delimiter
        for pattern in _EMPHASIS:
            text = pattern.sub(r"\2", text)
    return _PLACEHOLDER.sub(lambda placeholder: spans[int(placeholder[1])], text)


def _sentence(text: str) -> str:
    return text if not text or text.endswith(_SENTENCE_END) else f"{text}."


def _host(url: str) -> str:
    return (urlsplit(url.strip("<>")).hostname or "").removeprefix("www.")


def _name(path: str) -> str:
    return [segment for segment in path.split("/") if segment][-1]


def _is_path(text: str) -> bool:
    if not _PATH.fullmatch(text):
        return False
    name = _name(text)
    return re.search(r"[A-Za-z]", name) is not None and (
        text.startswith(("/", "~/", "./", "../"))
        or text.endswith("/")
        or _EXTENSION.search(name) is not None
        or (text.count("/") >= 2 and text == text.lower())
    )


class SpeechFilter:
    """The TTS text transform of a call: `speakable`, but for what the worker says verbatim."""

    def __init__(self) -> None:
        self._verbatim: list[str] = []

    def verbatim(self, text: str) -> str:
        """Marks a text that `session.say` is about to speak, so that it is spoken whole."""
        self._verbatim.append(text)
        return text

    async def __call__(self, text: AsyncIterable[str]) -> AsyncIterable[str]:
        chunks = aiter(text)
        first = await anext(chunks, None)
        if first is None:
            return

        async def whole() -> AsyncIterator[str]:
            yield first
            async for chunk in chunks:
                yield chunk

        # session.say hands its text over in one chunk, where a model's reply comes
        # in many: the first chunk alone tells a brief read back from a reply.
        if first in self._verbatim:
            self._verbatim.remove(first)
            source = whole()
        else:
            source = speakable(whole())
        async for piece in source:
            yield piece


async def speakable(text: AsyncIterable[str]) -> AsyncIterable[str]:
    """A TTS text transform: drops code, file names, paths and links as the model writes.

    It runs before LiveKit's `filter_markdown`, which takes the fences off a code block
    but has the code inside spoken.
    """
    buffer = ""
    in_code = False
    at_line_start = True

    def clean(piece: str) -> str:
        nonlocal in_code, at_line_start
        spoken: list[str] = []
        for line in piece.splitlines(keepends=True):
            if at_line_start and _FENCE.match(line):
                in_code = not in_code
            elif not in_code:
                spoken.append(_speakable_line(line))
            at_line_start = line.endswith("\n")
        return "".join(spoken)

    async for chunk in text:
        buffer += chunk
        # A word, a path or a URL is cleaned only once whole, a code span once closed.
        cut = max(buffer.rfind(" "), buffer.rfind("\n")) + 1
        if cut and buffer.count("`", 0, cut) % 2 == 0:
            if piece := clean(buffer[:cut]):
                yield piece
            buffer = buffer[cut:]
    if buffer and (piece := clean(buffer)):
        yield piece


def _speakable_line(line: str) -> str:
    def code_span(span: re.Match[str]) -> str:
        code = span[2].strip()
        unspeakable = _CODE_LIKE.search(code) or _URL.fullmatch(code) or _is_path(code)
        return "" if unspeakable or _FILE_NAME.fullmatch(code) else span[0]

    line = _CODE_SPAN.sub(code_span, line)
    line = _URL.sub("", line)
    line = _PATH.sub(lambda path: "" if _is_path(path[0]) else path[0], line)
    line = _FILE_NAME.sub("", line)
    return _EMPTY_EMPHASIS.sub("", line)
