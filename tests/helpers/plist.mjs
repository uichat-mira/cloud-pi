// Minimal, dependency-free XML/plist parser used by AGT-121 validation.
//
// It intentionally supports only the well-formed subset produced by Apple
// XML property lists (dict/array/string/integer/real/true/false/data) so the
// test does not need a third-party XML library or a platform plutil binary.

function decodeEntities(text) {
  return text
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll("&amp;", "&");
}

function tokenize(xml) {
  const tokens = [];
  let index = 0;
  while (index < xml.length) {
    const lt = xml.indexOf("<", index);
    if (lt === -1) {
      const text = xml.slice(index);
      if (text.trim()) tokens.push({ type: "text", value: decodeEntities(text) });
      break;
    }
    if (lt > index) {
      const text = xml.slice(index, lt);
      if (text.trim()) tokens.push({ type: "text", value: decodeEntities(text) });
    }
    if (xml.startsWith("<!--", lt)) {
      const end = xml.indexOf("-->", lt + 4);
      if (end === -1) throw new Error("unterminated XML comment");
      index = end + 3;
      continue;
    }
    if (xml.startsWith("<?", lt)) {
      const end = xml.indexOf("?>", lt + 2);
      if (end === -1) throw new Error("unterminated XML declaration");
      index = end + 2;
      continue;
    }
    if (xml.startsWith("<!", lt)) {
      const end = xml.indexOf(">", lt + 2);
      if (end === -1) throw new Error("unterminated XML directive");
      index = end + 1;
      continue;
    }
    const gt = xml.indexOf(">", lt + 1);
    if (gt === -1) throw new Error("unterminated XML tag");
    let body = xml.slice(lt + 1, gt).trim();
    const selfClosing = body.endsWith("/");
    if (selfClosing) body = body.slice(0, -1).trim();
    if (body.startsWith("/")) {
      tokens.push({ type: "close", name: body.slice(1).trim() });
    } else {
      const name = body.split(/\s+/, 1)[0];
      tokens.push({ type: selfClosing ? "self" : "open", name });
    }
    index = gt + 1;
  }
  return tokens;
}

function buildTree(xml) {
  const root = { name: "#root", children: [], text: "" };
  const stack = [root];
  for (const token of tokenize(xml)) {
    const parent = stack[stack.length - 1];
    if (token.type === "text") {
      parent.text += token.value;
    } else if (token.type === "self") {
      parent.children.push({ name: token.name, children: [], text: "" });
    } else if (token.type === "open") {
      const node = { name: token.name, children: [], text: "" };
      parent.children.push(node);
      stack.push(node);
    } else if (token.type === "close") {
      const node = stack.pop();
      if (!node || node.name !== token.name) {
        throw new Error(`mismatched XML close tag: </${token.name}>`);
      }
    }
  }
  if (stack.length !== 1) throw new Error("unclosed XML element");
  return root;
}

function singleElement(node, name) {
  const matches = node.children.filter((child) => child.name === name);
  if (matches.length !== 1) {
    throw new Error(`expected exactly one <${name}>, found ${matches.length}`);
  }
  return matches[0];
}

export function parsePlistValue(node) {
  switch (node.name) {
    case "dict": {
      const value = {};
      const keys = node.children.filter((child) => child.name === "key");
      if (keys.length * 2 !== node.children.length) {
        throw new Error("plist <dict> must alternate <key>/value pairs");
      }
      for (let i = 0; i < node.children.length; i += 2) {
        const key = node.children[i];
        const entry = node.children[i + 1];
        if (key.name !== "key") throw new Error("plist <dict> key expected");
        value[key.text] = parsePlistValue(entry);
      }
      return value;
    }
    case "array":
      return node.children.map(parsePlistValue);
    case "string":
      return node.text;
    case "integer":
      return Number.parseInt(node.text, 10);
    case "real":
      return Number.parseFloat(node.text);
    case "true":
      return true;
    case "false":
      return false;
    case "data":
      return node.text.replaceAll(/\s+/g, "");
    default:
      throw new Error(`unsupported plist element <${node.name}>`);
  }
}

export function parsePlist(xml) {
  const tree = buildTree(xml);
  const plist = singleElement(tree, "plist");
  if (plist.children.length !== 1) {
    throw new Error("plist must contain exactly one root value");
  }
  return parsePlistValue(plist.children[0]);
}
