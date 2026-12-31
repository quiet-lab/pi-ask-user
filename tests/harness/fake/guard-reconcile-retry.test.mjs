/**
 * §6.3.3 п. 8 и §12.1 п. 6 — повтор снятия разрешённых вопросов после
 * неудачного `release`/`status` на `session_start`, защита фонового остатка
 * поколением сессии и поля события `herdr:ask_user_protection_ready`.
 */

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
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
  settle,
  until,
  validParams,
  withEnv,
} from "../drivers/guard-rig.mjs";

const PANE = "%1";
const ACQUIRE = "pane.input_guard.acquire";
const RELEASE = "pane.input_guard.release";
const DETACH = "pane.input_guard.detach";
const STATUS = "pane.input_guard.status";
const READY = "herdr:ask_user_protection_ready";

function tempDir(prefix = "pi-ask-user-guard-reconcile-") {
  return mkdtempSync(join(tmpdir(), prefix));
}

async function withMock(fn) {
  const mock = await startGuardMock({ paneId: PANE });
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

/** Создаёт ожидающий вопрос `q-guard` (pending.json + копия вопроса). */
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

function writeResolutionFile(stateDir, questionId) {
  mkdirSync(join(stateDir, "resolutions"), { recursive: true });
  writeFileSync(
    join(stateDir, "resolutions", `${questionId}.json`),
    JSON.stringify({
      schema: "ask_user/v1",
      type: "resolution",
      kind: "answer",
      question_id: questionId,
      workspace: "external",
      task: "external",
      idempotency_key: "external",
      resolution_id: `res-${questionId}`,
      answer: { kind: "free", text: "внешний ответ" },
      source: "external",
      submitted_at: new Date().toISOString(),
    }),
  );
}

function seedGuard(mock, stateDir, { questions, tokens = {}, ownerPid = process.pid }) {
  const scope = computeScopeKey(stateDir);
  mock.seed({
    owner_pid: ownerPid,
    scope_key: scope,
    guard_id: computeGuardId(PANE, scope),
    active_questions: questions,
    question_tokens: tokens,
  });
}

test("B1 (п.8): сетевая ошибка release на session_start повторяется волной turn_start", async () => {
  await withMock(async (mock) => {
    const stateDir = tempDir();
    const cwd = tempDir("cwd-");
    await seedPendingQuestion(mock, stateDir, cwd);
    writeResolutionFile(stateDir, "q-res");
    seedGuard(mock, stateDir, { questions: ["q-res", "q-guard"], tokens: { "q-guard": "t-old" } });
    mock.reset();

    const session = createSession(cwd);
    await withEnv(herdrEnv(stateDir, mock), async () => {
      const rig = createGuardRig({ mock, stateDir, cwd, session });
      // Ветвь содержит запись вопроса: восстановление открывает overlay Q_unres.
      session.appendCustomEntry("ask_user.question", { question_id: "q-guard" });

      // Сеть рвётся ровно на первом release(Q_res) сверки.
      mock.controls.drop.add(RELEASE);
      await rig.api.emit("session_start", { type: "session_start", reason: "reload" });
      await until(() => rig.eventsOf(READY).length === 1, "herdr:ask_user_protection_ready");
      await settle(30);

      assert.equal(mock.count(RELEASE), 1, "первый release(Q_res) отправлен и оборван");
      assert.equal(
        mock.guard().active_questions.includes("q-res"),
        true,
        "без волны повтора Q_res остался бы в active_questions",
      );

      // Сеть восстановилась: волна turn_start повторяет снятие.
      mock.controls.drop.clear();
      await rig.api.emit("turn_start", { type: "turn_start" });
      await mock.whenApplied(RELEASE, (params) => params.question_id === "q-res");
      await settle(20);
      assert.equal(
        mock.guard().active_questions.includes("q-res"),
        false,
        "повтор волной снял разрешённый вопрос",
      );

      // Ответ на нерешённый вопрос открывает гейт полностью.
      await until(() => rig.env.overlays.length === 1, "восстановленный overlay Q_unres");
      rig.env.pressKey("\r");
      await until(() => mock.guard() === null, "guard снят после ответа");
      assert.equal(mock.promptNext().ok, true, "closed == false, outbox доставляется");
    });
  });
});

test("B1 (п.8): ошибка status при повторной сверке сохраняет запись до следующей волны", async () => {
  await withMock(async (mock) => {
    const stateDir = tempDir();
    const cwd = tempDir("cwd-");
    await seedPendingQuestion(mock, stateDir, cwd);
    writeResolutionFile(stateDir, "q-res");
    seedGuard(mock, stateDir, { questions: ["q-res"] });
    mock.reset();

    let rejected = false;
    mock.override(RELEASE, (params, ctx) => {
      if (rejected) return false;
      rejected = true;
      ctx.replyError("input_guard_owner_alive", "владелец жив");
      return true;
    });
    // Первый `status` отвечает, повторная сверка обрывается по сети.
    let statusCalls = 0;
    mock.override(STATUS, (params, ctx) => {
      statusCalls += 1;
      if (statusCalls === 1) return false;
      ctx.raw.socket.destroy();
      return true;
    });

    await withEnv(herdrEnv(stateDir, mock), async () => {
      const rig = createGuardRig({ mock, stateDir, cwd, session: createSession(cwd) });
      // Первая сверка отклонена сервером, повторная сверка `status` недоступна:
      // запись обязана сохраниться до следующей волны (S6).
      await rig.api.emit("session_start", { type: "session_start", reason: "reload" });
      await until(() => rig.eventsOf(READY).length === 1, "herdr:ask_user_protection_ready");
      await settle(30);
      assert.equal(statusCalls >= 2, true, "повторная сверка выполнена");
      assert.equal(mock.count(RELEASE), 1, "повторного release в этой волне нет");
      assert.equal(mock.guard().active_questions.includes("q-res"), true, "вопрос ещё не снят");

      // Следующая волна повторяет снятие.
      await rig.api.emit("agent_end", { type: "agent_end" });
      await until(() => mock.count(RELEASE) === 2, "повтор release волной");
      await settle(20);
      assert.equal(
        mock.guard().active_questions.includes("q-res"),
        false,
        "разрешённый вопрос снят волной",
      );
    });
  });
});

test("п.7–8: session_shutdown во время фонового остатка — ноль RPC прошлого поколения", async () => {
  await withMock(async (mock) => {
    const stateDir = tempDir();
    const cwd = tempDir("cwd-");
    await seedPendingQuestion(mock, stateDir, cwd);
    const resolved = Array.from({ length: 12 }, (_, index) => `q-res-${String(index).padStart(2, "0")}`);
    for (const questionId of resolved) writeResolutionFile(stateDir, questionId);
    seedGuard(mock, stateDir, { questions: [...resolved, "q-guard"] });
    mock.reset();
    // Каждый release проходит ~220 мс: синхронный проход превышает бюджет 2 с
    // и остаток уходит в фон.
    mock.controls.replyDelay[RELEASE] = 220;

    await withEnv(herdrEnv(stateDir, mock), async () => {
      const rig = createGuardRig({ mock, stateDir, cwd, session: createSession(cwd) });
      await rig.api.emit("session_start", { type: "session_start", reason: "reload" });
      await until(() => rig.eventsOf(READY).length === 1, "herdr:ask_user_protection_ready");
      // Остаток уже стартовал: часть release отправлена синхронным проходом.
      assert.equal(mock.count(RELEASE) < resolved.length, true, "бюджет превышен, остаток в фоне");

      await rig.api.emit("session_shutdown", { type: "session_shutdown", reason: "reload" });
      await until(() => mock.count(DETACH) === 1, "best-effort detach");

      // Без защиты поколения остаток дошёл бы до acquire нерешённого вопроса.
      let leaked = false;
      try {
        await mock.whenApplied(ACQUIRE, () => true, 2000);
        leaked = true;
      } catch {
        // Ожидаемо: остаток остановлен сменой поколения.
      }
      assert.equal(leaked, false, "ноль RPC прошлого поколения после session_shutdown");
      assert.equal(mock.count(ACQUIRE), 0, "acquire нерешённого вопроса не отправлен");
    });
  });
});

test("п.6: поля herdr:ask_user_protection_ready — active и protected", async () => {
  // (а) вопросов нет — сигнал всё равно эмитится.
  await withMock(async (mock) => {
    const stateDir = tempDir();
    const cwd = tempDir("cwd-");
    await withEnv(herdrEnv(stateDir, mock), async () => {
      const rig = createGuardRig({ mock, stateDir, cwd, session: createSession(cwd) });
      await rig.api.emit("session_start", { type: "session_start", reason: "startup" });
      await settle(30);
      assert.deepEqual(rig.eventsOf(READY), [{ active: false, protected: false }]);
    });
  });

  // (б) нерешённый вопрос подтверждён acquire с barrier_confirmed.
  await withMock(async (mock) => {
    const stateDir = tempDir();
    const cwd = tempDir("cwd-");
    await seedPendingQuestion(mock, stateDir, cwd);
    mock.reset();
    await withEnv(herdrEnv(stateDir, mock), async () => {
      const rig = createGuardRig({ mock, stateDir, cwd, session: createSession(cwd) });
      await rig.api.emit("session_start", { type: "session_start", reason: "reload" });
      await until(() => rig.eventsOf(READY).length === 1, "сигнал готовности");
      assert.deepEqual(rig.eventsOf(READY), [{ active: true, protected: true }]);
    });
  });

  // (в) барьер не подтверждён — активен, но не защищён.
  await withMock(async (mock) => {
    const stateDir = tempDir();
    const cwd = tempDir("cwd-");
    await seedPendingQuestion(mock, stateDir, cwd);
    mock.reset();
    mock.controls.barrierConfirmed = false;
    await withEnv(herdrEnv(stateDir, mock), async () => {
      const rig = createGuardRig({ mock, stateDir, cwd, session: createSession(cwd) });
      await rig.api.emit("session_start", { type: "session_start", reason: "reload" });
      await until(() => rig.eventsOf(READY).length === 1, "сигнал готовности");
      assert.deepEqual(rig.eventsOf(READY), [{ active: true, protected: false }]);
    });
  });

  // (г) ошибка reconcile (status и acquire недоступны) — сигнал эмитится.
  await withMock(async (mock) => {
    const stateDir = tempDir();
    const cwd = tempDir("cwd-");
    await seedPendingQuestion(mock, stateDir, cwd);
    mock.reset();
    mock.controls.drop.add(STATUS);
    mock.controls.drop.add(ACQUIRE);
    await withEnv(herdrEnv(stateDir, mock), async () => {
      const rig = createGuardRig({ mock, stateDir, cwd, session: createSession(cwd) });
      await rig.api.emit("session_start", { type: "session_start", reason: "reload" });
      await until(() => rig.eventsOf(READY).length === 1, "сигнал готовности при ошибке reconcile");
      assert.deepEqual(rig.eventsOf(READY), [{ active: true, protected: false }]);
    });
  });
});
