/** The `## Acceptance criteria` checklist of a ticket's body (§5.2, §8). */

export interface AcceptanceCriterion {
  text: string;
  checked: boolean;
}

const HEADING = /^ {0,3}(#{1,6})[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$/;
const FENCE = /^ {0,3}(`{3,}|~{3,})/;
/** A closing fence carries no info string (CommonMark). */
const CLOSING_FENCE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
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
 * inside fenced code blocks are ignored. Indented lines under an item
 * continue it.
 */
export function extractAcceptanceCriteria(body: string): AcceptanceCriterion[] | null {
  let inSection = false;
  let found = false;
  let fence: string | undefined;
  let current: { criterion: AcceptanceCriterion; indent: number } | undefined;
  /** The lines of the paragraph just read, which an underline would make a heading. */
  let paragraph: string[] = [];
  let inList = false;
  const criteria: AcceptanceCriterion[] = [];

  for (const rawLine of body.split("\n")) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;

    if (fence !== undefined) {
      const closing = CLOSING_FENCE.exec(line)?.[1];
      if (closing && closing[0] === fence[0] && closing.length >= fence.length) fence = undefined;
      continue;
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
