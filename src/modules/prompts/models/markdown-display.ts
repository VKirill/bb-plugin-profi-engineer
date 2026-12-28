const SAFE_MARKDOWN_HTML_TAGS = new Set([
  "a",
  "b",
  "blockquote",
  "br",
  "code",
  "del",
  "details",
  "div",
  "em",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "hr",
  "i",
  "img",
  "ins",
  "kbd",
  "li",
  "mark",
  "ol",
  "p",
  "pre",
  "s",
  "span",
  "strong",
  "sub",
  "summary",
  "sup",
  "table",
  "tbody",
  "td",
  "th",
  "thead",
  "tr",
  "u",
  "ul",
]);

const AUTOLINK_RE = /^(?:https?:\/\/\S+|mailto:\S+|[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+)$/i;
const HTML_TAG_NAME_RE = /^\/?\s*([A-Za-z][A-Za-z0-9]*)(?=[\s/>]|$)/;
const PLACEHOLDER_START_RE = /^\/?(?:[A-Za-zА-Яа-яЁё_.\-])/u;

/**
 * Escapes unknown angle-bracket prompt placeholders (e.g. `<model>`, `<file_path>`,
 * `<впиши модель...>`, `</custom_tag>`) in plain Markdown prose so CommonMark/GFM
 * HTML sanitizers never strip them, while keeping safe Markdown HTML tags
 * (`<details>`, `<summary>`, `<br>`, `<kbd>`, etc.) and autolinks intact.
 */
function escapePlaceholdersInProse(prose: string): string {
  return prose.replace(/<([^<>\r\n]+)>/g, (full, inner: string) => {
    const trimmed = inner.trim();
    if (!trimmed) return full;
    if (AUTOLINK_RE.test(trimmed)) return full;

    const tagMatch = trimmed.match(HTML_TAG_NAME_RE);
    if (tagMatch && SAFE_MARKDOWN_HTML_TAGS.has(tagMatch[1]!.toLowerCase())) {
      return full;
    }

    if (PLACEHOLDER_START_RE.test(trimmed)) {
      return `\\<${inner}>`;
    }
    return full;
  });
}

/**
 * Processes a single non-fenced Markdown line while leaving inline code spans
 * (single or multi-backtick) completely untouched.
 */
function processNonFencedLine(line: string): string {
  let out = "";
  let i = 0;
  let proseStart = 0;

  while (i < line.length) {
    if (line[i] !== "`") {
      i += 1;
      continue;
    }
    let tickCount = 1;
    while (i + tickCount < line.length && line[i + tickCount] === "`") {
      tickCount += 1;
    }
    const opener = "`".repeat(tickCount);
    let searchFrom = i + tickCount;
    let closeIdx = -1;
    while (searchFrom < line.length) {
      const candidate = line.indexOf(opener, searchFrom);
      if (candidate < 0) break;
      const beforeOk = candidate === 0 || line[candidate - 1] !== "`";
      const afterOk =
        candidate + tickCount >= line.length || line[candidate + tickCount] !== "`";
      if (beforeOk && afterOk) {
        closeIdx = candidate;
        break;
      }
      searchFrom = candidate + 1;
    }

    if (closeIdx >= 0) {
      if (i > proseStart) {
        out += escapePlaceholdersInProse(line.slice(proseStart, i));
      }
      const codeEnd = closeIdx + tickCount;
      out += line.slice(i, codeEnd);
      i = codeEnd;
      proseStart = codeEnd;
    } else {
      i += tickCount;
    }
  }

  if (proseStart < line.length) {
    out += escapePlaceholdersInProse(line.slice(proseStart));
  }
  return out;
}

/**
 * Prepares a saved prompt for Markdown display without ever mutating the stored prompt text.
 * Preserves fenced code blocks and inline code spans verbatim, and escapes unknown angle-bracket
 * placeholders outside code so they render cleanly as literal text.
 */
export function preparePromptMarkdownForDisplay(raw: string): string {
  if (!raw) return "";
  const normalized = raw.replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  const out: string[] = [];

  let activeFenceChar: "`" | "~" | null = null;
  let activeFenceLen = 0;

  for (const line of lines) {
    if (activeFenceChar !== null) {
      out.push(line);
      const closeMatch = line.match(/^\s*(?:>\s*)*(`{3,}|~{3,})\s*$/);
      if (
        closeMatch &&
        closeMatch[1]![0] === activeFenceChar &&
        closeMatch[1]!.length >= activeFenceLen
      ) {
        activeFenceChar = null;
        activeFenceLen = 0;
      }
      continue;
    }

    const openMatch = line.match(/^\s*(?:>\s*)*(`{3,}|~{3,})(.*)$/);
    if (openMatch) {
      const fence = openMatch[1]!;
      const info = openMatch[2] ?? "";
      // Per CommonMark, backtick fence info strings cannot contain backticks.
      if (fence[0] === "~" || !info.includes("`")) {
        activeFenceChar = fence[0] as "`" | "~";
        activeFenceLen = fence.length;
        out.push(line);
        continue;
      }
    }

    out.push(processNonFencedLine(line));
  }

  return out.join("\n");
}

/**
 * Returns true when a prompt should start collapsed with an expand/collapse toggle.
 */
export function isLongPromptMarkdown(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (trimmed.length > 200) return true;
  const lineCount = trimmed.split(/\r?\n/).length;
  if (lineCount > 4) return true;
  if (lineCount >= 3 && /^(?:#{1,6}\s|```|~~~|\s*[-*+]\s|\s*\d+\.\s|>|\|.+\|)/m.test(trimmed)) {
    return trimmed.length > 100;
  }
  return false;
}
