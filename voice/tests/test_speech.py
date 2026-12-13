from collections.abc import AsyncIterator

import pytest

from pi_lot_voice.speech import SpeechFilter, plain_text, speakable

RELEASE_NOTES = """\
## Rust 1.96 est sorti

Points notables :

- **`async` closures** : stabilisées, on peut écrire `async || { ... }`.
- **Cargo** : `cargo publish --workspace` publie tout un workspace d'un coup.
1. Nouveau lint `clippy::needless_as_bytes`.

| Crate | Impact |
|---|---|
| tokio | aucun |
| sqlx | MSRV relevée à 1.96 |

---

> Voir [les notes de version](https://blog.rust-lang.org/2026/12/11/Rust-1.96.0.html)."""

BUG_FIX = """\
C'est corrigé : le jeton expirait dans `src/matrix/client.ts`.

```ts
const token = await refresh(client);
```

J'ai ajouté un test dans tests/client.test.ts, et ouvert https://github.com/acme/bot/pull/12."""


def test_turns_release_notes_into_sentences() -> None:
    assert plain_text(RELEASE_NOTES) == (
        "Rust 1.96 est sorti.\n\n"
        "Points notables :\n\n"
        "`async` closures : stabilisées, on peut écrire [code].\n"
        "Cargo : [code] publie tout un workspace d'un coup.\n"
        "Nouveau lint `clippy::needless_as_bytes`.\n\n"
        "Crate, Impact.\ntokio, aucun.\nsqlx, MSRV relevée à 1.96.\n\n"
        "Voir les notes de version."
    )


def test_leaves_code_out_and_keeps_paths_as_file_names() -> None:
    assert plain_text(BUG_FIX) == (
        "C'est corrigé : le jeton expirait dans `client.ts`.\n\n"
        "[code]\n\n"
        "J'ai ajouté un test dans `client.test.ts`, et ouvert github.com."
    )


def test_leaves_out_a_code_block_cut_short() -> None:
    assert plain_text("Voici le correctif :\n```diff\n-old\n+new") == "Voici le correctif :\n[code]"


def test_leaves_commands_out_but_keeps_names_in_backticks() -> None:
    assert plain_text("Lance `npx vitest run`, puis `df -h` et `git log --oneline`.") == (
        "Lance `npx vitest run`, puis [code] et [code]."
    )


@pytest.mark.parametrize(
    ("markdown", "plain"),
    [
        ("**gras**, *italique*, __gras__ et _italique_", "gras, italique, gras et italique"),
        ("~~barré~~ gardé", "gardé"),
        ("le champ `last_reply` et snake_case", "le champ `last_reply` et snake_case"),
        ("`__init__`", "`__init__`"),
        ("23 * 17 = 391", "23 * 17 = 391"),
        ("![schéma](docs/schema.png)", "schéma"),
        ("voir [la doc][1]\n[1]: https://example.org/doc", "voir la doc"),
        ("J'ai écrit `scripts/mig", "J'ai écrit scripts/mig"),
    ],
)
def test_removes_the_inline_syntax(markdown: str, plain: str) -> None:
    assert plain_text(markdown) == plain


@pytest.mark.parametrize(
    ("markdown", "plain"),
    [
        ("voir https://www.example.org/a/b?c=d.", "voir example.org."),
        ("(<https://example.org/x>)", "(example.org)"),
        ("le script scripts/migrate.ts", "le script `migrate.ts`"),
        ("dans ~/notes/todo et /etc/hosts", "dans `todo` et `hosts`"),
        ("le dossier voice/src/pi_lot_voice", "le dossier `pi_lot_voice`"),
        ("./run.sh puis ../build/", "`run.sh` puis `build`"),
    ],
)
def test_keeps_a_link_s_host_and_a_path_s_name(markdown: str, plain: str) -> None:
    assert plain_text(markdown) == plain


@pytest.mark.parametrize(
    "text", ["et/ou", "CI/CD", "Free/Bouygues/Sosh", "le 13/12/2026", "1/2", "24/7", "TCP/IP"]
)
async def test_keeps_slashes_that_are_not_paths(text: str) -> None:
    assert plain_text(text) == text
    assert await spoken(text) == text


async def stream(text: str, size: int) -> AsyncIterator[str]:
    for start in range(0, len(text), size):
        yield text[start : start + size]


async def spoken(text: str, size: int = 3) -> str:
    return "".join([piece async for piece in speakable(stream(text, size))])


@pytest.mark.parametrize("size", [1, 3, 7, 1000])
async def test_speaks_no_code_file_or_link_however_the_text_streams(size: int) -> None:
    assert await spoken(BUG_FIX, size) == (
        "C'est corrigé : le jeton expirait dans .\n\n\nJ'ai ajouté un test dans , et ouvert ."
    )


@pytest.mark.parametrize(
    ("text", "said"),
    [
        ("Lance `task deploy`, pas `rm -rf / && reboot`.", "Lance `task deploy`, pas ."),
        ("Le script `migrate.ts`, ou migrate.ts, est prêt.", "Le script , ou , est prêt."),
        ("Voir **`docs/a.md`** sur github.com.", "Voir  sur ."),
        ("Rust 1.96 sort, etc. M. Dupont valide.", "Rust 1.96 sort, etc. M. Dupont valide."),
    ],
)
async def test_speaks_words_but_no_code_or_file_names(text: str, said: str) -> None:
    assert await spoken(text) == said


async def test_streams_word_by_word() -> None:
    pieces = [piece async for piece in speakable(stream("Le script est prêt, je lance.", 4))]

    assert len(pieces) > 1
    assert "".join(pieces) == "Le script est prêt, je lance."


async def test_says_a_verbatim_text_whole_once() -> None:
    speech = SpeechFilter()
    brief = "Corrige scripts/migrate.ts et ajoute un test dans api.test.ts."

    async def said(chunks: list[str]) -> str:
        async def written() -> AsyncIterator[str]:
            for chunk in chunks:
                yield chunk

        return "".join([piece async for piece in speech(written())])

    speech.verbatim(brief)

    assert await said([brief]) == brief
    assert await said([brief]) == "Corrige  et ajoute un test dans ."
    assert await said([]) == ""
