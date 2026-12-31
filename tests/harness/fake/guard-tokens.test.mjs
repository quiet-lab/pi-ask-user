/**
 * §12.1 п. 4 — детерминированный `guard_id`, per-attempt токены и
 * неизменность хранилища ([M-09-8], [M-09-10], [M-09-14]).
 */

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { startGuardMock } from "../drivers/herdr-guard.mjs";
import {
  assertNoWideRelease,
  computeGuardId,
  computeScopeKey,
  createGuardRig,
  createSession,
  runCommand,
  settle,
  until,
  validParams,
  withEnv,
} from "../drivers/guard-rig.mjs";

const PANE = "%1";
const ACQUIRE = "pane.input_guard.acquire";
const RELEASE = "pane.input_guard.release";

function tempDir(prefix = "pi-ask-user-guard-tokens-") {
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

test("M-09-8 (п.4): детерминированный guard_id в разных экземплярах и после перезагрузки", async () => {
  await withMock(async (mock) => {
    const stateDir = tempDir();
    const cwd = tempDir("cwd-");
    const expected = computeGuardId(PANE, computeScopeKey(stateDir));
    assert.match(expected, /^g-[0-9a-f]{48}$/);

    await withEnv(herdrEnv(stateDir, mock), async () => {
      // Экземпляр 1.
      const rig1 = createGuardRig({ mock, stateDir, cwd, session: createSession(cwd) });
      const controller = new AbortController();
      const invoke = rig1.api.invokeTool("ask_user", validParams(), { signal: controller.signal });
      await until(() => mock.count(ACQUIRE) === 1, "acquire экземпляра 1");
      assert.equal(mock.received(ACQUIRE)[0].params.guard_id, expected);
      controller.abort();
      await invoke;
      await settle(20);

      // Экземпляр 2 (другая сессия, тот же процесс): тот же guard_id.
      const rig2 = createGuardRig({ mock, stateDir, cwd, session: createSession(cwd) });
      await rig2.api.emit("session_start", { type: "session_start", reason: "reload" });
      await until(() => mock.count(ACQUIRE) === 2, "acquire экземпляра 2");
      assert.equal(mock.received(ACQUIRE)[1].params.guard_id, expected);
      assert.equal(mock.received(ACQUIRE)[1].params.owner_pid, process.pid);

      // Хранилище не получает поле guard: идентификатор вычисляется заново.
      for (const name of ["pending.json", "questions/q-guard.json"]) {
        assert.equal(readFileSync(join(stateDir, name), "utf8").includes("inputGuardId"), false);
      }
    });
  });
});

test("M-09-14 (п.4): per-attempt токены перезаписываются тем же живым владельцем", async () => {
  await withMock(async (mock) => {
    const stateDir = tempDir();
    const cwd = tempDir("cwd-");
    await withEnv(herdrEnv(stateDir, mock), async () => {
      const rig = createGuardRig({ mock, stateDir, cwd, session: createSession(cwd) });
      const controller = new AbortController();
      const invoke = rig.api.invokeTool("ask_user", validParams(), { signal: controller.signal });
      await until(() => rig.env.overlays.length === 1, "монтирование overlay");
      const first = mock.received(ACQUIRE)[0].params.question_token;
      const epochBefore = mock.guard().epoch;
      const closedBefore = mock.guard().closed;

      controller.abort();
      await invoke;
      await settle(20);

      await runCommand(rig.api, "open");
      await until(() => mock.count(ACQUIRE) === 2, "повторный acquire");
      const second = mock.received(ACQUIRE)[1].params.question_token;
      assert.notEqual(second, first, "новая попытка — новый токен");
      assert.equal(mock.guard().question_tokens["q-guard"], second);
      assert.equal(mock.guard().epoch, epochBefore, "epoch не меняется при перезаписи токена");
      assert.equal(mock.guard().closed, closedBefore, "гейт остаётся закрытым");
      assert.equal(mock.guard().owner_pid, process.pid, "владелец тот же");

      await until(() => rig.env.overlays.length === 1, "защищённый overlay");
      rig.env.pressKey("\r");
      await until(() => mock.count(RELEASE) === 1, "release текущей попытки");
      assert.equal(mock.received(RELEASE)[0].params.question_token, second, "release несёт токен текущей попытки");
      await until(() => mock.guard() === null, "guard снят");
    });
  });
});
