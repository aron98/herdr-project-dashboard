/**
 * Draws markdown (`markdown.ts`) as Preact elements. Text is always text:
 * nothing is set as HTML, so raw HTML in a body shows as it was written.
 * If a body fails to parse or draw, it is shown as plain text instead, and
 * the rest of the page stays.
 */
import type { ComponentChildren } from "preact";
import { useMemo } from "preact/hooks";
import { Boundary } from "./boundary.tsx";
import { type Block, type Inline, parseMarkdown } from "./markdown.ts";

export function Markdown({ source, class: className }: { source: string; class?: string }) {
  const classes = className ? `markdown ${className}` : "markdown";
  return (
    <Boundary reset={source} fallback={() => <PlainText source={source} class={classes} />}>
      <Rendered source={source} class={classes} />
    </Boundary>
  );
}

function Rendered({ source, class: classes }: { source: string; class: string }) {
  const blocks = useMemo(() => parseMarkdown(source), [source]);
  return <div class={classes}>{blocks.map(block)}</div>;
}

/** A body as it was written, for when it can't be drawn as markdown. */
export function PlainText({ source, class: classes }: { source: string; class: string }) {
  return (
    <div class={`${classes} plain`} data-testid="markdown-plain">
      {source}
    </div>
  );
}

function block(b: Block, index: number): ComponentChildren {
  switch (b.type) {
    case "heading": {
      // A body's headings sit below the page's own (h1, h2).
      const level = Math.min(6, b.level + 2);
      const Tag = `h${level}` as "h3";
      return <Tag key={index}>{b.children.map(inline)}</Tag>;
    }
    case "paragraph":
      return <p key={index}>{b.children.map(inline)}</p>;
    case "plain":
      return (
        <p key={index} class="plain">
          {b.text}
        </p>
      );
    case "code":
      return (
        <pre key={index}>
          <code>{b.text}</code>
        </pre>
      );
    case "quote":
      return <blockquote key={index}>{b.blocks.map(block)}</blockquote>;
    case "rule":
      return <hr key={index} />;
    case "list": {
      const items = b.items.map((item, i) => (
        <li key={i} class={item.task === null ? undefined : "task"}>
          {item.task !== null && (
            <input type="checkbox" checked={item.task} disabled aria-label="Done" />
          )}
          {item.blocks.length === 1 && item.blocks[0]?.type === "paragraph"
            ? item.blocks[0].children.map(inline)
            : item.blocks.map(block)}
        </li>
      ));
      return b.ordered ? (
        <ol key={index} start={b.start === 1 ? undefined : b.start}>
          {items}
        </ol>
      ) : (
        <ul key={index}>{items}</ul>
      );
    }
  }
}

function inline(n: Inline, index: number): ComponentChildren {
  switch (n.type) {
    case "text":
      return n.text;
    case "code":
      return <code key={index}>{n.text}</code>;
    case "strong":
      return <strong key={index}>{n.children.map(inline)}</strong>;
    case "em":
      return <em key={index}>{n.children.map(inline)}</em>;
    case "del":
      return <del key={index}>{n.children.map(inline)}</del>;
    case "link": {
      const external = /^(https?:|mailto:)/i.test(n.href);
      return (
        <a
          key={index}
          href={n.href}
          {...(external && { target: "_blank", rel: "noopener noreferrer" })}
        >
          {n.children.map(inline)}
        </a>
      );
    }
  }
}
