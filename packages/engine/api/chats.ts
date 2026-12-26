/**
 * Project chats (§9.3, §13.3), kept by the chat service:
 *
 * - `GET` / `POST /v1/projects/:slug/chats` lists a project's chats, newest
 *   first, and opens one; `GET`, `PATCH` and `DELETE /v1/chats/:id` read a
 *   chat with its messages, rename and delete it;
 * - `POST /v1/chats/:id/messages`, `end` and `reopen` are the person's;
 * - `POST /v1/chats/:id/replies`, with the token of the chat's current run,
 *   is the agent's answer (`board chat reply`).
 */

import { relative } from "node:path";
import {
  CHAT_MESSAGE_MAX,
  CHAT_REPLY_MAX,
  type ChatDetail,
  ChatTitleSchema,
} from "@herdr-board/core";
import { RunActionError } from "../dispatch/actions.ts";
import { ChatError } from "../dispatch/chat.ts";
import type { ChatService } from "../dispatch/chats.ts";
import { PlanError } from "../dispatch/plan.ts";
import type { StoredChat } from "../store/chats.ts";
import { ApiError, badRequest, forbidden, json, notFound } from "./errors.ts";
import type { Router } from "./router.ts";
import type { ApiContext } from "./server.ts";

const CHAT_STATUS: Record<ChatError["code"] | PlanError["code"], number> = {
  chat_open: 409,
  chat_ended: 409,
  unknown_chat: 404,
  node_unavailable: 503,
  at_capacity: 409,
  accounts_exhausted: 409,
};

export function chatRoutes(router: Router, context: ApiContext): void {
  const { store } = context;

  const service = (): ChatService => {
    if (!context.chats) throw new ApiError(503, "unavailable", "the engine can't run chats");
    return context.chats;
  };

  /** The chat; one whose file is invalid is a 409 `invalid_file` that says what is wrong (§5.6). */
  const chatOr404 = async (id: string | undefined): Promise<StoredChat> => {
    const problem = id === undefined ? undefined : await store.chats.problemOf(id);
    if (problem !== undefined) {
      const path = `${relative(store.dataDir, store.folder.chats)}/${problem.path}`;
      throw new ApiError(409, "invalid_file", `${path}: ${problem.message}; fix or remove it`, {
        path,
      });
    }
    const chat = id === undefined ? undefined : store.chats.get(id);
    if (!chat) throw notFound(`unknown chat: ${id}`, { chat: id });
    return chat;
  };

  /** The person's action on chats, once the runs left from before are reconciled (§7.8). */
  const acting = async <T>(action: () => Promise<T>): Promise<T> => {
    await context.tracker?.reconciled?.();
    try {
      return await action();
    } catch (error) {
      if (error instanceof ChatError || error instanceof PlanError) {
        throw new ApiError(CHAT_STATUS[error.code], error.code, error.message, error.details);
      }
      if (error instanceof RunActionError) {
        const status = error.code === "node_unavailable" ? 503 : 409;
        throw new ApiError(status, error.code, error.message, error.details);
      }
      throw error;
    }
  };

  router.get("/v1/projects/:slug/chats", ({ params }) => {
    const project = store.project(params.slug as string);
    if (!project) throw notFound(`unknown project: ${params.slug}`, { project: params.slug });
    const chats = service();
    return json({ chats: store.chats.list(project.slug).map((chat) => chats.view(chat)) });
  });

  router.post("/v1/projects/:slug/chats", async ({ params, request, keepOpen }) => {
    const project = store.project(params.slug as string);
    if (!project) throw notFound(`unknown project: ${params.slug}`, { project: params.slug });
    const { message } = await readObject(request);
    const text =
      message === undefined ? undefined : textOf(message, "message", CHAT_MESSAGE_MAX, "a message");
    const chats = service();
    // It answers once the run started, which may clone the project first.
    keepOpen?.();
    return json({ chat: await acting(() => chats.open(project, text)) }, 201);
  });

  router.get("/v1/chats/:id", async ({ params, url }) => {
    const after = url.searchParams.get("after") ?? "0";
    if (!/^\d{1,15}$/.test(after)) {
      throw badRequest("invalid_query", "after must be a message's seq", { after });
    }
    const chat = await chatOr404(params.id);
    const detail: ChatDetail = {
      chat: service().view(chat),
      messages: chat.messages.filter((m) => m.seq > Number(after)),
    };
    return json(detail);
  });

  router.patch("/v1/chats/:id", async ({ params, request }) => {
    const { record } = await chatOr404(params.id);
    const body = await readObject(request);
    const title = ChatTitleSchema.safeParse(body.title);
    if (!title.success) {
      const why = title.error.issues[0]?.message ?? "must be a text";
      throw badRequest("invalid_request", `a chat's title ${why}`, { field: "title" });
    }
    const chats = service();
    return json({ chat: await acting(() => chats.rename(record.id, title.data.trim())) });
  });

  router.delete("/v1/chats/:id", async ({ params }) => {
    const { record } = await chatOr404(params.id);
    const chats = service();
    await acting(() => chats.delete(record.id));
    return json({ id: record.id, deleted: true });
  });

  router.post("/v1/chats/:id/messages", async ({ params, request }) => {
    const { record } = await chatOr404(params.id);
    const body = await readObject(request);
    const text = textOf(body.text, "text", CHAT_MESSAGE_MAX, "a message");
    const chats = service();
    const chat = await acting(() => chats.send(record.id, text));
    return json({ chat: chats.view(chat), message: chat.messages.at(-1) }, 201);
  });

  router.post("/v1/chats/:id/end", async ({ params }) => {
    const { record } = await chatOr404(params.id);
    const chats = service();
    return json({ chat: await acting(() => chats.end(record.id)) });
  });

  router.post("/v1/chats/:id/reopen", async ({ params, keepOpen }) => {
    const { record } = await chatOr404(params.id);
    const chats = service();
    keepOpen?.();
    return json({ chat: await acting(() => chats.reopen(record.id)) });
  });

  router.post(
    "/v1/chats/:id/replies",
    async ({ params, request, caller }) => {
      if (caller?.type !== "run") {
        throw forbidden("only the chat's own run can reply", "run_token_required");
      }
      const { run } = caller;
      if (run.chat === undefined || run.chat !== params.id) {
        throw forbidden(`run ${run.id} may only reply in its own chat`, "run_token_refused", {
          run: run.id,
        });
      }
      await chatOr404(params.id);
      const body = await readObject(request);
      const text = textOf(body.text, "text", CHAT_REPLY_MAX, "a reply");
      const chats = service();
      const chat = await acting(() => chats.reply(run, text));
      return json({ chat: params.id, message: chat.messages.at(-1) }, 201);
    },
    { chatToken: true },
  );
}

function textOf(value: unknown, field: string, max: number, what: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw badRequest("invalid_request", `${what} needs a text`, { field });
  }
  const length = [...value].length;
  if (length > max) {
    throw badRequest(
      "message_too_long",
      `${what} holds at most ${max.toLocaleString("en")} characters; this one has ${length.toLocaleString("en")}`,
      { field, max, length },
    );
  }
  return value;
}

/** The request's JSON object; an empty body is `{}`. */
async function readObject(request: Request): Promise<Record<string, unknown>> {
  const text = await request.text();
  if (text.trim() === "") return {};
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw badRequest("invalid_json", "the request body is not valid JSON");
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw badRequest("invalid_request", "the request body must be a JSON object");
  }
  return body as Record<string, unknown>;
}
