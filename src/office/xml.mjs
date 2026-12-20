/**
 * Small XML and bounded-text helpers shared by DOCX/PPTX parsing and editing.
 * Only pure-JS DOM parsing/serialization is used; no system binaries.
 */
import { DOMParser, XMLSerializer } from "@xmldom/xmldom";
import { OFFICE_ERROR, OfficeError } from "./errors.mjs";
import { OFFICE_LIMITS } from "./formats.mjs";

export function parseXml(text, { label = "XML part" } = {}) {
  let document;
  try {
    const parser = new DOMParser({
      onError(level, message) {
        if (level === "fatalError" || level === "error") throw new Error(message);
      },
    });
    document = parser.parseFromString(String(text ?? ""), "application/xml");
  } catch {
    throw new OfficeError(OFFICE_ERROR.CORRUPT, `${label} is not valid XML`);
  }
  if (!document?.documentElement) {
    throw new OfficeError(OFFICE_ERROR.CORRUPT, `${label} is not valid XML`);
  }
  if (document.getElementsByTagName("parsererror").length > 0) {
    throw new OfficeError(OFFICE_ERROR.CORRUPT, `${label} is not valid XML`);
  }
  return document;
}

export function serializeXml(document) {
  const serialized = new XMLSerializer().serializeToString(document);
  return serialized.startsWith("<?xml") ? serialized : `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>${serialized}`;
}

export function localName(node) {
  if (!node) return "";
  if (typeof node.localName === "string" && node.localName) return node.localName;
  const name = String(node.nodeName ?? node.tagName ?? "");
  const index = name.lastIndexOf(":");
  return index === -1 ? name : name.slice(index + 1);
}

export function elementChildren(node) {
  const children = [];
  if (!node?.childNodes) return children;
  for (let index = 0; index < node.childNodes.length; index += 1) {
    const child = node.childNodes[index];
    if (child && child.nodeType === 1) children.push(child);
  }
  return children;
}

export function descendants(node, name, { limit = 100_000 } = {}) {
  const results = [];
  if (!node) return results;
  const stack = [];
  const startChildren = elementChildren(node);
  for (let index = startChildren.length - 1; index >= 0; index -= 1) stack.push(startChildren[index]);
  while (stack.length > 0 && results.length < limit) {
    const current = stack.pop();
    if (localName(current) === name) results.push(current);
    const children = elementChildren(current);
    for (let index = children.length - 1; index >= 0; index -= 1) stack.push(children[index]);
  }
  return results;
}

export function firstDescendant(node, name) {
  if (!node) return null;
  const stack = [];
  const startChildren = elementChildren(node);
  for (let index = startChildren.length - 1; index >= 0; index -= 1) stack.push(startChildren[index]);
  while (stack.length > 0) {
    const current = stack.pop();
    if (localName(current) === name) return current;
    const children = elementChildren(current);
    for (let index = children.length - 1; index >= 0; index -= 1) stack.push(children[index]);
  }
  return null;
}

export function elementText(node) {
  if (!node) return "";
  let text = "";
  const stack = [node];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current) continue;
    if (current.nodeType === 3 || current.nodeType === 4) {
      text += current.data ?? current.nodeValue ?? "";
      continue;
    }
    if (current.nodeType !== 1 && current !== node) continue;
    const children = current.childNodes;
    if (!children) continue;
    for (let index = children.length - 1; index >= 0; index -= 1) {
      stack.push(children[index]);
    }
  }
  return text;
}

export function attr(node, name) {
  if (!node?.attributes) return null;
  if (typeof node.getAttribute === "function") {
    const value = node.getAttribute(name);
    if (value !== null && value !== "") return value;
  }
  for (let index = 0; index < node.attributes.length; index += 1) {
    const attribute = node.attributes[index];
    if (attribute?.name === name || localName(attribute) === name) return attribute.value;
  }
  return null;
}

export function attrLocal(node, local) {
  if (!node?.attributes) return null;
  for (let index = 0; index < node.attributes.length; index += 1) {
    const attribute = node.attributes[index];
    if (localName(attribute) === local) return attribute.value;
  }
  return null;
}

/** Bounded line accumulator used by every extractor. */
export class TextBuilder {
  constructor({ maxChars = OFFICE_LIMITS.maxExtractChars, truncatedLabel = "[truncated: document content exceeds extraction limit]" } = {}) {
    this.maxChars = maxChars;
    this.truncatedLabel = truncatedLabel;
    this.parts = [];
    this.length = 0;
    this.truncated = false;
  }

  get remaining() {
    return Math.max(0, this.maxChars - this.length);
  }

  add(text) {
    if (this.truncated) return false;
    const value = String(text ?? "");
    if (value.length === 0) return true;
    if (this.length + value.length <= this.maxChars) {
      this.parts.push(value);
      this.length += value.length;
      return true;
    }
    const room = this.maxChars - this.length;
    if (room > 0) this.parts.push(value.slice(0, room));
    this.length = this.maxChars;
    this.truncated = true;
    this.parts.push(`\n${this.truncatedLabel}`);
    return false;
  }

  line(text = "") {
    return this.add(`${text}\n`);
  }

  toString() {
    return this.parts.join("");
  }
}

export function clampText(value, maxChars) {
  const text = String(value ?? "");
  if (text.length <= maxChars) return text;
  return `${text.slice(0, Math.max(0, maxChars))}…`;
}

export function escapeXmlText(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

export function normalizeNewlines(value) {
  return String(value ?? "").replace(/\r\n?/g, "\n");
}
