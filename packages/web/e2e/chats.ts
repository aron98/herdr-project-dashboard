/**
 * Project chats (§9.3) on the e2e server: the engine's own chat service,
 * with runs that get a terminal of the fake runtime and no checkout, and a
 * test's way to act as a chat's agent, which has no run token here.
 */
import { randomBytes } from "node:crypto";
import type { DraftTicket, Project, Run } from "@herdr-board/core";
import type { FakeRuntime } from "../../../test/fake-runtime/runtime.ts";
import {
  ChatError,
  type ChatService,
  type ChatServiceOptions,
  type ChatStart,
  openChatRun,
  openChatRuns,
  type Store,
} from "../../engine/index.ts";

/** Starts chat runs as the engine does (`startChatRun`), on a bare fake terminal. */
export function chatStarter(
  store: Store,
  runtime: FakeRuntime,
  started: (run: Run) => void,
): ChatServiceOptions["starter"] {
  return {
    async chat(project: Project, start: ChatStart) {
      const open = openChatRuns(store, project.slug)[0]?.chat;
      if (open !== undefined) {
        const details = { project: project.slug, chat: open };
        throw new ChatError("chat_open", `${project.slug} has an open chat: ${open}`, details);
      }
      if ("create" in start) await store.chats.create(start.create, start.messages);
      const id = `r_${randomBytes(6).toString("hex")}`;
      const { address } = await runtime.start("self", ["fake-chat"], {
        labels: { "board.run": id },
      });
      const run = await store.writeRun({
        id,
        kind: "chat",
        project: project.slug,
        ticket: null,
        chat: "create" in start ? start.create.id : start.reopen,
        profile: "chat",
        node: "self",
        terminal: address,
        worktree: null,
        branch: null,
        state: "working",
        started_at: new Date().toISOString(),
        ended_at: null,
      });
      started(run);
      return { started: true, run, delivered: Promise.resolve() };
    },
  };
}

/** What a chat's agent does: each test says it for its own chat. */
export type ChatAct =
  /** It rests, so waiting messages are typed in. */
  | { act: "rest" }
  | { act: "work" }
  /** It asks something in its terminal. */
  | { act: "ask" }
  /** `board chat reply`. */
  | { act: "reply"; text: string }
  /** `board draft submit`. */
  | { act: "draft"; title: string; tickets: DraftTicket[] }
  /** Nothing: only what was typed into its terminal is asked for. */
  | { act: "look" };

/** Answers what was typed into the agent's terminal so far. */
export function chatHandler(store: Store, runtime: FakeRuntime, chats: ChatService) {
  return async (body: Record<string, unknown>): Promise<{ typed: string[] }> => {
    const { chat, ...rest } = body as { chat: string };
    const act = rest as ChatAct;
    const run = openChatRun(store, chat);
    if (run === undefined) throw new Error(`no open chat ${chat}`);
    const reports = async (state: string, runState: Run["state"]) => {
      const now = await store.updateRun(run.id, (current) => ({ ...current, state: runState }));
      chats.observe(now, { type: "status", state });
    };
    switch (act.act) {
      case "rest":
        // Seen at work first, so it rests from what it was given.
        await reports("working", "working");
        await reports("idle", "working");
        break;
      case "work":
        await reports("working", "working");
        break;
      case "ask":
        await reports("blocked", "blocked");
        break;
      case "reply":
        await chats.reply(run, act.text);
        break;
      case "draft": {
        const id = `d-${run.id}-${Date.now()}`;
        await store.createDraft(
          {
            id,
            project: run.project,
            run: run.id,
            chat,
            prompt: `chat: ${act.title}`,
            created: new Date().toISOString(),
            tickets: act.tickets,
          },
          "system",
        );
        await chats.drafted(run, { id, title: act.title });
        break;
      }
      case "look":
        break;
    }
    await chats.idle();
    return { typed: [...runtime.terminal(run.terminal as string).sent] };
  };
}
