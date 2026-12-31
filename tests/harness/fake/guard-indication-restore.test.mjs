/**
 * Индикация режима защиты на всех восстановительных путях: `session_start`
 * (reconcile + `restoreQuestion`), `/ask-user open`, `/reload`, `/new`, подъём
 * нового процесса после `kill -9`, abort `execute()` и снятие индикации после
 * ответа.
 *
 * Проверяется внешнее поведение пакета: текст статуса/виджета ожидания и
 * фактическое состояние guard на mock-сервере Herdr. Внутренние модули `src/`
 * не импортируются.
 */

import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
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
  readJson,
  runCommand,
  settle,
  until,
  validParams,
  withEnv,
} from "../drivers/guard-rig.mjs";

const PANE = "%1";
const ACQUIRE = "pane.input_guard.acquire";
const RELEASE = "pane.input_guard.release";
const DETACH = "pane.input_guard.detach";

function tempDir(prefix = "pi-ask-user-guard-indication-") {
  return mkdtempSync(join(tmpdir(), prefix));
}

async function withMock(fn, options = {}) {
  const mock = await startGuardMock({ paneId: PANE, ...options });
  try {
    return await fn(mock);
  } finally {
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

/** Создаёт ожидающий вопрос `q-guard` (pending.json + копия вопроса) без исхода. */
async function seedPendingQuestion(mock, stateDir, cwd) {
  await withEnv(herdrEnv(stateDir, mock), async () => {
    const rig = createGuardRig({ mock, stateDir, cwd, session: createSession(cwd) });
    const controller = new AbortController();
    const invoke = rig.api.invokeTool("ask_user", validParams(), { signal: controller.signal });
    await until(() => rig.env.overlays.length === 1, "монтирование overlay");
    controller.abort();
    await invoke;
  });
  assert.equal(readJson(join(stateDir, "pending.json")).status, "waiting_user");
}

function seedGuard(mock, stateDir, { questions, tokens = {}, ownerPid = process.pid, dead = false }) {
  const scope = computeScopeKey(stateDir);
  mock.seed({
    owner_pid: ownerPid,
    scope_key: scope,
    guard_id: computeGuardId(PANE, scope),
    active_questions: questions,
    question_tokens: tokens,
  });
  if (dead) mock.killOwner(ownerPid);
}

test("восстановление на session_start: подтверждённый guard показывает «защищено Herdr»", async () => {
  await withMock(async (mock) => {
    const stateDir = tempDir();
    const cwd = tempDir("cwd-");
    await seedPendingQuestion(mock, stateDir, cwd);
    seedGuard(mock, stateDir, { questions: ["q-guard"], tokens: { "q-guard": "t-old" } });
    mock.reset();

    const session = createSession(cwd);
    session.appendCustomEntry("ask_user.question", { question_id: "q-guard" });
    await withEnv(herdrEnv(stateDir, mock), async () => {
      const rig = createGuardRig({ mock, stateDir, cwd, session });
      await rig.api.emit("session_start", { type: "session_start", reason: "reload" });
      await until(() => rig.env.overlays.length === 1, "восстановленный overlay");
      await settle(20);
      assert.match(rig.statusText(), /защищено Herdr/, "индикация после восстановления");
      assert.equal(mock.guard().closed, true, "гейт закрыт");
    });
  });
});

test("восстановление на session_start: неподтверждённый барьер — «изоляция не подтверждена»", async () => {
  await withMock(async (mock) => {
    const stateDir = tempDir();
    const cwd = tempDir("cwd-");
    await seedPendingQuestion(mock, stateDir, cwd);
    mock.reset();
    mock.controls.barrierConfirmed = false;
    // Фоновый fail-open `release` удерживается: индикация обязана остаться
    // «изоляция не подтверждена» до фактического снятия гейта.
    mock.controls.hold.add(RELEASE);

    const session = createSession(cwd);
    session.appendCustomEntry("ask_user.question", { question_id: "q-guard" });
    await withEnv(herdrEnv(stateDir, mock), async () => {
      const rig = createGuardRig({ mock, stateDir, cwd, session });
      await rig.api.emit("session_start", { type: "session_start", reason: "reload" });
      await until(() => rig.env.overlays.length === 1, "восстановленный overlay");
      await settle(20);
      assert.doesNotMatch(rig.statusText(), /защищено Herdr/, "нет ложного «защищено Herdr»");
      assert.match(rig.statusText(), /изоляция не подтверждена/);

      // Успешный фоновый release переводит индикацию в «без изоляции Herdr».
      mock.releaseHeld();
      await until(() => mock.guard() === null, "гейт открыт фоновым release");
      await settle(20);
      assert.match(rig.statusText(), /без изоляции Herdr/);
      assert.doesNotMatch(rig.statusText(), /защищено Herdr/);
    });
  });
});

test("восстановление на session_start: старый Herdr — «без изоляции Herdr»", async () => {
  await withMock(async (mock) => {
    const stateDir = tempDir();
    const cwd = tempDir("cwd-");
    await seedPendingQuestion(mock, stateDir, cwd);
    mock.reset();
    mock.controls.legacy = true;

    const session = createSession(cwd);
    session.appendCustomEntry("ask_user.question", { question_id: "q-guard" });
    await withEnv(herdrEnv(stateDir, mock), async () => {
      const rig = createGuardRig({ mock, stateDir, cwd, session });
      await rig.api.emit("session_start", { type: "session_start", reason: "reload" });
      await until(() => rig.env.overlays.length === 1, "восстановленный overlay");
      await settle(20);
      assert.match(rig.statusText(), /без изоляции Herdr/);
      assert.doesNotMatch(rig.statusText(), /защищено Herdr/);
    });
  });
});

test("убитый владелец + новый процесс: «защищено Herdr» и новый owner_pid", async () => {
  await withMock(async (mock) => {
    const stateDir = tempDir();
    const cwd = tempDir("cwd-");
    await seedPendingQuestion(mock, stateDir, cwd);
    seedGuard(mock, stateDir, { questions: ["q-guard"], ownerPid: 424242, dead: true });
    mock.reset();

    const session = createSession(cwd);
    session.appendCustomEntry("ask_user.question", { question_id: "q-guard" });
    await withEnv(herdrEnv(stateDir, mock), async () => {
      const rig = createGuardRig({ mock, stateDir, cwd, session });
      await rig.api.emit("session_start", { type: "session_start", reason: "startup" });
      await until(() => rig.env.overlays.length === 1, "восстановленный overlay");
      await settle(20);
      assert.match(rig.statusText(), /защищено Herdr/);
      assert.equal(mock.guard().owner_pid, process.pid, "implicit-adopt новым владельцем");
    });
  });
});

test("/ask-user open по скрытому восстановленному вопросу: индикация сохраняется", async () => {
  await withMock(async (mock) => {
    const stateDir = tempDir();
    const cwd = tempDir("cwd-");
    await seedPendingQuestion(mock, stateDir, cwd);
    mock.reset();

    const session = createSession(cwd);
    session.appendCustomEntry("ask_user.question", { question_id: "q-guard" });
    await withEnv(herdrEnv(stateDir, mock), async () => {
      const rig = createGuardRig({ mock, stateDir, cwd, session });
      await rig.api.emit("session_start", { type: "session_start", reason: "reload" });
      await until(() => rig.env.overlays.length === 1, "восстановленный overlay");
      rig.env.overlays[0].handle.setHidden(true);
      assert.match(rig.statusText(), /защищено Herdr/);

      const before = mock.count(ACQUIRE);
      await runCommand(rig.api, "open");
      await settle(20);
      assert.equal(rig.env.overlays[0].handle.isHidden(), false, "overlay показан");
      assert.equal(mock.count(ACQUIRE), before, "повторного acquire нет");
      assert.match(rig.statusText(), /защищено Herdr/, "индикация после /ask-user open");
    });
  });
});

test("ответ в восстановленном диалоге снимает индикацию ожидания и guard", async () => {
  await withMock(async (mock) => {
    const stateDir = tempDir();
    const cwd = tempDir("cwd-");
    await seedPendingQuestion(mock, stateDir, cwd);
    mock.reset();

    const session = createSession(cwd);
    session.appendCustomEntry("ask_user.question", { question_id: "q-guard" });
    await withEnv(herdrEnv(stateDir, mock), async () => {
      const rig = createGuardRig({ mock, stateDir, cwd, session });
      await rig.api.emit("session_start", { type: "session_start", reason: "reload" });
      await until(() => rig.env.overlays.length === 1, "восстановленный overlay");
      assert.match(rig.statusText(), /защищено Herdr/);

      rig.env.pressKey("\r");
      await until(() => mock.guard() === null, "guard снят после ответа");
      await settle(20);
      assert.equal(rig.ui.getStatuses().get("ask_user"), undefined, "статус ожидания снят");
      assert.equal(rig.ui.getWidgets().get("ask_user"), undefined, "виджет ожидания снят");
    });
  });
});

test("смена поколения сессии: устаревшее «защищено Herdr» не переживает session_start", async () => {
  await withMock(async (mock) => {
    const stateDir = tempDir();
    const cwd = tempDir("cwd-");
    const session = createSession(cwd);
    await withEnv(herdrEnv(stateDir, mock), async () => {
      const rig = createGuardRig({ mock, stateDir, cwd, session });
      const controller = new AbortController();
      const invoke = rig.api.invokeTool("ask_user", validParams(), { signal: controller.signal });
      await until(() => rig.env.overlays.length === 1, "монтирование overlay");
      assert.match(rig.statusText(), /защищено Herdr/, "активный execute подтверждён");
      controller.abort();
      await invoke;

      // `/reload`: поколение сессии сменилось, а сервер стал старым —
      // индикация обязана потерять «защищено Herdr» и стать честной.
      mock.controls.legacy = true;
      await rig.api.emit("session_shutdown", { type: "session_shutdown", reason: "reload" });
      await rig.api.emit("session_start", { type: "session_start", reason: "reload" });
      await settle(40);
      assert.doesNotMatch(rig.statusText(), /защищено Herdr/, "нет устаревшего «защищено Herdr»");
      assert.match(rig.statusText(), /без изоляции Herdr/, "честная индикация старого сервера");
    });
  });
});

test("abort execute() и /ask-user open: индикация восстанавливается по актуальному guard", async () => {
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
      assert.match(rig.statusText(), /защищено Herdr/, "после abort вопрос остаётся защищённым");

      // Повторное открытие скрытого вопроса: тот же guard, новый токен попытки.
      const before = mock.count(ACQUIRE);
      await runCommand(rig.api, "open");
      await until(() => mock.count(ACQUIRE) === before + 1, "повторный acquire");
      await until(() => rig.env.overlays.length === 1, "overlay показан");
      assert.match(rig.statusText(), /защищено Herdr/);
      assert.equal(mock.count(DETACH), 0, "detach не вызывался");
    });
  });
});
