/**
 * §12.1 п. 3 — `acquire` строго до `ctx.ui.custom`, синхронность внешних путей
 * фасада, буферизация видимости/закрытия до монтирования overlay и поведение
 * при закрытии фасада во время задержки `acquire` ([M-09-6], [M-09-8]).
 */

import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { startGuardMock } from "../drivers/herdr-guard.mjs";
import {
  assertNoWideRelease,
  createGuardRig,
  createSession,
  runCommand,
  settle,
  until,
  validParams,
  withEnv,
  writeExternalResolution,
} from "../drivers/guard-rig.mjs";

const PANE = "%1";
const ACQUIRE = "pane.input_guard.acquire";
const RELEASE = "pane.input_guard.release";

function tempDir(prefix = "pi-ask-user-guard-order-") {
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

test("M-09-1 (п.3): acquire строго до ctx.ui.custom, пути фасада синхронны", async () => {
  await withMock(async (mock) => {
    mock.controls.hold.add(ACQUIRE);
    const stateDir = tempDir();
    const cwd = tempDir("cwd-");
    await withEnv(herdrEnv(stateDir, mock), async () => {
      const rig = createGuardRig({ mock, stateDir, cwd, session: createSession(cwd) });
      const invoke = rig.api.invokeTool("ask_user", validParams());
      // Внешний путь синхронен: вызов вернулся, overlay ещё не создан.
      await settle(20);
      assert.equal(mock.count(ACQUIRE), 1, "acquire отправлен");
      assert.equal(rig.customCalls.length, 0, "ctx.ui.custom не вызван до ответа Herdr");
      assert.equal(rig.env.overlays.length, 0);
      assert.equal(rig.eventsOf("herdr:blocked").length, 1, "herdr:blocked на прежнем месте");

      mock.releaseHeld();
      await until(() => rig.env.overlays.length === 1, "монтирование overlay после ответа acquire");
      const trace = rig.trace();
      assert.ok(trace.indexOf("rpc:acquire") < trace.indexOf("custom"), "acquire применён до custom");
      assert.match(rig.statusText(), /защищено Herdr/);

      rig.env.pressKey("\r");
      const { result } = await invoke;
      assert.equal(result.structuredContent.status, "answered");
      await mock.whenApplied(RELEASE);
    });
  });
});

test("M-09-6 (п.3): видимость до монтирования буферизуется и применяется к overlay", async () => {
  await withMock(async (mock) => {
    mock.controls.hold.add(ACQUIRE);
    const stateDir = tempDir();
    const cwd = tempDir("cwd-");
    const session = createSession(cwd);
    await withEnv(herdrEnv(stateDir, mock), async () => {
      const rig = createGuardRig({ mock, stateDir, cwd, session });
      const invoke = rig.api.invokeTool("ask_user", validParams());
      await settle(20);
      assert.equal(rig.env.overlays.length, 0);

      // Ветвь без записи вопроса: фасад получает setVisible(false) до монтирования.
      session.resetLeaf();
      await rig.api.emit("session_tree", { type: "session_tree" });
      await settle(10);
      assert.equal(rig.env.overlays.length, 0, "до ответа acquire overlay не создаётся");

      mock.releaseHeld();
      await until(() => rig.env.overlays.length === 1, "монтирование overlay");
      assert.equal(rig.env.overlays[0].handle.isHidden(), true, "буфер видимости применён к overlay");

      // Возврат в ветвь вопроса показывает тот же overlay без нового RPC.
      const before = mock.requests.length;
      session.appendCustomEntry("ask_user.question", { question_id: "q-guard" });
      await rig.api.emit("session_tree", { type: "session_tree" });
      await settle(10);
      assert.equal(rig.env.overlays[0].handle.isHidden(), false, "overlay показан без повторного acquire");
      assert.equal(mock.requests.length, before, "ни одного нового RPC");

      rig.env.pressKey("\r");
      await invoke;
      await mock.whenApplied(RELEASE);
    });
  });
});

test("M-09-6 (п.3): закрытие фасада во время задержки acquire без resolution — ноль release", async () => {
  await withMock(async (mock) => {
    mock.controls.hold.add(ACQUIRE);
    const stateDir = tempDir();
    const cwd = tempDir("cwd-");
    await withEnv(herdrEnv(stateDir, mock), async () => {
      const rig = createGuardRig({ mock, stateDir, cwd, session: createSession(cwd) });
      const controller = new AbortController();
      const invoke = rig.api.invokeTool("ask_user", validParams(), { signal: controller.signal });
      await until(() => mock.count(ACQUIRE) === 1, "acquire отправлен");
      controller.abort();
      const { result } = await invoke;
      assert.equal(result.structuredContent.status, "aborted");
      assert.equal(rig.customCalls.length, 0, "ctx.ui.custom не вызван");

      mock.releaseHeld();
      await mock.whenApplied(ACQUIRE);
      await settle(30);
      assert.equal(rig.customCalls.length, 0, "поздний ответ acquire не монтирует overlay");
      assert.equal(mock.count(RELEASE), 0, "release не вызывается ни при abort, ни по позднему ответу");
      assert.equal(mock.tombstones()["q-guard"], undefined, "tombstone не создан");
      assert.equal(mock.guard().active_questions.includes("q-guard"), true, "guard остаётся активным");
      assert.equal(mock.guard().closed, true, "гейт остаётся закрытым");

      // Повторное открытие: тот же вопрос, новый acquire с новым токеном.
      mock.controls.hold.delete(ACQUIRE);
      const firstToken = mock.received(ACQUIRE)[0].params.question_token;
      await runCommand(rig.api, "open");
      await until(() => mock.count(ACQUIRE) === 2, "повторный acquire");
      const secondToken = mock.received(ACQUIRE)[1].params.question_token;
      assert.notEqual(secondToken, firstToken, "новый токен попытки");
      await until(() => rig.env.overlays.length === 1, "защищённый overlay");
      assert.match(rig.statusText(), /защищено Herdr/);
      assert.equal(mock.guard().question_tokens["q-guard"], secondToken, "токен перезаписан тем же владельцем");
    });
  });
});

test("M-09-8 (п.3): закрытие фасада при заранее записанном resolution — фоновый release с токеном acquire", async () => {
  await withMock(async (mock) => {
    mock.controls.hold.add(ACQUIRE);
    mock.controls.hold.add(RELEASE);
    const stateDir = tempDir();
    const cwd = tempDir("cwd-");
    await withEnv(herdrEnv(stateDir, mock), async () => {
      const rig = createGuardRig({ mock, stateDir, cwd, session: createSession(cwd) });
      const controller = new AbortController();
      const invoke = rig.api.invokeTool("ask_user", validParams(), { signal: controller.signal });
      await until(() => mock.count(ACQUIRE) === 1, "acquire отправлен");
      const token = mock.received(ACQUIRE)[0].params.question_token;

      writeExternalResolution(stateDir, "q-guard");
      controller.abort();
      const { result } = await invoke;
      assert.equal(result.structuredContent.status, "aborted", "execute прерван до ответа acquire");
      assert.equal(rig.customCalls.length, 0, "повторный overlay не монтируется");

      // Сервер применяет acquire, затем release: гейт открывается.
      mock.controls.hold.delete(RELEASE);
      mock.releaseHeld();
      await until(() => mock.count(RELEASE) >= 1, "фоновый release после ответа acquire");
      await mock.whenApplied(RELEASE);
      await settle(30);
      const releases = mock.received(RELEASE);
      assert.ok(releases.length >= 1, "фоновый release отправлен");
      for (const request of releases) {
        assert.equal(request.params.question_token, token, "release несёт токен той же попытки");
      }
      assert.equal(mock.count(ACQUIRE), 1, "повторного acquire нет");
      assert.equal(mock.guard(), null, "гейт открыт");
    });
  });
});
