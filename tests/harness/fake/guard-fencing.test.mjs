/**
 * §12.1 п. 9 — fencing устаревшего `release` токеном попытки: серверное правило,
 * release-intent tombstone, регрессия R5d-B1 (порядок применения A → R) и
 * контрольная ветка R → A ([M-09-10], [M-09-14], [M-10-3]).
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
  guardModule,
  runCommand,
  settle,
  until,
  validParams,
  withEnv,
} from "../drivers/guard-rig.mjs";

const PANE = "%1";
const ACQUIRE = "pane.input_guard.acquire";
const RELEASE = "pane.input_guard.release";
const STATUS = "pane.input_guard.status";

function tempDir(prefix = "pi-ask-user-guard-fencing-") {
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

function client(mock) {
  return guardModule.createInputGuardClient(
    { HERDR_ENV: "1", HERDR_SOCKET_PATH: mock.socketPath, HERDR_PANE_ID: PANE },
    "linux",
  );
}

function mutation(questionId, token) {
  return {
    pane_id: PANE,
    scope_key: "s-fence",
    question_id: questionId,
    guard_id: "g-fence",
    owner_pid: process.pid,
    question_token: token,
  };
}

test("M-09-10 (п.9): сервер отклоняет устаревший токен без изменений guard", async () => {
  await withMock(async (mock) => {
    const guard = client(mock);
    await guard.acquire(mutation("q-fence", "T1"));
    await guard.acquire(mutation("q-fence", "T2"));
    const before = mock.guard();
    assert.equal(before.question_tokens["q-fence"], "T2");
    assert.equal(before.closed, true);

    await assert.rejects(
      guard.release({
        pane_id: PANE,
        question_id: "q-fence",
        guard_id: "g-fence",
        owner_pid: process.pid,
        question_token: "T1",
      }),
      (error) => {
        assert.equal(error.code, "input_guard_stale");
        return true;
      },
    );

    const after = mock.guard();
    assert.deepEqual(after, before, "guard, active_questions и closed не изменены");
    assert.deepEqual(mock.tombstones(), {}, "tombstone не записан");
    assert.equal(mock.promptNext().code, "input_guard_active", "гейт остаётся закрытым");
  });
});

test("M-10-3 (п.9): release-intent tombstone и поздний acquire", async () => {
  await withMock(async (mock) => {
    const guard = client(mock);
    await guard.acquire(mutation("q-other", "T-other"));
    // Release по вопросу, которого нет в active_questions: сервер пишет
    // release-intent tombstone и отвечает already_released.
    const release = await guard.release({
      pane_id: PANE,
      question_id: "q-late",
      guard_id: "g-fence",
      owner_pid: process.pid,
    });
    assert.equal(release.already_released, true);
    assert.equal(mock.tombstones()["q-late"] !== undefined, true, "release-intent tombstone записан");

    // Поздний acquire того же вопроса получает already_released и не закрывает гейт.
    const acquire = await guard.acquire(mutation("q-late", "T-late"));
    assert.equal(acquire.already_released, true);
    assert.equal(acquire.state, "released");
    assert.equal(mock.guard().active_questions.includes("q-late"), false, "запись не создана");
    assert.equal(mock.guard().active_questions.includes("q-other"), true, "чужой вопрос не тронут");
    assert.equal(mock.guard().closed, true, "гейт остаётся закрытым для q-other");
  });
});

test("M-09-14 (п.9, регрессия R5d-B1): уже отправленный release(T1) после acquire(T2)", async () => {
  await withMock(async (mock) => {
    const stateDir = tempDir();
    const cwd = tempDir("cwd-");
    await withEnv(herdrEnv(stateDir, mock), async () => {
      const rig = createGuardRig({ mock, stateDir, cwd, session: createSession(cwd) });

      // Поколение 1: барьер не подтверждён — пакет сразу шлёт фоновый release(T1).
      mock.controls.barrierConfirmed = false;
      mock.controls.hold.add(RELEASE);
      const controller = new AbortController();
      const invoke = rig.api.invokeTool("ask_user", validParams(), { signal: controller.signal });
      await until(() => mock.count(RELEASE) === 1, "фоновый release(T1) отправлен");
      const token1 = mock.received(ACQUIRE)[0].params.question_token;
      assert.equal(mock.received(RELEASE)[0].params.question_token, token1);
      await until(() => rig.env.overlays.length === 1, "диалог поколения 1");
      assert.match(rig.statusText(), /изоляция не подтверждена/);

      // Прерывание без resolution: guard остаётся, release(T1) уже в пути.
      controller.abort();
      const { result } = await invoke;
      assert.equal(result.structuredContent.status, "aborted");

      // Поколение 2: повторное открытие — acquire с новым токеном.
      mock.controls.barrierConfirmed = true;
      await runCommand(rig.api, "open");
      await until(() => mock.count(ACQUIRE) === 2, "acquire(T2)");
      const token2 = mock.received(ACQUIRE)[1].params.question_token;
      assert.notEqual(token2, token1, "новый токен попытки");
      await until(() => rig.env.overlays.length === 1, "защищённый overlay");
      assert.match(rig.statusText(), /защищено Herdr/);
      assert.equal(mock.guard().question_tokens["q-guard"], token2, "сервер применил acquire(T2)");

      // Принудительный порядок сервера: A → R.
      mock.releaseHeld();
      await until(() => mock.applied.some((request) => request.method === RELEASE), "release(T1) применён");
      await settle(30);

      const guard = mock.guard();
      assert.equal(guard.closed, true, "гейт остаётся закрытым");
      assert.equal(guard.active_questions.includes("q-guard"), true, "Q остаётся в active_questions");
      assert.equal(guard.question_tokens["q-guard"], token2);
      assert.deepEqual(mock.tombstones(), {}, "tombstones пусты");
      assert.equal(rig.env.overlays.length, 1, "overlay остаётся смонтированным");
      assert.match(rig.statusText(), /защищено Herdr/, "overlay остаётся GuardHandle");
      assert.equal(mock.count(ACQUIRE), 2, "клиент не отправляет повторный acquire");
      assert.equal(mock.count(RELEASE), 1, "клиент не ретраит отвергнутый release");

      // Ответ пользователя: ровно один release(Q, T2).
      mock.controls.hold.delete(RELEASE);
      rig.env.pressKey("\r");
      await until(() => mock.count(RELEASE) === 2, "release(T2)");
      const final = mock.received(RELEASE)[1];
      assert.equal(final.params.question_token, token2);
      await until(() => mock.guard() === null, "guard снят");
      assert.equal(mock.count(RELEASE), 2, "ровно один release после ответа");
    });
  });
});

test("M-09-14 (п.9, контрольная ветка R → A): already_released без release и без повторного acquire", async () => {
  await withMock(async (mock) => {
    const stateDir = tempDir();
    const cwd = tempDir("cwd-");
    // Сервер уже снял вопрос (tombstone), durable resolution отсутствует.
    mock.state.tombstones.set("q-guard", { question_token: "T-old", guard_id: "g-old", at: Date.now() });
    await withEnv(herdrEnv(stateDir, mock), async () => {
      const rig = createGuardRig({ mock, stateDir, cwd, session: createSession(cwd) });
      const invoke = rig.api.invokeTool("ask_user", validParams());
      await until(() => rig.env.overlays.length === 1, "LegacyHandle");
      assert.match(rig.statusText(), /без изоляции Herdr/);
      await settle(30);
      assert.equal(mock.count(ACQUIRE), 1, "без повторного acquire");
      assert.equal(mock.count(RELEASE), 0, "без release до ответа пользователя");

      rig.env.pressKey("\r");
      const { result } = await invoke;
      assert.equal(result.structuredContent.status, "answered");
      await until(() => mock.count(RELEASE) === 1, "release финализатора");
      await settle(20);
      assert.equal(mock.count(ACQUIRE), 1, "повторного acquire нет");
      assert.equal(mock.guard(), null, "guard не создан");
      assert.equal(rig.customCalls[0].done.length, 1, "ровно один done()");
    });
  });
});

test("M-09-10 (п.9): устаревший release не ретраится бесконечно", async () => {
  await withMock(async (mock) => {
    const stateDir = tempDir();
    const cwd = tempDir("cwd-");
    await withEnv(herdrEnv(stateDir, mock), async () => {
      const rig = createGuardRig({ mock, stateDir, cwd, session: createSession(cwd) });
      const invoke = rig.api.invokeTool("ask_user", validParams());
      await until(() => rig.env.overlays.length === 1, "монтирование overlay");
      const token = mock.received(ACQUIRE)[0].params.question_token;

      // Чужой токен: сервер отвечает input_guard_stale, пакет сверяет status.
      mock.override(RELEASE, (params, ctx) => {
        if (params.question_token === token) {
          ctx.replyError("input_guard_stale", "устаревший токен");
          return true;
        }
        return false;
      });
      rig.env.pressKey("\r");
      await invoke;
      await until(() => mock.count(STATUS) >= 1, "сверка status после input_guard_stale");
      await settle(40);
      // После сверки владельца допустим ровно один tokenless-release (durable
      // resolution уже есть); дальше отвергнутый release не повторяется.
      assert.equal(mock.count(RELEASE), 2, "ровно один повтор после сверки статуса");
      assert.equal(mock.received(RELEASE)[1].params.question_token, undefined, "повтор без токена");
      const settled = mock.count(RELEASE);
      await rig.api.emit("turn_start", { type: "turn_start" });
      await rig.api.emit("agent_end", { type: "agent_end" });
      await settle(30);
      assert.equal(mock.count(RELEASE), settled, "отвергнутый release не ретраится бесконечно");
    });
  });
});
