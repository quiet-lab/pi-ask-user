/**
 * Фальшивый набор оснастки: двойник Extension API.
 *
 * Проверяет поведение самой оснастки (регистрация и вызов инструментов,
 * `structuredContent`, `details`, custom entries, события), а не продуктовые
 * сценарии `ask_user`.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createEventBusDouble,
  createExtensionApiDouble,
} from "../drivers/extension-api.mjs";

test("двойник Extension API регистрирует и вызывает инструмент", async () => {
  const api = createExtensionApiDouble({ mode: "print" });

  api.registerTool({
    name: "probe",
    label: "Probe",
    description: "Тестовый инструмент",
    parameters: {},
    executionMode: "sequential",
    outputSchema: {},
    async execute(toolCallId, params, signal, onUpdate) {
      onUpdate?.({ content: [{ type: "text", text: "частичный" }], details: { step: "partial" } });
      return {
        content: [{ type: "text", text: "готово" }],
        details: { ok: true },
        structuredContent: { status: "answered", answer: params.answer },
      };
    },
  });

  const { toolCallId, result } = await api.invokeTool("probe", { answer: "x" });
  assert.match(toolCallId, /^call-probe-/);
  assert.equal(result.structuredContent.status, "answered");
  assert.equal(result.structuredContent.answer, "x");
  assert.deepEqual(result.details, { ok: true });
});

test("двойник Extension API записывает custom entries через appendEntry", () => {
  const api = createExtensionApiDouble();
  api.appendEntry("ask_user.question", { question_id: "q1" });
  api.appendEntry("ask_user.answer", { question_id: "q1", answer: "a" });

  assert.equal(api.appendedEntries.length, 2);
  assert.equal(api.appendedEntries[0].customType, "ask_user.question");
  assert.deepEqual(api.appendedEntries[0].data, { question_id: "q1" });
});

test("двойник Extension API диспетчеризует события в порядке регистрации", async () => {
  const api = createExtensionApiDouble();
  const order = [];
  api.on("session_start", async () => {
    order.push("a");
  });
  api.on("session_start", async () => {
    order.push("b");
  });

  const results = await api.emit("session_start", { reason: "startup" });
  assert.deepEqual(order, ["a", "b"]);
  assert.equal(results.length, 2);
});

test("шина событий pi.events доставляет herdr:blocked", () => {
  const api = createExtensionApiDouble();
  const received = [];
  api.events.on("herdr:blocked", (payload) => received.push(payload));

  api.events.emit("herdr:blocked", { active: true, label: "полный текст" });
  assert.deepEqual(received, [{ active: true, label: "полный текст" }]);
});

test("двойник Extension API передаёт режим и cwd в контекст инструмента", async () => {
  const api = createExtensionApiDouble({ mode: "json", cwd: "/work" });
  let seen = null;
  api.registerTool({
    name: "capture",
    label: "Capture",
    description: "Захват контекста",
    parameters: {},
    async execute(_id, _params, _signal, _onUpdate, ctx) {
      seen = { mode: ctx.mode, cwd: ctx.cwd };
      return { content: [], details: {} };
    },
  });

  await api.invokeTool("capture", {});
  assert.deepEqual(seen, { mode: "json", cwd: "/work" });
});
