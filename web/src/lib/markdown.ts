/**
 * Restricted Markdown for assistant answers (AGT-132).
 *
 * The parser is deliberately small and emits a plain AST; the React renderer
 * builds elements from that AST and never injects HTML. Link targets are
 * validated here, before they can reach an anchor, so an unsafe URL cannot be
 * turned into a clickable element by the renderer.
 */

export type MarkdownInline =
  | { type: "text"; value: string }
  | { type: "strong"; children: MarkdownInline[] }
  | { type: "em"; children: MarkdownInline[] }
  | { type: "code"; value: string }
  | { type: "link"; href: string; label: string; display: string };

export type MarkdownBlock =
  | { type: "paragraph"; children: MarkdownInline[] }
  | { type: "heading"; level: number; children: MarkdownInline[] }
  | { type: "list"; ordered: boolean; items: MarkdownInline[][] }
  | { type: "blockquote"; children: MarkdownInline[] }
  | { type: "code"; language: string | null; code: string }
  | { type: "source"; blocks: MarkdownBlock[] };

/** Anchors always open in a new tab without leaking window.opener. */
export const EXTERNAL_LINK_TARGET = "_blank";
export const EXTERNAL_LINK_REL = "noopener noreferrer";

/** Long link text is truncated for display; `href` keeps the full URL. */
export const LINK_LABEL_MAX = 80;

const ALLOWED_PROTOCOLS = new Set(["http:", "https:"]);
const FENCE_START = /^\s*```(.*)$/;
const FENCE_END = /^\s*```\s*$/;
const QUOTE = /^\s*>\s?(.*)$/;
const CONTROL_OR_SPACE = /[\u0000-\u001f\u007f\s]/;
const URL_TAIL_PUNCTUATION = new Set([".", ",", ";", ":", "!", "?", "，", "。", "；", "：", "！", "？", "、"]);

function isWhitespace(char: string | undefined): boolean {
  if (char === undefined) return false;
  if (char === " " || char === "\t" || char === "\n" || char === "\r" || char === "\f" || char === "\v") {
    return true;
  }
  if (char === "\u00a0" || char === "\ufeff" || char === "\u1680") return true;
  const code = char.charCodeAt(0);
  return (
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000
  );
}

function isDigit(char: string | undefined): boolean {
  return char !== undefined && char >= "0" && char <= "9";
}

function skipWhitespace(value: string, from: number): number {
  let index = from;
  while (index < value.length && isWhitespace(value[index])) index += 1;
  return index;
}

/** Match an ATX heading with a linear scan (no backtracking regex). */
function matchHeading(line: string): { level: number; text: string } | null {
  const start = skipWhitespace(line, 0);
  let index = start;
  while (index < line.length && line[index] === "#") index += 1;
  const level = index - start;
  if (level < 1 || level > 6) return null;
  if (!isWhitespace(line[index])) return null;

  index = skipWhitespace(line, index);
  let end = line.length;
  while (end > index && isWhitespace(line[end - 1])) end -= 1;
  while (end > index && line[end - 1] === "#") end -= 1;
  while (end > index && isWhitespace(line[end - 1])) end -= 1;
  return { level, text: line.slice(index, end) };
}

/** Match an unordered list item with a linear scan. */
function matchUnordered(line: string): string | null {
  let index = skipWhitespace(line, 0);
  const marker = line[index];
  if (marker !== "-" && marker !== "*" && marker !== "+") return null;
  index += 1;
  if (!isWhitespace(line[index])) return null;
  return line.slice(skipWhitespace(line, index));
}

/** Match an ordered list item with a linear scan. */
function matchOrdered(line: string): string | null {
  let index = skipWhitespace(line, 0);
  const start = index;
  while (isDigit(line[index])) index += 1;
  if (index === start) return null;
  const delimiter = line[index];
  if (delimiter !== "." && delimiter !== ")") return null;
  index += 1;
  if (!isWhitespace(line[index])) return null;
  return line.slice(skipWhitespace(line, index));
}

/**
 * Return the URL to use for an anchor, or `null` when the value must stay
 * plain text. Only absolute `http:`/`https:` URLs without userinfo are allowed.
 */
export function sanitizeLinkHref(raw: string): string | null {
  const value = raw.trim();
  if (value === "" || CONTROL_OR_SPACE.test(value)) return null;
  const schemeEnd = value.indexOf("://");
  if (schemeEnd === -1) return null;
  const authority = value.slice(schemeEnd + 3).split(/[/?#]/, 1)[0] ?? "";
  if (authority === "" || authority.includes("@")) return null;

  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return null;
  }
  if (!ALLOWED_PROTOCOLS.has(parsed.protocol)) return null;
  if (parsed.username !== "" || parsed.password !== "") return null;
  return value;
}

/** Truncate visible link text while callers keep the original href. */
export function truncateLinkLabel(label: string, max = LINK_LABEL_MAX): string {
  if (label.length <= max) return label;
  return `${label.slice(0, Math.max(1, max - 1))}…`;
}

function trimUnbalancedClosers(value: string): string {
  const pairs: Record<string, string> = {
    ")": "(",
    "]": "[",
    "）": "（",
    "】": "【",
    "」": "「",
    "»": "«",
  };
  const counts = new Map<string, number>();
  for (const char of value) counts.set(char, (counts.get(char) ?? 0) + 1);

  let end = value.length;
  while (end > 0) {
    const last = value[end - 1];
    const opener = pairs[last];
    if (opener === undefined) break;
    const closers = counts.get(last) ?? 0;
    const openers = counts.get(opener) ?? 0;
    if (closers <= openers) break;
    counts.set(last, closers - 1);
    end -= 1;
  }
  return end === value.length ? value : value.slice(0, end);
}

function trimUrlTail(raw: string): string {
  let end = raw.length;
  while (end > 0 && URL_TAIL_PUNCTUATION.has(raw[end - 1])) end -= 1;
  return trimUnbalancedClosers(raw.slice(0, end));
}

function isUrlStart(source: string, index: number): boolean {
  if (!source.startsWith("http://", index) && !source.startsWith("https://", index)) return false;
  const previous = index === 0 ? "" : source[index - 1];
  return !/[A-Za-z0-9_/]/.test(previous);
}

/**
 * Return a monotonic cursor for `char`. Each successful lookup jumps forward,
 * so repeated failed link attempts cannot rescan the whole input quadratically.
 */
function createNextIndexFinder(source: string, char: string): (from: number) => number {
  let scannedFrom = -1;
  let result = -2;
  return (from: number): number => {
    if (result === -1 && from >= scannedFrom) return -1;
    if (result >= from) return result;
    scannedFrom = from;
    result = source.indexOf(char, from);
    return result;
  };
}

function parseLink(
  source: string,
  start: number,
  findCloseBracket: (from: number) => number,
  findCloseParen: (from: number) => number,
): { node: MarkdownInline; end: number } | null {
  const close = findCloseBracket(start + 1);
  if (close === -1 || source[close + 1] !== "(") return null;
  const paren = findCloseParen(close + 2);
  if (paren === -1) return null;

  const label = source.slice(start + 1, close);
  const rawUrl = source.slice(close + 2, paren);
  const href = sanitizeLinkHref(rawUrl);
  if (href === null) {
    return { node: { type: "text", value: source.slice(start, paren + 1) }, end: paren + 1 };
  }
  const visible = label.trim() === "" ? rawUrl.trim() : label;
  return {
    node: { type: "link", href, label: visible, display: truncateLinkLabel(visible) },
    end: paren + 1,
  };
}

/** Parse inline emphasis, code spans, explicit links and bare `http(s)` URLs. */
export function parseInline(source: string): MarkdownInline[] {
  const nodes: MarkdownInline[] = [];
  const findCloseBracket = createNextIndexFinder(source, "]");
  const findCloseParen = createNextIndexFinder(source, ")");
  let text = "";
  let index = 0;

  const flush = () => {
    if (text !== "") {
      nodes.push({ type: "text", value: text });
      text = "";
    }
  };

  while (index < source.length) {
    if (source[index] === "`") {
      const end = source.indexOf("`", index + 1);
      const value = end === -1 ? "" : source.slice(index + 1, end);
      if (end !== -1 && !value.includes("\n")) {
        flush();
        nodes.push({ type: "code", value });
        index = end + 1;
        continue;
      }
    }

    if (source.startsWith("**", index)) {
      const end = source.indexOf("**", index + 2);
      if (end !== -1 && end > index + 2) {
        flush();
        nodes.push({ type: "strong", children: parseInline(source.slice(index + 2, end)) });
        index = end + 2;
        continue;
      }
    }

    if (source[index] === "*" && source[index + 1] !== "*") {
      const end = source.indexOf("*", index + 1);
      if (end !== -1 && end > index + 1) {
        flush();
        nodes.push({ type: "em", children: parseInline(source.slice(index + 1, end)) });
        index = end + 1;
        continue;
      }
    }

    if (source[index] === "[") {
      const link = parseLink(source, index, findCloseBracket, findCloseParen);
      if (link) {
        flush();
        nodes.push(link.node);
        index = link.end;
        continue;
      }
    }

    if (isUrlStart(source, index)) {
      let end = index;
      while (end < source.length && !/[\s<>"'`]/.test(source[end])) end += 1;
      const raw = trimUrlTail(source.slice(index, end));
      const href = sanitizeLinkHref(raw);
      if (href !== null) {
        flush();
        nodes.push({ type: "link", href, label: raw, display: truncateLinkLabel(raw) });
        index += raw.length;
        continue;
      }
    }

    text += source[index];
    index += 1;
  }

  flush();
  return nodes;
}

function isBlockStart(line: string): boolean {
  return (
    FENCE_START.test(line) ||
    QUOTE.test(line) ||
    matchHeading(line) !== null ||
    matchUnordered(line) !== null ||
    matchOrdered(line) !== null
  );
}

function parseBlocks(input: string): MarkdownBlock[] {
  const lines = input.replace(/\r\n?/g, "\n").split("\n");
  const blocks: MarkdownBlock[] = [];
  let index = 0;

  while (index < lines.length) {
    const line = lines[index];
    if (line.trim() === "") {
      index += 1;
      continue;
    }

    const fence = line.match(FENCE_START);
    if (fence) {
      const language = fence[1].trim().split(/\s+/)[0] || null;
      const body: string[] = [];
      index += 1;
      while (index < lines.length && !FENCE_END.test(lines[index])) {
        body.push(lines[index]);
        index += 1;
      }
      if (index < lines.length) index += 1;
      blocks.push({ type: "code", language, code: body.join("\n") });
      continue;
    }

    const heading = matchHeading(line);
    if (heading) {
      blocks.push({ type: "heading", level: heading.level, children: parseInline(heading.text) });
      index += 1;
      continue;
    }

    if (QUOTE.test(line)) {
      const parts: string[] = [];
      while (index < lines.length) {
        const match = lines[index].match(QUOTE);
        if (!match) break;
        parts.push(match[1]);
        index += 1;
      }
      blocks.push({ type: "blockquote", children: parseInline(parts.join("\n")) });
      continue;
    }

    const unordered = matchUnordered(line);
    const ordered = unordered === null ? matchOrdered(line) : null;
    if (unordered !== null || ordered !== null) {
      const isOrdered = ordered !== null;
      const items: MarkdownInline[][] = [];
      while (index < lines.length) {
        const match = isOrdered ? matchOrdered(lines[index]) : matchUnordered(lines[index]);
        if (match === null) break;
        items.push(parseInline(match));
        index += 1;
      }
      blocks.push({ type: "list", ordered: isOrdered, items });
      continue;
    }

    const paragraphs: string[] = [];
    while (index < lines.length && lines[index].trim() !== "" && !isBlockStart(lines[index])) {
      paragraphs.push(lines[index]);
      index += 1;
    }
    if (paragraphs.length === 0) {
      index += 1;
      continue;
    }
    blocks.push({ type: "paragraph", children: parseInline(paragraphs.join("\n")) });
  }

  return blocks;
}

/** Flatten inline nodes back to their visible text (used for section matching). */
export function inlineText(nodes: MarkdownInline[]): string {
  return nodes
    .map((node) => {
      switch (node.type) {
        case "text":
        case "code":
          return node.value;
        case "link":
          return node.label;
        default:
          return inlineText(node.children);
      }
    })
    .join("");
}

export function blockText(block: MarkdownBlock): string {
  switch (block.type) {
    case "paragraph":
    case "heading":
    case "blockquote":
      return inlineText(block.children);
    case "list":
      return block.items.length > 0 ? inlineText(block.items[0]) : "";
    case "code":
      return block.code;
    case "source":
      return block.blocks.map(blockText).join("\n");
  }
}

function isSourceStart(block: MarkdownBlock): boolean {
  if (block.type === "source") return false;
  const text = blockText(block).trim();
  if (block.type === "heading") return /^来源/.test(text);
  return /^来源\s*[：:]/u.test(text);
}

/**
 * Parse a message body. Blocks from the first "来源" section to the end are
 * grouped so the renderer can give the server-agreed evidence list a distinct
 * visual treatment.
 */
export function parseMarkdown(input: string): MarkdownBlock[] {
  const blocks = parseBlocks(input);
  const sourceIndex = blocks.findIndex(isSourceStart);
  if (sourceIndex === -1) return blocks;
  return [
    ...blocks.slice(0, sourceIndex),
    { type: "source", blocks: blocks.slice(sourceIndex) },
  ];
}
