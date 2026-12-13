/**
 * AGT-132: restricted Markdown rendering and safe source links.
 *
 * These tests pin the browser-independent parser: emphasis/lists/code/quote
 * blocks, bare-URL and `[label](url)` links, link scheme/userinfo rejection,
 * long-URL truncation and streaming-safe incremental parsing. The React
 * renderer is a thin AST-to-element mapping verified by `typecheck`/`build`.
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  EXTERNAL_LINK_REL,
  EXTERNAL_LINK_TARGET,
  LINK_LABEL_MAX,
  blockText,
  inlineText,
  parseInline,
  parseMarkdown,
  sanitizeLinkHref,
} from "../web/src/lib/markdown.ts";

function collectLinks(blocks) {
  const hrefs = [];
  const visitInline = (nodes) => {
    for (const node of nodes) {
      if (node.type === "link") hrefs.push(node.href);
      else if (node.children) visitInline(node.children);
    }
  };
  const visitBlock = (block) => {
    if (block.type === "source") block.blocks.forEach(visitBlock);
    else if (block.type === "list") block.items.forEach(visitInline);
    else if (block.type !== "code") visitInline(block.children);
  };
  blocks.forEach(visitBlock);
  return hrefs;
}

test("AGT-132 bold and lists render from the parsed structure instead of literal markers", () => {
  const blocks = parseMarkdown("**今天（12月13日）广州天气**\n\n- 多云转晴\n- 26°C");

  assert.equal(blocks.length, 2);
  assert.equal(blocks[0].type, "paragraph");
  assert.deepEqual(blocks[0].children, [
    { type: "strong", children: [{ type: "text", value: "今天（12月13日）广州天气" }] },
  ]);
  assert.equal(blocks[1].type, "list");
  assert.equal(blocks[1].ordered, false);
  assert.deepEqual(
    blocks[1].items.map((item) => inlineText(item)),
    ["多云转晴", "26°C"],
  );
  assert.equal(blockText(blocks[1]), "多云转晴");
});

test("AGT-132 plain URLs and markdown links become anchors with new-tab opener isolation", () => {
  const blocks = parseMarkdown(
    "[中国天气](https://www.weather.com.cn/weather/101280101.shtml)\n\n" +
      "https://wttr.in/Guangzhou?format=3",
  );

  const explicit = blocks[0].children[0];
  assert.equal(explicit.type, "link");
  assert.equal(explicit.href, "https://www.weather.com.cn/weather/101280101.shtml");
  assert.equal(explicit.display, "中国天气");

  const bare = blocks[1].children[0];
  assert.equal(bare.type, "link");
  assert.equal(bare.href, "https://wttr.in/Guangzhou?format=3");
  assert.equal(bare.display, "https://wttr.in/Guangzhou?format=3");

  assert.equal(EXTERNAL_LINK_TARGET, "_blank");
  assert.equal(EXTERNAL_LINK_REL, "noopener noreferrer");
});

test("AGT-132 dangerous schemes and userinfo never become links", () => {
  const blocks = parseMarkdown(
    [
      "- javascript:alert(1)",
      "- data:text/html,<script>alert(1)</script>",
      "- file:///etc/passwd",
      "- https://user:pass@example.com/private",
      "- https://user@example.com/private",
      "- [点我](javascript:alert)",
      "- [点我](data:text/html,hello)",
      "- [点我](file:///etc/passwd)",
    ].join("\n"),
  );

  assert.deepEqual(collectLinks(blocks), []);
  const rendered = blocks[0].items.map((item) => inlineText(item)).join("\n");
  for (const unsafe of ["javascript:alert(1)", "data:text/html", "file:///etc/passwd"]) {
    assert.ok(rendered.includes(unsafe), `${unsafe} must remain visible as inert text`);
  }
});

test("AGT-132 href sanitizer allows only absolute http(s) URLs without userinfo", () => {
  for (const href of [
    "https://example.com/x",
    "http://example.com/x",
    "https://www.weather.com.cn/weather/101280101.shtml",
    "https://wttr.in/Guangzhou?format=3",
  ]) {
    assert.equal(sanitizeLinkHref(href), href);
  }
  for (const href of [
    "javascript:alert(1)",
    "data:text/html,hello",
    "file:///etc/passwd",
    "https://user@example.com/x",
    "https://user:pass@example.com/x",
    "https://@example.com/x",
    "//evil.example/x",
    "/relative/path",
    "https://example.com/a b",
    "",
  ]) {
    assert.equal(sanitizeLinkHref(href), null, `${href} must be rejected`);
  }
});

test("AGT-132 over-long link text is truncated while href keeps the full URL", () => {
  const url = `https://example.com/${"a".repeat(240)}`;
  const link = parseInline(url)[0];

  assert.equal(link.type, "link");
  assert.equal(link.href, url);
  assert.ok(link.display.length <= LINK_LABEL_MAX);
  assert.ok(link.display.endsWith("…"));
  assert.notEqual(link.display, link.href);
});

test("AGT-132 unclosed markers stay literal text and are never dropped", () => {
  const bold = parseInline("**未闭合标记");
  assert.deepEqual(bold, [{ type: "text", value: "**未闭合标记" }]);

  const code = parseInline("`未闭合代码");
  assert.deepEqual(code, [{ type: "text", value: "`未闭合代码" }]);

  const partialLink = "[未闭合](https://example.com/x";
  assert.equal(inlineText(parseInline(partialLink)), partialLink);
});

test("AGT-132 long malformed input parses without superlinear backtracking", () => {
  const size = 100_000;
  const inputs = [
    `**${"x".repeat(size)}`,
    "[".repeat(size),
    "[x](".repeat(size / 4),
    "](".repeat(size / 2),
    `https://example.com/${")".repeat(size)}`,
  ];

  const started = performance.now();
  for (const input of inputs) {
    assert.equal(inlineText(parseInline(input)), input);
  }
  const elapsed = performance.now() - started;
  assert.ok(elapsed < 1_000, `malformed input took ${elapsed.toFixed(1)}ms`);
});

test("AGT-132 fenced code, blockquote and headings are parsed as blocks", () => {
  const blocks = parseMarkdown("```js\nconst a = 1;\n```\n\n> 引用一句\n\n## 示例标题");

  assert.deepEqual(blocks[0], { type: "code", language: "js", code: "const a = 1;" });
  assert.equal(blocks[1].type, "blockquote");
  assert.equal(inlineText(blocks[1].children), "引用一句");
  assert.equal(blocks[2].type, "heading");
  assert.equal(blocks[2].level, 2);
});

test("AGT-132 the server source section is grouped for distinct rendering", () => {
  const blocks = parseMarkdown(
    "广州今天是晴天。\n\n" +
      "**来源：**\n" +
      "- https://www.weather.com.cn/weather/101280101.shtml\n" +
      "- https://wttr.in/Guangzhou?format=3",
  );

  assert.equal(blocks.length, 2);
  assert.equal(blocks[0].type, "paragraph");
  assert.equal(blocks[1].type, "source");
  assert.equal(blocks[1].blocks[0].type, "paragraph");
  assert.ok(blockText(blocks[1]).startsWith("来源："));
  assert.deepEqual(collectLinks(blocks), [
    "https://www.weather.com.cn/weather/101280101.shtml",
    "https://wttr.in/Guangzhou?format=3",
  ]);

  const noSource = parseMarkdown("来源不明的传闻不是来源小节。");
  assert.equal(noSource.length, 1);
  assert.equal(noSource[0].type, "paragraph");
});

test("AGT-132 incremental parsing never loses or duplicates streamed characters", () => {
  const full =
    "广州今天多云转晴。 " +
    "https://www.weather.com.cn/weather/101280101.shtml " +
    "https://wttr.in/Guangzhou?format=3";
  for (let end = 1; end <= full.length; end += 1) {
    const prefix = full.slice(0, end);
    assert.equal(inlineText(parseInline(prefix)), prefix);
  }
});

test("AGT-132 web rendering never injects raw HTML", () => {
  const root = new URL("../web/src/", import.meta.url);
  const files = readdirSync(fileURLToPath(root), { recursive: true })
    .map(String)
    .filter((file) => file.endsWith(".ts") || file.endsWith(".tsx"));
  assert.ok(files.length > 0);
  for (const file of files) {
    const content = readFileSync(new URL(file, root), "utf8");
    assert.ok(
      !content.includes("dangerouslySetInnerHTML"),
      `${file} must not use dangerouslySetInnerHTML`,
    );
  }
});
