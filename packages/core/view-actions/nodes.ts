/** A node's agents in words (§7.4, §13.3), for the settings pages and `board doctor`. */

/** What `GET /v1/nodes` counts on a node; an older engine doesn't send the last two. */
export interface NodeAgents {
  /** The unfinished runs that count against the limits. */
  running_agents?: number | null;
  max_agents?: number | null;
  /** The agents of chats, which have a limit of their own. */
  chat_agents?: number | null;
  /** The ended runs whose terminal is still open; `null` when the terminals couldn't be listed. */
  finished_agents?: number | null;
}

/** "3 of 3 running, 1 chat, 4 finished and still open"; `null` when nothing was counted. */
export function agentsText(node: NodeAgents): string | null {
  const { running_agents: running, max_agents: max, chat_agents, finished_agents } = node;
  if (running === null || running === undefined) return null;
  const parts = [
    max === null || max === undefined ? `${running} running` : `${running} of ${max} running`,
  ];
  if (chat_agents) parts.push(`${chat_agents} ${chat_agents === 1 ? "chat" : "chats"}`);
  if (finished_agents) parts.push(`${finished_agents} finished and still open`);
  return parts.join(", ");
}
