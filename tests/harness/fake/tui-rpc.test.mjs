/**
 * Фальшивый набор оснастки: двойники TUI (буфер + клавиатура) и RPC.
 *
 * Проверяет поведение самой оснастки: рендер в буфер на разных ширинах,
 * подачу клавиш, фокус/overlay, а также RPC-цикл
 * `extension_ui_request`/`extension_ui_response` и cancel.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { createTuiDouble, createTuiUiDouble } from "../drivers/tui.mjs";
import { createRpcUiDouble } from "../drivers/rpc.mjs";

test("двойник TUI рендерит компонент в буфер на разных ширинах", () => {
  const env = createTuiDouble({ width: 20, height: 10 });
  const component = {
    render(width) {
      return [`width=${width}`];
    },
    handleInput() {},
    invalidate() {},
  };
  env.tui.addChild(component);

  const lines = env.buffer();
  assert.equal(lines.length, 1);
  assert.equal(lines[0], "width=20");
});

test("двойник TUI доставляет клавиши фокусированному компоненту", () => {
  const env = createTuiDouble();
  const pressed = [];
  const component = {
    render() {
      return ["x"];
    },
    handleInput(data) {
      pressed.push(data);
    },
    invalidate() {},
  };
  env.tui.addChild(component);
  env.tui.setFocus(component);

  env.pressKey("\u001b");
  env.pressKey("j");
  assert.deepEqual(pressed, ["\u001b", "j"]);
});

test("двойник TUI: ctx.ui.custom создаёт компонент и overlay с onHandle", async () => {
  const env = createTuiDouble();
  const ui = createTuiUiDouble(env);
  const made = [];
  const pending = ui.custom(
    (tui, theme, keybindings, done) => {
      made.push({ tui, theme, keybindings, done });
      return { render: () => ["вопрос"], handleInput() {}, invalidate() {} };
    },
    { overlay: true, blocked: { kind: "question", message: "ждите" } },
  );

  assert.equal(made.length, 1);
  await Promise.resolve();
  assert.equal(env.tui.hasOverlay(), true);
  assert.deepEqual(env.buffer(), ["вопрос"]);
  assert.equal(ui.calls.find((c) => c.kind === "custom")?.options.overlay, true);

  env.lastCustom.done("результат");
  assert.equal(await pending, "результат");
});

test("двойник RPC: select порождает запрос и разрешается ответом", async () => {
  const rpc = createRpcUiDouble();
  const pending = rpc.select("Вопрос", ["1. a — b", "2. free — текст"]);
  assert.equal(rpc.pendingCount(), 1);
  assert.equal(rpc.requests[0].kind, "select");
  assert.deepEqual(rpc.requests[0].options, ["1. a — b", "2. free — текст"]);

  const resultPromise = pending.then((value) => value);
  rpc.respond("1. a — b");
  assert.equal(await resultPromise, "1. a — b");
  assert.equal(rpc.pendingCount(), 0);
  assert.deepEqual(rpc.requests[0].response, { value: "1. a — b" });
});

test("двойник RPC: cancel возвращает undefined и помечает cancelled", async () => {
  const rpc = createRpcUiDouble();
  const pending = rpc.input("Ответ", "текст");
  const resultPromise = pending.then((value) => value);
  rpc.cancel();
  assert.equal(await resultPromise, undefined);
  assert.deepEqual(rpc.requests[0].response, { cancelled: true });
});

test("двойник RPC фиксирует запрещённые custom/editor как вызовы", async () => {
  const rpc = createRpcUiDouble();
  await rpc.custom(() => ({}));
  await rpc.editor("title");
  assert.ok(rpc.calls.some((c) => c.kind === "custom"));
  assert.ok(rpc.calls.some((c) => c.kind === "editor"));
});
