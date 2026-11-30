/** The `## Acceptance criteria` checklist of a ticket's body (§5.2, §8). */

export interface AcceptanceCriterion {
  text: string;
  checked: boolean;
}

const HEADING = /^ {0,3}(#{1,6})[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$/;
/** Any indent, so a fence nested under a list item counts too. */
const FENCE = /^[ \t]*(`{3,}|~{3,})/;
/** A closing fence carries no info string (CommonMark). */
const CLOSING_FENCE = /^[ \t]*(`{3,}|~{3,})[ \t]*$/;
const SETEXT_UNDERLINE = /^ {0,3}(=+|-+)[ \t]*$/;
const LIST_ITEM = /^[ \t]*([-*+]|[0-9]{1,9}[.)])([ \t]|$)/;
const ITEM = /^([ \t]*)[-*+][ \t]+\[([ xX])\][ \t]+(.*)$/;

/**
 * The checklist under the `## Acceptance criteria` heading, up to the next
 * heading of level 1 or 2. Returns `null` if the body has no such section
 * (the ticket is accepted, with a warning badge), and `[]` if the section has
 * no checklist. The heading's case doesn't matter, and it may be written in
 * either style (`## Title`, or `Title` underlined with `---`); setext headings
 * (`===` or `---` under a paragraph) end the section too. Headings and items
 * inside fenced code blocks (also when nested under a list item) and inside
 * `<!-- … -->` comments are ignored. Indented lines under an item continue
 * it. Indented code blocks are not recognised: a line indented under an item
 * is read as part of that item.
 */
export function extractAcceptanceCriteria(body: string): AcceptanceCriterion[] | null {
  let inSection = false;
  let found = false;
  let fence: string | undefined;
  let current: { criterion: AcceptanceCriterion; indent: number } | undefined;
  /** The lines of the paragraph just read, which an underline would make a heading. */
  let paragraph: string[] = [];
  let inList = false;
  let inComment = false;
  const criteria: AcceptanceCriterion[] = [];

  for (const rawLine of body.split("\n")) {
    let line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;

    if (fence !== undefined) {
      const closing = CLOSING_FENCE.exec(line)?.[1];
      if (closing && closing[0] === fence[0] && closing.length >= fence.length) fence = undefined;
      continue;
    }
    if (inComment) {
      const end = line.indexOf("-->");
      if (end === -1) continue;
      line = line.slice(end + 3);
      inComment = false;
    }
    for (;;) {
      // `<!--` inside an inline code span is text, not a comment.
      const masked = maskCodeSpans(line);
      const start = masked.indexOf("<!--");
      if (start === -1) break;
      const end = masked.indexOf("-->", start + 4);
      if (end === -1) {
        line = line.slice(0, start);
        inComment = true;
        break;
      }
      line = line.slice(0, start) + line.slice(end + 3);
    }
    const opening = FENCE.exec(line)?.[1];
    if (opening) {
      fence = opening;
      current = undefined;
      paragraph = [];
      continue;
    }

    const atx = HEADING.exec(line);
    const setext = paragraph.length > 0 ? SETEXT_UNDERLINE.exec(line) : null;
    const heading =
      atx?.[1] && atx[2] !== undefined
        ? { level: atx[1].length, text: atx[2] }
        : setext?.[1]
          ? { level: setext[1].startsWith("=") ? 1 : 2, text: paragraph.join(" ") }
          : undefined;
    if (heading) {
      if (inSection && heading.level <= 2) break;
      if (
        !inSection &&
        heading.level === 2 &&
        heading.text.trim().toLowerCase() === "acceptance criteria"
      ) {
        inSection = true;
        found = true;
      }
      current = undefined;
      paragraph = [];
      inList = false;
      continue;
    }

    if (line.trim() === "") {
      inList = false;
      paragraph = [];
    } else if (LIST_ITEM.test(line)) {
      inList = true;
      paragraph = [];
    } else if (!inList && !current) {
      paragraph.push(line.trim());
    }
    if (!inSection) continue;

    const item = ITEM.exec(line);
    if (item && item[1] !== undefined && item[2] !== undefined && item[3] !== undefined) {
      const text = item[3].trim();
      if (text === "") {
        current = undefined;
        continue;
      }
      const criterion = { text, checked: item[2] !== " " };
      criteria.push(criterion);
      current = { criterion, indent: item[1].length };
      continue;
    }

    const indent = line.length - line.trimStart().length;
    if (current && line.trim() !== "" && indent > current.indent) {
      current.criterion.text += ` ${line.trim()}`;
    } else {
      current = undefined;
    }
  }
  return found ? criteria : null;
}

/** Blanks out the text inside inline code spans (`` `like this` ``), keeping positions. */
function maskCodeSpans(line: string): string {
  let out = "";
  let i = 0;
  while (i < line.length) {
    if (line[i] !== "`") {
      out += line[i];
      i++;
      continue;
    }
    const runEnd = backtickRunEnd(line, i);
    const run = runEnd - i;
    let close = -1;
    for (let k = runEnd; k < line.length; ) {
      if (line[k] !== "`") {
        k++;
        continue;
      }
      const end = backtickRunEnd(line, k);
      if (end - k === run) {
        close = k;
        break;
      }
      k = end;
    }
    if (close === -1) {
      out += line.slice(i, runEnd);
      i = runEnd;
      continue;
    }
    out += line.slice(i, runEnd) + " ".repeat(close - runEnd) + line.slice(close, close + run);
    i = close + run;
  }
  return out;
}

function backtickRunEnd(line: string, start: number): number {
  let end = start;
  while (line[end] === "`") end++;
  return end;
}
