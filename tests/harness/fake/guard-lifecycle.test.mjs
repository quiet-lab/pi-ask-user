/**
 * §12.1 п. 6 — матрица жизненного цикла: все 5 причин `session_shutdown`,
 * двухпроходный reconcile на `session_start`, `reconcile_stale`, чужой владелец
 * и чужая область, `herdr:ask_user_protection_ready`, сценарии B2/C-B3
 * ([M-10-1], [M-10-2], [M-10-3], [M-10-4]).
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
const SHUTDOWN_REASONS = ["reload", "new", "resume", "fork", "quit"];

function tempDir(prefix = "pi-ask-user-guard-lifecycle-") {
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

/** Создаёт ожидающий вопрос (pending.json + копия вопроса) без resolution. */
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

function seedGuard(mock, stateDir, { questions, tokens = {}, ownerPid = process.pid, scopeKey, dead = false }) {
  const scope = scopeKey ?? computeScopeKey(stateDir);
  mock.seed({
    owner_pid: ownerPid,
    scope_key: scope,
    guard_id: computeGuardId(PANE, scope),
    active_questions: questions,
    question_tokens: tokens,
  });
  if (dead) mock.killOwner(ownerPid);
}

test("M-10-1 (п.6): session_shutdown с любой причиной не вызывает release", async () => {
  for (const reason of SHUTDOWN_REASONS) {
    await withMock(async (mock) => {
      const stateDir = tempDir();
      const cwd = tempDir("cwd-");
      await withEnv(herdrEnv(stateDir, mock), async () => {
        const rig = createGuardRig({ mock, stateDir, cwd, session: createSession(cwd) });
        const invoke = rig.api.invokeTool("ask_user", validParams());
        await until(() => rig.env.overlays.length === 1, "монтирование overlay");

        // Отложенная запись release: ошибка транспорта.
        mock.controls.drop.add(RELEASE);
        rig.env.pressKey("\r");
        await invoke;
        await until(() => mock.count(RELEASE) >= 1, "отложенный release");
        const before = mock.count(RELEASE);

        await rig.api.emit("session_shutdown", { type: "session_shutdown", reason });
        await until(() => mock.count(DETACH) === 1, "best-effort detach");
        await settle(20);
        assert.equal(mock.count(RELEASE), before, `${reason}: release при shutdown не вызывается`);
        assert.equal(
          mock.received(DETACH)[0].params.reason,
          reason === "quit" ? "process_exit" : "session_teardown",
          `${reason}: причина detach`,
        );

        // Отложенные записи и токены очищены первым оператором: повторов нет.
        mock.controls.drop.clear();
        await rig.api.emit("turn_start", { type: "turn_start" });
        await rig.api.emit("agent_end", { type: "agent_end" });
        await settle(30);
        assert.equal(mock.count(RELEASE), before, `${reason}: отложенные записи инвалидированы`);
        assert.equal(mock.guard().active_questions.includes("q-guard"), true, `${reason}: guard остаётся закрытым`);
      });
    });
  }
});

test("M-10-2 (п.6): два прохода reconcile — все release до любого acquire", async () => {
  for (const order of [["q-res", "q-guard"], ["q-guard", "q-res"]]) {
    await withMock(async (mock) => {
      const stateDir = tempDir();
      const cwd = tempDir("cwd-");
      await seedPendingQuestion(mock, stateDir, cwd);
      writeResolutionFile(stateDir, "q-res");
      seedGuard(mock, stateDir, { questions: order, tokens: { "q-guard": "t-old" } });
      mock.reset();
      mock.controls.hold.add(RELEASE);

      await withEnv(herdrEnv(stateDir, mock), async () => {
        const rig = createGuardRig({ mock, stateDir, cwd, session: createSession(cwd) });
        const emit = rig.api.emit("session_start", { type: "session_start", reason: "reload" });
        await until(() => mock.count(RELEASE) === 1, "release разрешённого вопроса");
        await settle(20);
        assert.equal(mock.count(ACQUIRE), 0, `порядок ${order}: ни одного acquire до завершения release`);
        const release = mock.received(RELEASE)[0];
        assert.equal(release.params.question_id, "q-res", "release снимает только разрешённый вопрос");
        assert.equal(release.params.reconcile_stale, undefined, "живой владелец — обычный release");

        mock.releaseHeld();
        await emit;
        await until(() => mock.count(ACQUIRE) === 1, "acquire нерешённого вопроса");
        const acquire = mock.received(ACQUIRE)[0];
        assert.equal(acquire.params.question_id, "q-guard");
        assert.notEqual(acquire.params.question_token, "t-old", "новый токен поколения");
        assert.equal(rig.eventsOf("herdr:ask_user_protection_ready").length, 1, "сигнал после reconcile");
        assert.equal(mock.guard().active_questions.includes("q-res"), false);
        assert.equal(mock.guard().active_questions.includes("q-guard"), true);
      });
    });
  }
});

test("M-10-4 (п.6): мёртвый владелец — reconcile_stale только для разрешённого вопроса", async () => {
  for (const order of [["q-res", "q-guard"], ["q-guard", "q-res"]]) {
    await withMock(async (mock) => {
      const stateDir = tempDir();
      const cwd = tempDir("cwd-");
      await seedPendingQuestion(mock, stateDir, cwd);
      writeResolutionFile(stateDir, "q-res");
      seedGuard(mock, stateDir, { questions: order, ownerPid: 424242, dead: true });
      const session = createSession(cwd);

      await withEnv(herdrEnv(stateDir, mock), async () => {
        const rig = createGuardRig({ mock, stateDir, cwd, session });
        // Ветвь содержит запись вопроса: восстановление открывает overlay.
        session.appendCustomEntry("ask_user.question", { question_id: "q-guard" });
        await rig.api.emit("session_start", { type: "session_start", reason: "reload" });
        await until(() => rig.env.overlays.length === 1, "восстановленный overlay");

        const releases = mock.received(RELEASE);
        assert.equal(releases.length, 1, `порядок ${order}: один reconcile_stale`);
        assert.equal(releases[0].params.question_id, "q-res", "снимается только разрешённый вопрос");
        assert.equal(releases[0].params.reconcile_stale, true, "reconcile_stale при suspended_dead_owner");
        assert.equal(releases[0].params.question_token, undefined, "reconcile_stale без токена");
        assert.equal(mock.received(STATUS).length >= 1, true, "сверка по status");

        rig.env.pressKey("\r");
        await until(() => mock.guard() === null, "guard снят после ответа");
        await settle(20);
        assert.equal(mock.promptNext().ok, true, "гейт открыт, outbox доставляется");
      });
    });
  }
});

test("M-10-3 (п.6): живой чужой владелец и чужая область не трогаются", async () => {
  await withMock(async (mock) => {
    const stateDir = tempDir();
    const cwd = tempDir("cwd-");
    await seedPendingQuestion(mock, stateDir, cwd);
    writeResolutionFile(stateDir, "q-res");
    // Живой чужой владелец.
    seedGuard(mock, stateDir, { questions: ["q-res", "q-guard"], ownerPid: 999999 });
    mock.reset();
    const before = mock.guard();

    await withEnv(herdrEnv(stateDir, mock), async () => {
      const rig = createGuardRig({ mock, stateDir, cwd, session: createSession(cwd) });
      await rig.api.emit("session_start", { type: "session_start", reason: "reload" });
      await settle(40);
      assert.equal(mock.count(RELEASE), 0, "живой чужой владелец не трогается");
      assert.deepEqual(mock.guard(), before, "guard чужого владельца не изменён");
    });
  });

  await withMock(async (mock) => {
    const stateDir = tempDir();
    const cwd = tempDir("cwd-");
    await seedPendingQuestion(mock, stateDir, cwd);
    writeResolutionFile(stateDir, "q-res");
    // Чужая область.
    seedGuard(mock, stateDir, { questions: ["q-res", "q-guard"], scopeKey: "s-foreign" });
    mock.reset();
    const before = mock.guard();

    await withEnv(herdrEnv(stateDir, mock), async () => {
      const rig = createGuardRig({ mock, stateDir, cwd, session: createSession(cwd) });
      await rig.api.emit("session_start", { type: "session_start", reason: "reload" });
      await settle(40);
      assert.equal(mock.count(RELEASE), 0, "чужой scope_key не снимается");
      assert.deepEqual(mock.guard(), before, "запись чужой области не изменена");
      assert.equal(mock.count(ACQUIRE), 0, "в чужую область пакет не заходит");
      assert.equal(rig.eventsOf("herdr:ask_user_protection_ready").length, 1, "сигнал готовности эмитится");
    });
  });
});

test("M-10-2 (п.6): input_guard_owner_alive → status → обычный release без токена", async () => {
  await withMock(async (mock) => {
    const stateDir = tempDir();
    const cwd = tempDir("cwd-");
    await seedPendingQuestion(mock, stateDir, cwd);
    writeResolutionFile(stateDir, "q-res");
    seedGuard(mock, stateDir, { questions: ["q-res"], tokens: { "q-res": "t-res" } });
    mock.reset();

    let rejected = false;
    mock.override(RELEASE, (params, ctx) => {
      if (rejected) return false;
      rejected = true;
      ctx.replyError("input_guard_owner_alive", "владелец жив");
      return true;
    });

    await withEnv(herdrEnv(stateDir, mock), async () => {
      const rig = createGuardRig({ mock, stateDir, cwd, session: createSession(cwd) });
      await rig.api.emit("session_start", { type: "session_start", reason: "reload" });
      await until(() => mock.count(RELEASE) === 2, "повторная попытка после сверки статуса");
      const second = mock.received(RELEASE)[1];
      assert.equal(second.params.question_id, "q-res");
      assert.equal(second.params.question_token, undefined, "обычный release без токена");
      assert.equal(second.params.reconcile_stale, undefined);
      assert.equal(mock.received(STATUS).length >= 2, true, "сверка status после ошибки");
      await settle(20);
      assert.equal(mock.guard().active_questions.includes("q-res"), false, "разрешённый вопрос снят");
    });
  });
});
