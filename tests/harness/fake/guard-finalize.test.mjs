/**
 * §12.1 п. 5 — порядок финализации, ошибка записи `acceptAnswer`, гонка
 * внешнего разрешения, идемпотентность финализатора и прерывание `execute()`
 * без resolution ([M-09-5], [M-09-6], [M-09-12]).
 */

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

function tempDir(prefix = "pi-ask-user-guard-finalize-") {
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

test("M-09-5 (п.5): durable-исход до done(), release после снятия overlay", async () => {
  await withMock(async (mock) => {
    const stateDir = tempDir();
    const cwd = tempDir("cwd-");
    await withEnv(herdrEnv(stateDir, mock), async () => {
      const rig = createGuardRig({ mock, stateDir, cwd, session: createSession(cwd) });
      const invoke = rig.api.invokeTool("ask_user", validParams());
      await until(() => rig.env.overlays.length === 1, "монтирование overlay");

      rig.env.pressKey("\r");
      const { result } = await invoke;
      assert.equal(result.structuredContent.status, "answered");
      await mock.whenApplied(RELEASE);
      await settle(20);

      assert.equal(rig.customCalls[0].done.length, 1, "ровно один done()");
      assert.equal(rig.customCalls[0].done[0].resolutionExists, true, "исход записан до done()");
      const trace = rig.trace();
      assert.ok(trace.indexOf("done") < trace.indexOf("rpc:release"), "release после закрытия overlay");
      const releaseEntry = rig.timeline.find((entry) => entry.kind === "rpc:release");
      assert.equal(releaseEntry.overlays, 0, "к моменту release overlay снят");
      assert.equal(mock.guard(), null, "guard снят");
    });
  });
});

test("M-09-5 (п.5): ошибка acceptAnswer — без done() и без release, повторная попытка проходит", async () => {
  await withMock(async (mock) => {
    const stateDir = tempDir();
    const cwd = tempDir("cwd-");
    await withEnv(herdrEnv(stateDir, mock), async () => {
      const rig = createGuardRig({ mock, stateDir, cwd, session: createSession(cwd) });
      const invoke = rig.api.invokeTool("ask_user", validParams());
      await until(() => rig.env.overlays.length === 1, "монтирование overlay");

      // Внешний сбой хранилища: запись вопроса исчезает до подтверждения.
      const questionPath = join(stateDir, "questions", "q-guard.json");
      const pendingPath = join(stateDir, "pending.json");
      const questionBackup = readFileSync(questionPath, "utf8");
      const pendingBackup = readFileSync(pendingPath, "utf8");
      rmSync(questionPath);
      rmSync(pendingPath);

      rig.env.pressKey("\r");
      await settle(30);
      assert.equal(rig.customCalls[0].done.length, 0, "done() не вызван при ошибке записи");
      assert.equal(mock.count(RELEASE), 0, "release не вызван при ошибке записи");
      assert.equal(rig.env.overlays.length, 1, "диалог остаётся открытым");
      assert.match(rig.overlayText(), /не сохранено/, "ошибка показана пользователю");

      // Запись возвращается: повторная попытка проходит.
      writeFileSync(questionPath, questionBackup);
      writeFileSync(pendingPath, pendingBackup);
      rig.env.pressKey("\r");
      const { result } = await invoke;
      assert.equal(result.structuredContent.status, "answered");
      await mock.whenApplied(RELEASE);
      assert.equal(rig.customCalls[0].done.length, 1, "ровно один done() после успешной записи");
      assert.equal(mock.guard(), null);
    });
  });
});

test("M-09-12 (п.5): внешний durable-исход побеждает ввод пользователя", async () => {
  await withMock(async (mock) => {
    const stateDir = tempDir();
    const cwd = tempDir("cwd-");
    await withEnv(herdrEnv(stateDir, mock), async () => {
      const rig = createGuardRig({ mock, stateDir, cwd, session: createSession(cwd) });
      const invoke = rig.api.invokeTool("ask_user", validParams());
      await until(() => rig.env.overlays.length === 1, "монтирование overlay");
      const token = mock.received(ACQUIRE)[0].params.question_token;

      // Внешний процесс записывает исход и в ту же очередь событий пользователь
      // подтверждает свой вариант: durable-исход обязан победить.
      const external = writeExternalResolution(stateDir, "q-guard", "session-only");
      rig.env.pressKey("\r");
      const { result } = await invoke;
      assert.equal(result.structuredContent.status, "answered");
      assert.equal(result.structuredContent.answer.option_id, "session-only", "побеждает durable-исход");
      assert.equal(result.structuredContent.answer_id, external.resolution_id);

      await mock.whenApplied(RELEASE);
      await settle(20);
      assert.equal(rig.customCalls[0].done.length, 1, "ровно один done(), без двойного ответа");
      const releases = mock.received(RELEASE);
      assert.equal(releases.at(-1).params.question_token, token, "release с токеном поколения");
      assert.equal(readJson(join(stateDir, "resolutions", "q-guard.json")).answer.option_id, "session-only");
      assert.equal(mock.guard(), null);
    });
  });
});

test("M-09-5 (п.5): финализатор идемпотентен по resolution_id", async () => {
  await withMock(async (mock) => {
    const stateDir = tempDir();
    const cwd = tempDir("cwd-");
    await withEnv(herdrEnv(stateDir, mock), async () => {
      const rig = createGuardRig({ mock, stateDir, cwd, session: createSession(cwd) });
      const invoke = rig.api.invokeTool("ask_user", validParams());
      await until(() => rig.env.overlays.length === 1, "монтирование overlay");
      rig.env.pressKey("\r");
      await invoke;
      await mock.whenApplied(RELEASE);
      await settle(20);
      const releases = mock.count(RELEASE);
      const answers = rig.api.appendedEntries.filter((entry) => entry.customType === "ask_user.answer").length;

      // Повторные lifecycle-проверки того же исхода не дублируют проекцию.
      for (const event of ["agent_settled", "before_agent_start", "session_tree"]) {
        await rig.api.emit(event, { type: event });
      }
      await runCommand(rig.api, "answer q-guard --option task-state");
      await settle(30);
      assert.equal(mock.count(RELEASE), releases, "нет повторного release");
      assert.equal(
        rig.api.appendedEntries.filter((entry) => entry.customType === "ask_user.answer").length,
        answers,
        "нет повторной custom entry",
      );
    });
  });
});

test("M-09-6 (п.5): abort execute без resolution — guard остаётся, вопрос waiting_user", async () => {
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
      await settle(30);

      assert.equal(mock.count(RELEASE), 0, "release не вызван");
      assert.equal(readJson(join(stateDir, "pending.json")).status, "waiting_user");
      assert.equal(readJson(join(stateDir, "resolutions", "q-guard.json")), null);
      assert.equal(mock.guard().closed, true, "гейт остаётся закрытым");
      assert.equal(mock.guard().active_questions.includes("q-guard"), true);
      assert.equal(mock.tombstones()["q-guard"], undefined, "tombstone не создан");

      // Повторное открытие: тот же вопрос, новый acquire с новым токеном.
      const firstToken = mock.received(ACQUIRE)[0].params.question_token;
      await runCommand(rig.api, "open");
      await until(() => mock.count(ACQUIRE) === 2, "повторный acquire");
      const secondToken = mock.received(ACQUIRE)[1].params.question_token;
      assert.notEqual(secondToken, firstToken);
      await until(() => rig.env.overlays.length === 1, "защищённый overlay");
      assert.match(rig.statusText(), /защищено Herdr/);
      assert.equal(mock.guard().question_tokens["q-guard"], secondToken);
    });
  });
});
