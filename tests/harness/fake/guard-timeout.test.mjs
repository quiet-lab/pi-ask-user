/**
 * §12.1 п. 2 — `[X-04]`: подменённые глобальные `setTimeout`/`setInterval`,
 * молчащий mock Herdr на настоящем Unix-сокете, поведение по socket-timeout,
 * отложенный `release` и его повтор на событиях жизненного цикла.
 *
 * Ожидания — по событиям (монтирование overlay, получение RPC моком), а не по
 * фиксированным снам; `until` используется только как страховка от зависания.
 */

import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { installClockDoubles } from "../drivers/clocks.mjs";
import { startGuardMock } from "../drivers/herdr-guard.mjs";
import {
  assertNoWideRelease,
  createGuardRig,
  createSession,
  settle,
  until,
  validParams,
  withEnv,
} from "../drivers/guard-rig.mjs";

const PANE = "%1";

function tempDir(prefix = "pi-ask-user-guard-timeout-") {
  return mkdtempSync(join(tmpdir(), prefix));
}

async function withMock(fn) {
  const mock = await startGuardMock({ paneId: PANE });
  try {
    return await fn(mock);
  } finally {
    // Ошибка пакета не должна проходить зелёной: ни один release не снимает
    // сразу все вопросы панели.
    assertNoWideRelease(mock);
    await mock.close();
  }
}

function herdrEnv(stateDir, mock) {
  return {
    PI_ASK_USER_STATE_DIR: stateDir,
    HERDR_ENV: "1",
    HERDR_SOCKET_PATH: mock.socketPath,
    HERDR_PANE_ID: PANE,
  };
}

test("X-04 (п.2): молчащий сокет — LegacyHandle по socket-timeout, ноль глобальных таймеров", async () => {
  await withMock(async (mock) => {
    mock.controls.silent = true;
    const clocks = installClockDoubles();
    try {
      const stateDir = tempDir();
      const cwd = tempDir("cwd-");
      await withEnv(herdrEnv(stateDir, mock), async () => {
        const rig = createGuardRig({ mock, stateDir, cwd, session: createSession(cwd) });
        const invoke = rig.api.invokeTool("ask_user", validParams());
        // Диалог открывается событием монтирования overlay, а не по сну.
        await until(() => rig.env.overlays.length === 1, "overlay после socket-timeout", 5000);
        assert.match(rig.statusText(), /без изоляции Herdr/, "LegacyHandle при потерянном ответе acquire");
        assert.equal(mock.count("pane.input_guard.acquire"), 1, "ровно один acquire без повторов");
        assert.equal(mock.count("pane.input_guard.release"), 0, "ошибка acquire не компенсируется release");
        assert.equal(rig.customCalls.length, 1, "ровно один ctx.ui.custom");
        assert.equal(clocks.count(), 0, "ни одного глобального setTimeout/setInterval");

        rig.env.pressKey("\r");
        const { result } = await invoke;
        assert.equal(result.structuredContent.status, "answered");
        // Финализатор не держит диалог: release уходит в фон и упирается в
        // socket-timeout, запись попадает в pendingReleases.
        await until(() => mock.count("pane.input_guard.release") >= 1, "фоновый release");
        await settle(40);
        assert.equal(rig.customCalls[0].done.length, 1, "ровно один done()");
        assert.equal(clocks.count(), 0, "релиз и повторы не используют глобальные таймеры");
      });
    } finally {
      clocks.restore();
    }
  });
});

test("X-04 (п.2): ошибка release ставит запись с токеном попытки и повторяется на turn_start/agent_end", async () => {
  await withMock(async (mock) => {
    const clocks = installClockDoubles();
    try {
      const stateDir = tempDir();
      const cwd = tempDir("cwd-");
      await withEnv(herdrEnv(stateDir, mock), async () => {
        const rig = createGuardRig({ mock, stateDir, cwd, session: createSession(cwd) });
        const invoke = rig.api.invokeTool("ask_user", validParams());
        await until(() => rig.env.overlays.length === 1, "монтирование overlay");
        const acquire = mock.received("pane.input_guard.acquire")[0];
        assert.equal(typeof acquire.params.question_token, "string");

        // Сервер обрывает соединение на release: ошибка транспорта повторяема.
        mock.controls.drop.add("pane.input_guard.release");
        rig.env.pressKey("\r");
        const { result } = await invoke;
        assert.equal(result.structuredContent.status, "answered");

        await until(() => mock.count("pane.input_guard.release") >= 3, "исчерпаны немедленные повторы", 5000);
        const firstWave = mock.count("pane.input_guard.release");
        for (const request of mock.received("pane.input_guard.release")) {
          assert.equal(request.params.question_token, acquire.params.question_token, "повтор несёт токен попытки");
        }

        // Повтор на следующем lifecycle-событии.
        mock.controls.drop.clear();
        await rig.api.emit("turn_start", { type: "turn_start" });
        await until(() => mock.count("pane.input_guard.release") > firstWave, "повтор на turn_start");
        await mock.whenApplied("pane.input_guard.release");
        await settle(20);
        assert.equal(mock.guard(), null, "повторный release снял guard");
        assert.equal(clocks.count(), 0);
      });
    } finally {
      clocks.restore();
    }
  });
});

test("X-04 (п.2): session_start инвалидирует отложенную запись прошлого поколения", async () => {
  await withMock(async (mock) => {
    const clocks = installClockDoubles();
    try {
      const stateDir = tempDir();
      const cwd = tempDir("cwd-");
      await withEnv(herdrEnv(stateDir, mock), async () => {
        const rig = createGuardRig({ mock, stateDir, cwd, session: createSession(cwd) });
        const invoke = rig.api.invokeTool("ask_user", validParams());
        await until(() => rig.env.overlays.length === 1, "монтирование overlay");

        mock.controls.drop.add("pane.input_guard.release");
        rig.env.pressKey("\r");
        await invoke;
        await until(() => mock.count("pane.input_guard.release") >= 3, "отложенная запись", 5000);
        const beforeStart = mock.count("pane.input_guard.release");

        mock.controls.drop.clear();
        await rig.api.emit("session_start", { type: "session_start", reason: "reload" });
        await mock.whenApplied("pane.input_guard.status");
        await settle(30);
        // Сверка снимает разрешённый вопрос ровно одним release по фактам status.
        const afterStart = mock.count("pane.input_guard.release");
        assert.equal(afterStart - beforeStart, 1, "ровно один release сверки, без повтора отложенной записи");
        assert.equal(mock.guard(), null, "сверка сняла guard разрешённого вопроса");

        // Отложенная запись прошлого поколения больше не повторяется.
        await rig.api.emit("turn_start", { type: "turn_start" });
        await rig.api.emit("agent_end", { type: "agent_end" });
        await settle(30);
        assert.equal(mock.count("pane.input_guard.release"), afterStart, "нет повторов после инвалидации");
        assert.equal(clocks.count(), 0);
      });
    } finally {
      clocks.restore();
    }
  });
});
