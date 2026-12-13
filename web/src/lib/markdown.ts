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
const HEADING = /^\s*(#{1,6})\s+(.*?)\s*#*\s*$/;
const QUOTE = /^\s*>\s?(.*)$/;
const UNORDERED = /^\s*[-*+]\s+(.*)$/;
const ORDERED = /^\s*\d+[.)]\s+(.*)$/;
const CONTROL_OR_SPACE = /[\u0000-\u001f\u007f\s]/;

function count(value: string, char: string): number {
  let total = 0;
  for (const current of value) {
    if (current === char) total += 1;
  }
  return total;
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
  let result = value;
  for (;;) {
    const last = result.at(-1);
    if (last === undefined) return result;
    const opener = pairs[last];
    if (opener === undefined) return result;
    if (count(result, last) <= count(result, opener)) return result;
    result = result.slice(0, -1);
  }
}

function trimUrlTail(raw: string): string {
  let value = raw;
  for (;;) {
    const next = value.replace(/[.,;:!?，。；：！？、]+$/u, "");
    if (next === value) break;
    value = next;
  }
  return trimUnbalancedClosers(value);
}

function isUrlStart(source: string, index: number): boolean {
  if (!source.startsWith("http://", index) && !source.startsWith("https://", index)) return false;
  const previous = index === 0 ? "" : source[index - 1];
  return !/[A-Za-z0-9_/]/.test(previous);
}

function parseLink(source: string, start: number): { node: MarkdownInline; end: number } | null {
  const close = source.indexOf("]", start + 1);
  if (close === -1 || source[close + 1] !== "(") return null;
  const paren = source.indexOf(")", close + 2);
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
      const link = parseLink(source, index);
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
    HEADING.test(line) ||
    QUOTE.test(line) ||
    UNORDERED.test(line) ||
    ORDERED.test(line)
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

    const heading = line.match(HEADING);
    if (heading) {
      blocks.push({ type: "heading", level: heading[1].length, children: parseInline(heading[2]) });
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

    const unordered = line.match(UNORDERED);
    const ordered = unordered ? null : line.match(ORDERED);
    if (unordered || ordered) {
      const isOrdered = Boolean(ordered);
      const items: MarkdownInline[][] = [];
      while (index < lines.length) {
        const match = isOrdered ? lines[index].match(ORDERED) : lines[index].match(UNORDERED);
        if (!match) break;
        items.push(parseInline(match[1]));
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
