import { describe, expect, it } from "vitest";
import { renderMarkdown, splitMessage } from "../src/format.ts";

describe("renderMarkdown", () => {
  it("renders inline formatting", () => {
    expect(renderMarkdown("**bold** and `code`")).toBe(
      "<p><strong>bold</strong> and <code>code</code></p>",
    );
  });

  it("keeps the language of a fenced code block", () => {
    expect(renderMarkdown("```ts\nconst a = 1;\n```")).toBe(
      '<pre><code class="language-ts">const a = 1;\n</code></pre>',
    );
  });

  it("turns single newlines into line breaks, as a chat message reads", () => {
    expect(renderMarkdown("one\ntwo")).toBe("<p>one<br>two</p>");
  });
});

describe("splitMessage", () => {
  it("keeps a short message whole", () => {
    expect(splitMessage("hello", 10)).toEqual(["hello"]);
  });

  it("cuts long messages at a newline when it can", () => {
    expect(splitMessage("aaaa\nbbbb\ncc", 10)).toEqual(["aaaa\nbbbb", "cc"]);
  });

  it("cuts a line without newline at the limit", () => {
    expect(splitMessage("abcdefghij", 4)).toEqual(["abcd", "efgh", "ij"]);
  });

  it("closes a code block cut in two and reopens it with its language", () => {
    const text = "intro\n```ts\nconst a = 1;\nconst b = 2;\n```\noutro";
    expect(splitMessage(text, 25)).toEqual([
      "intro\n```ts\nconst a = 1;\n```",
      "```ts\nconst b = 2;\n```\noutro",
    ]);
  });

  it("leaves chunks alone when their code blocks are complete", () => {
    const text = `\`\`\`\na\n\`\`\`\n${"b".repeat(20)}`;
    expect(splitMessage(text, 12)).toEqual([
      "```\na\n```",
      "b".repeat(12),
      "b".repeat(8),
    ]);
  });

  it("keeps a code block open across more than two chunks", () => {
    expect(splitMessage("~~~py\naaaa\nbbbb\ncccc\ndddd\n~~~", 10)).toEqual([
      "~~~py\naaaa\n~~~",
      "~~~py\nbbbb\ncccc\n~~~",
      "~~~py\ndddd\n~~~",
    ]);
  });

  it("drops a chunk that would only hold the closing fence", () => {
    expect(splitMessage("```\naaaa\nbbbb\n```", 13)).toEqual([
      "```\naaaa\nbbbb\n```",
    ]);
  });

  it("moves an opening fence on a chunk's last line to the next chunk", () => {
    expect(splitMessage("hello\n```js\nx()\n```", 10)).toEqual([
      "hello",
      "```js\nx()\n```",
    ]);
  });
});
