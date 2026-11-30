/** The `## Acceptance criteria` checklist of a ticket's body (§5.2, §8). */

export interface AcceptanceCriterion {
  text: string;
  checked: boolean;
}

const HEADING = /^ {0,3}(#{1,6})[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$/;
const FENCE = /^ {0,3}(`{3,}|~{3,})/;
const ITEM = /^([ \t]*)[-*+][ \t]+\[([ xX])\][ \t]+(.*)$/;

/**
 * The checklist under the `## Acceptance criteria` heading, up to the next
 * heading of level 1 or 2. Returns `null` if the body has no such section
 * (the ticket is accepted, with a warning badge), and `[]` if the section has
 * no checklist. The heading's case doesn't matter; headings and items inside
 * fenced code blocks are ignored. Indented lines under an item continue it.
 */
export function extractAcceptanceCriteria(body: string): AcceptanceCriterion[] | null {
  let inSection = false;
  let found = false;
  let fence: string | undefined;
  let current: { criterion: AcceptanceCriterion; indent: number } | undefined;
  const criteria: AcceptanceCriterion[] = [];

  for (const rawLine of body.split("\n")) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;

    const fenceMatch = FENCE.exec(line);
    if (fence !== undefined) {
      if (fenceMatch?.[1]?.startsWith(fence)) fence = undefined;
      continue;
    }
    if (fenceMatch?.[1]) {
      fence = fenceMatch[1];
      current = undefined;
      continue;
    }

    const heading = HEADING.exec(line);
    if (heading?.[1] && heading[2] !== undefined) {
      const level = heading[1].length;
      if (inSection && level <= 2) break;
      if (!inSection && level === 2 && heading[2].toLowerCase() === "acceptance criteria") {
        inSection = true;
        found = true;
      }
      current = undefined;
      continue;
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
