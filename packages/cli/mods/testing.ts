/** Test helpers for the mods installer. */
import type { LayoutNode } from "./layout.ts";

/** The app manual's default window. */
export const DEFAULT_WINDOW: LayoutNode = {
  id: "root",
  type: "row",
  children: [
    {
      id: "sidebar",
      type: "column",
      children: [
        { id: "spaces", type: "block", content: { mod: "spaces" } },
        { id: "agents", type: "block", content: { mod: "agents" } },
      ],
    },
    {
      id: "work",
      type: "column",
      children: [
        { id: "tabs", type: "block", content: { mod: "tabs" } },
        { id: "main", type: "block", content: { tab: "active" } },
      ],
    },
  ],
};
