/**
 * Minimal XML parser for AWS Query-protocol responses (zero dependencies).
 * Builds a simple element tree: { tag, text, children } with local tag names
 * (namespace prefixes stripped). Handles declarations, comments, CDATA,
 * self-closing tags and standard entities. Attributes are ignored, which
 * is sufficient for AWS service responses.
 */
export interface XmlNode {
  tag: string;
  text: string;
  children: XmlNode[];
}

function decodeEntities(s: string): string {
  return s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_m, dec) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&amp;/g, "&");
}

function localName(rawTag: string): string {
  const idx = rawTag.indexOf(":");
  return idx >= 0 ? rawTag.slice(idx + 1) : rawTag;
}

export function parseXml(xml: string): XmlNode {
  const root: XmlNode = { tag: "#document", text: "", children: [] };
  const stack: XmlNode[] = [root];
  let i = 0;
  const n = xml.length;

  while (i < n) {
    const lt = xml.indexOf("<", i);
    if (lt === -1) {
      stack[stack.length - 1].text += decodeEntities(xml.slice(i));
      break;
    }
    if (lt > i) {
      stack[stack.length - 1].text += decodeEntities(xml.slice(i, lt));
    }
    if (xml.startsWith("<![CDATA[", lt)) {
      const end = xml.indexOf("]]>", lt + 9);
      const contentEnd = end === -1 ? n : end;
      stack[stack.length - 1].text += xml.slice(lt + 9, contentEnd);
      i = end === -1 ? n : end + 3;
      continue;
    }
    // Find closing '>' respecting quoted attribute values.
    let gt = lt + 1;
    let quote = "";
    while (gt < n) {
      const ch = xml[gt];
      if (quote) {
        if (ch === quote) quote = "";
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === ">") {
        break;
      }
      gt++;
    }
    const inside = xml.slice(lt + 1, gt);
    i = gt + 1;

    if (inside.startsWith("?") || inside.startsWith("!")) {
      // XML declaration, comment, DOCTYPE, or CDATA.
      if (inside.startsWith("![CDATA[")) {
        const content = inside.slice("![CDATA[".length, inside.endsWith("]]") ? -2 : undefined);
        stack[stack.length - 1].text += content;
      }
      continue;
    }
    if (inside.startsWith("/")) {
      if (stack.length > 1) stack.pop();
      continue;
    }
    const selfClosing = inside.endsWith("/");
    const nameMatch = inside.trim().match(/^([A-Za-z_][\w:.-]*)/);
    if (!nameMatch) continue;
    const node: XmlNode = { tag: localName(nameMatch[1]), text: "", children: [] };
    stack[stack.length - 1].children.push(node);
    if (!selfClosing) stack.push(node);
  }
  return root;
}

export function child(node: XmlNode | undefined, name: string): XmlNode | undefined {
  return node?.children.find((c) => c.tag === name);
}

export function children(node: XmlNode | undefined, name: string): XmlNode[] {
  return node?.children.filter((c) => c.tag === name) || [];
}

export function childText(node: XmlNode | undefined, name: string): string | undefined {
  const c = child(node, name);
  if (!c) return undefined;
  const t = c.text.trim();
  return t === "" ? undefined : t;
}

/** Find a node by a path of tag names from the given node. */
export function findPath(node: XmlNode, ...names: string[]): XmlNode | undefined {
  let cur: XmlNode | undefined = node;
  for (const name of names) {
    cur = child(cur, name);
    if (!cur) return undefined;
  }
  return cur;
}
