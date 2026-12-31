/**
 * §12.1 п. 10 — единый путь `already_released` ([M-09-11]): durable resolution
 * есть (без повторного overlay) и durable resolution отсутствует (LegacyHandle
 * без повторного acquire и без release до ответа пользователя).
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
  readJson,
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

function tempDir(prefix = "pi-ask-user-guard-released-") {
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

/** Сервер отвечает на acquire уже снятым вопросом (tombstone). */
function alreadyReleasedOverride(mock) {
  mock.override(ACQUIRE, (params, ctx) => {
    ctx.reply({
      guard_id: params.guard_id,
      epoch: 0,
      state: "released",
      already_released: true,
      barrier_confirmed: false,
    });
    return true;
  });
}

test("M-09-11 (п.10а): already_released + durable resolution — без повторного overlay", async () => {
  await withMock(async (mock) => {
    alreadyReleasedOverride(mock);
    mock.controls.hold.add(ACQUIRE);
    const stateDir = tempDir();
    const cwd = tempDir("cwd-");
    await withEnv(herdrEnv(stateDir, mock), async () => {
      const rig = createGuardRig({ mock, stateDir, cwd, session: createSession(cwd) });
      const invoke = rig.api.invokeTool("ask_user", validParams());
      await until(() => mock.count(ACQUIRE) === 1, "acquire отправлен");
      const token = mock.received(ACQUIRE)[0].params.question_token;

      // Внешний durable-исход появляется, пока ответ acquire ещё не доставлен.
      const external = writeExternalResolution(stateDir, "q-guard");
      mock.releaseHeld();
      const { result } = await invoke;

      assert.equal(result.structuredContent.status, "answered", "execute получает durable-исход");
      assert.equal(result.structuredContent.answer_id, external.resolution_id);
      assert.equal(rig.customCalls.length, 0, "повторный overlay не монтируется");
      assert.equal(rig.env.overlays.length, 0);
      await settle(30);
      assert.equal(mock.count(ACQUIRE), 1, "повторного acquire нет");
      // Проекция recovery закрывает вопрос; снятие guard идемпотентно.
      const releases = mock.received(RELEASE);
      for (const request of releases) {
        assert.equal(request.params.question_token, token, "release несёт токен попытки");
      }
      assert.equal(rig.customCalls.length, 0);
      assert.equal(readJson(join(stateDir, "resolutions", "q-guard.json")).resolution_id, external.resolution_id);
    });
  });
});

test("M-09-11 (п.10б): already_released без resolution — LegacyHandle без acquire/release", async () => {
  await withMock(async (mock) => {
    alreadyReleasedOverride(mock);
    const stateDir = tempDir();
    const cwd = tempDir("cwd-");
    await withEnv(herdrEnv(stateDir, mock), async () => {
      const rig = createGuardRig({ mock, stateDir, cwd, session: createSession(cwd) });
      const invoke = rig.api.invokeTool("ask_user", validParams());
      await until(() => rig.env.overlays.length === 1, "LegacyHandle");
      assert.equal(rig.customCalls.length, 1, "ровно один ctx.ui.custom");
      assert.match(rig.statusText(), /без изоляции Herdr/);
      await settle(30);
      assert.equal(mock.count(ACQUIRE), 1, "повторного acquire нет");
      assert.equal(mock.count(RELEASE), 0, "release до ответа пользователя нет");

      rig.env.pressKey("\r");
      const { result } = await invoke;
      assert.equal(result.structuredContent.status, "answered");
      await until(() => mock.count(RELEASE) === 1, "release финализатора");
      await settle(20);
      assert.equal(rig.customCalls[0].done.length, 1, "ровно один done()");
      assert.equal(mock.count(ACQUIRE), 1);
    });
  });
});

test("M-09-11 (п.10б, G-B1): восстановленный диалог без активного waiter'а", async () => {
  await withMock(async (mock) => {
    const stateDir = tempDir();
    const cwd = tempDir("cwd-");
    await withEnv(herdrEnv(stateDir, mock), async () => {
      const rig = createGuardRig({ mock, stateDir, cwd, session: createSession(cwd) });
      const controller = new AbortController();
      const invoke = rig.api.invokeTool("ask_user", validParams(), { signal: controller.signal });
      await until(() => rig.env.overlays.length === 1, "монтирование overlay");
      controller.abort();
      const { result } = await invoke;
      assert.equal(result.structuredContent.status, "aborted");
      await settle(20);

      // Повторное открытие без активного execute(): сервер уже снял вопрос.
      mock.state.tombstones.set("q-guard", { question_token: "T-old", guard_id: "g-old", at: Date.now() });
      await runCommand(rig.api, "open");
      await until(() => rig.env.overlays.length === 1, "LegacyHandle восстановленного диалога");
      assert.match(rig.statusText(), /без изоляции Herdr/);
      await settle(20);
      assert.equal(mock.count(RELEASE), 0, "без release до ответа");

      rig.env.pressKey("\r");
      await until(() => mock.count(RELEASE) === 1, "release финализатора без активного execute()");
      await settle(20);
      assert.equal(rig.customCalls.at(-1).done.length, 1, "ровно один done()");
      assert.equal(readJson(join(stateDir, "resolutions", "q-guard.json")).kind, "answer");
      assert.equal(mock.guard(), null, "guard не создан");
    });
  });
});
