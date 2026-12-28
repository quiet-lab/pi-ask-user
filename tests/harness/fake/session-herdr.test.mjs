/**
 * Фальшивый набор оснастки: двойник сессии (ветви, JSONL, context-хук) и
 * двойники Herdr.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  applyContextHook,
  assistantMessageWithToolCall,
  createSessionDouble,
  fromSessionJsonl,
  toSessionJsonl,
} from "../drivers/session.mjs";
import {
  createEffectiveStateChangeDouble,
  createHerdrSocketDouble,
  createHookAuthorityDouble,
  createNotificationBufferDouble,
  createRenderBufferDouble,
} from "../drivers/herdr.mjs";

test("двойник сессии строит ветвь от листа к корню", () => {
  const session = createSessionDouble();
  const root = session.appendCustomEntry("ask_user.question", { question_id: "q1" });
  const child = session.appendCustomEntry("ask_user.answer", { question_id: "q1" });

  const branch = session.getBranch();
  assert.equal(branch.length, 2);
  assert.equal(branch[0].id, root.id);
  assert.equal(branch[1].id, child.id);
  assert.deepEqual(session.customEntries("ask_user.question"), [{ ...root }]);
});

test("двойник сессии: ветвление возвращает другую ветвь", () => {
  const session = createSessionDouble();
  const root = session.appendCustomEntry("ask_user.question", { question_id: "q1" });
  session.appendCustomEntry("ask_user.answer", { question_id: "q1" });

  session.branch(root.id);
  const branch = session.getBranch();
  assert.equal(branch.length, 1);
  assert.equal(branch[0].id, root.id);
});

test("двойник сессии: session JSONL round-trip", () => {
  const session = createSessionDouble({ sessionFile: "/tmp/session.jsonl", sessionId: "s-1" });
  session.appendCustomEntry("ask_user.question", { question_id: "q1" });
  const text = toSessionJsonl(session);
  const parsed = fromSessionJsonl(text);
  assert.equal(parsed.header.id, "s-1");
  assert.equal(parsed.entries.length, 1);
  assert.equal(parsed.entries[0].customType, "ask_user.question");
});

test("двойник context-хука возвращает { messages } и не правит на месте", async () => {
  const original = [assistantMessageWithToolCall({ id: "call-1", name: "ask_user", arguments: { question_id: "q1" } })];
  const messages = structuredClone(original);
  const handler = async (event) => {
    const next = [...event.messages];
    next.push({ role: "toolResult", toolCallId: "call-1", toolName: "ask_user", content: [{ type: "text", text: "ok" }], isError: false, timestamp: Date.now() });
    return { messages: next };
  };

  const result = await applyContextHook([handler], messages);
  assert.equal(result.messages.length, 2);
  assert.equal(original.length, 1, "исходный список не изменён");
});

test("двойники Herdr: HookAuthority, state change, сокет, уведомления, render buffer", () => {
  const hook = createHookAuthorityDouble({ message: "полный вопрос" });
  assert.deepEqual(hook, { source: "herdr:pi", message: "полный вопрос" });

  const change = createEffectiveStateChangeDouble({ source: "herdr:pi", message: "новый", state: "blocked", previous: "blocked" });
  assert.equal(change.message_only, true);

  const socket = createHerdrSocketDouble();
  const got = [];
  socket.on("agent_notification", (payload) => got.push(payload));
  socket.dispatch("agent_notification", { pane: "p1" });
  socket.send({ pane: "p1" });
  assert.deepEqual(got, [{ pane: "p1" }]);
  assert.deepEqual(socket.sent, [{ pane: "p1" }]);

  const notifications = createNotificationBufferDouble();
  notifications.add({ pane: "p1", body: "a" });
  notifications.replaceByPane({ pane: "p1", body: "b" });
  assert.equal(notifications.notifications.length, 1);
  assert.equal(notifications.notifications[0].body, "b");

  const render = createRenderBufferDouble({ width: 10, height: 2 });
  const frame = render.render("первый второй третий четвёртый", {});
  assert.ok(frame.overflowLines > 0);
});
