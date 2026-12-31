/**
 * §12.1 п. 5–6 и §6.3.3 п. 4 — ветки S2/S3/S4/S5/S6 финализатора после
 * отклонённого `release`, конфигурация B3, семантика fail-open `release` и
 * индикация режима изоляции.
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
} from "../drivers/guard-rig.mjs";

const PANE = "%1";
const ACQUIRE = "pane.input_guard.acquire";
const RELEASE = "pane.input_guard.release";
const STATUS = "pane.input_guard.status";

function tempDir(prefix = "pi-ask-user-guard-branches-") {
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

/** Открывает диалог и возвращает rig + токен первой попытки. */
async function openDialog(mock, stateDir, cwd, session) {
  const rig = createGuardRig({ mock, stateDir, cwd, session: session ?? createSession(cwd) });
  const invoke = rig.api.invokeTool("ask_user", validParams());
  await until(() => rig.env.overlays.length === 1, "монтирование overlay");
  const token = mock.received(ACQUIRE)[0].params.question_token;
  return { rig, invoke, token };
}

test("S3 (п.5): input_guard_stale → suspended_dead_owner → ровно один reconcile_stale", async () => {
  await withMock(async (mock) => {
    const stateDir = tempDir();
    const cwd = tempDir("cwd-");
    await withEnv(herdrEnv(stateDir, mock), async () => {
      const { rig, invoke } = await openDialog(mock, stateDir, cwd);
      // Записанный владелец мёртв: `status` покажет suspended_dead_owner.
      mock.killOwner(process.pid);
      let rejected = false;
      mock.override(RELEASE, (params, ctx) => {
        if (rejected) return false;
        rejected = true;
        ctx.replyError("input_guard_stale", "устаревший токен");
        return true;
      });

      rig.env.pressKey("\r");
      const { result } = await invoke;
      assert.equal(result.structuredContent.status, "answered");

      await until(() => mock.count(RELEASE) === 2, "release { reconcile_stale: true }");
      await settle(30);
      const releases = mock.received(RELEASE);
      const stale = releases.filter((request) => request.params.reconcile_stale === true);
      assert.equal(stale.length, 1, "ровно один reconcile_stale на волну");
      assert.equal(stale[0].params.question_id, "q-guard", "reconcile_stale с конкретным question_id");
      assert.equal(stale[0].params.question_token, undefined, "reconcile_stale без токена");
      assert.equal(mock.received(STATUS).length >= 1, true, "сверка status выполнена");
      assert.equal(mock.guard(), null, "гейт открыт");
      assert.equal(mock.promptNext().ok, true, "outbox доставляется");

      // Запись удалена: следующие волны не отправляют ни одного RPC.
      const before = mock.requests.length;
      await rig.api.emit("turn_start", { type: "turn_start" });
      await rig.api.emit("agent_end", { type: "agent_end" });
      await settle(30);
      assert.equal(mock.requests.length, before, "запись удалена, повторов нет");
    });
  });
});

test("S5 (п.5): живой чужой owner_pid — терминально, ноль повторов", async () => {
  await withMock(async (mock) => {
    const stateDir = tempDir();
    const cwd = tempDir("cwd-");
    await withEnv(herdrEnv(stateDir, mock), async () => {
      const { rig, invoke } = await openDialog(mock, stateDir, cwd);
      // Владелец guard подменён на живого чужого процесса.
      mock.state.guard.owner_pid = 999999;
      const guardBefore = mock.guard();

      rig.env.pressKey("\r");
      await invoke;
      await until(() => mock.received(STATUS).length >= 1, "сверка status после отказа");
      await settle(40);

      assert.equal(mock.count(RELEASE), 1, "ровно один отклонённый release, без повторов");
      assert.equal(mock.count(ACQUIRE), 1, "повторного acquire нет");
      assert.deepEqual(mock.guard(), guardBefore, "чужой guard не изменён");

      const before = mock.requests.length;
      await rig.api.emit("turn_start", { type: "turn_start" });
      await rig.api.emit("agent_end", { type: "agent_end" });
      await settle(30);
      assert.equal(mock.requests.length, before, "запись удалена, больше никаких RPC");
    });
  });
});

test("S2 (п.5): чужой guard_id — терминально, ноль повторов, чужой guard не изменён", async () => {
  await withMock(async (mock) => {
    const stateDir = tempDir();
    const cwd = tempDir("cwd-");
    await withEnv(herdrEnv(stateDir, mock), async () => {
      const { rig, invoke } = await openDialog(mock, stateDir, cwd);
      mock.state.guard.guard_id = "g-foreign";
      const guardBefore = mock.guard();

      rig.env.pressKey("\r");
      await invoke;
      await until(() => mock.received(STATUS).length >= 1, "сверка status после отказа");
      await settle(40);

      assert.equal(mock.count(RELEASE), 1, "ровно один отклонённый release, без повторов");
      assert.deepEqual(mock.guard(), guardBefore, "чужой guard не изменён");

      const before = mock.requests.length;
      await rig.api.emit("turn_start", { type: "turn_start" });
      await rig.api.emit("agent_end", { type: "agent_end" });
      await settle(30);
      assert.equal(mock.requests.length, before, "терминально: повторов нет");
    });
  });
});

test("S6 (п.5): status недоступен — запись сохраняется и повторяется волной", async () => {
  await withMock(async (mock) => {
    const stateDir = tempDir();
    const cwd = tempDir("cwd-");
    await withEnv(herdrEnv(stateDir, mock), async () => {
      const { rig, invoke, token } = await openDialog(mock, stateDir, cwd);
      let rejected = false;
      mock.override(RELEASE, (params, ctx) => {
        if (rejected) return false;
        rejected = true;
        ctx.replyError("input_guard_stale", "устаревший токен");
        return true;
      });
      mock.controls.drop.add(STATUS);

      rig.env.pressKey("\r");
      await invoke;
      await until(() => mock.received(STATUS).length >= 1, "сверка status");
      await settle(40);
      assert.equal(mock.count(RELEASE), 1, "в этой волне повтора нет");
      assert.equal(mock.guard().closed, true, "гейт остаётся закрытым");

      mock.controls.drop.clear();
      await rig.api.emit("turn_start", { type: "turn_start" });
      await until(() => mock.count(RELEASE) === 2, "повтор волной turn_start");
      await settle(20);
      assert.equal(mock.received(RELEASE)[1].params.question_token, token, "повтор несёт токен попытки");
      assert.equal(mock.guard(), null, "запись снята");
    });
  });
});

test("S4 (п.5, неразрешённый вопрос): отклонённый release(T1) не удаляет запись новой попытки T2", async () => {
  await withMock(async (mock) => {
    const stateDir = tempDir();
    const cwd = tempDir("cwd-");
    await withEnv(herdrEnv(stateDir, mock), async () => {
      const rig = createGuardRig({ mock, stateDir, cwd, session: createSession(cwd) });

      // Попытка 1: барьер не подтверждён, фоновый release(T1) удержан сервером.
      mock.controls.barrierConfirmed = false;
      mock.controls.hold.add(RELEASE);
      const controller = new AbortController();
      const invoke = rig.api.invokeTool("ask_user", validParams(), { signal: controller.signal });
      await until(() => mock.count(RELEASE) === 1, "фоновый release(T1) отправлен");
      const token1 = mock.received(ACQUIRE)[0].params.question_token;
      await until(() => rig.env.overlays.length === 1, "диалог попытки 1");
      assert.match(rig.statusText(), /изоляция не подтверждена/);

      controller.abort();
      await invoke;

      // Попытка 2: acquire(T2) и её фоновый release(T2) обрывается по сети —
      // в карте появляется запись новой попытки.
      mock.controls.drop.add(RELEASE);
      await runCommand(rig.api, "open");
      await until(() => mock.count(ACQUIRE) === 2, "acquire(T2)");
      const token2 = mock.received(ACQUIRE)[1].params.question_token;
      assert.notEqual(token2, token1, "новая попытка — новый токен");
      await until(() => mock.count(RELEASE) >= 4, "отложенная запись T2", 5000);
      await settle(20);

      // Сервер применяет уже отправленный release(T1): отказ по устаревшему токену.
      mock.controls.drop.delete(RELEASE);
      mock.releaseHeld();
      mock.controls.hold.delete(RELEASE);
      await until(() => mock.received(STATUS).length >= 1, "сверка status после отказа");
      await settle(40);
      assert.equal(mock.guard().question_tokens["q-guard"], token2, "сервер хранит токен новой попытки");
      assert.equal(mock.guard().closed, true, "гейт остаётся закрытым");

      // Запись T2 сохранена: своя волна отправляет release(Q, T2).
      await rig.api.emit("turn_start", { type: "turn_start" });
      await until(() => mock.applied.some((request) => request.method === RELEASE && request.params.question_token === token2), "release(T2) своей волной");
      await settle(20);
      assert.equal(mock.guard(), null, "запись новой попытки снята");
    });
  });
});

test("B3 (п.9): сетевая ошибка фонового release(T1) → acquire(T2) → волны не отправляют release", async () => {
  await withMock(async (mock) => {
    const stateDir = tempDir();
    const cwd = tempDir("cwd-");
    await withEnv(herdrEnv(stateDir, mock), async () => {
      const rig = createGuardRig({ mock, stateDir, cwd, session: createSession(cwd) });

      mock.controls.barrierConfirmed = false;
      mock.controls.drop.add(RELEASE);
      const controller = new AbortController();
      const invoke = rig.api.invokeTool("ask_user", validParams(), { signal: controller.signal });
      await until(() => rig.env.overlays.length === 1, "диалог без подтверждённого барьера");
      await until(() => mock.count(RELEASE) >= 3, "исчерпаны немедленные повторы", 5000);
      controller.abort();
      const { result } = await invoke;
      assert.equal(result.structuredContent.status, "aborted");

      // Повторное открытие: acquire(Q, T2) подтверждает новую попытку.
      mock.controls.drop.clear();
      mock.controls.barrierConfirmed = true;
      await runCommand(rig.api, "open");
      await until(() => mock.count(ACQUIRE) === 2, "acquire(T2)");
      const token2 = mock.received(ACQUIRE)[1].params.question_token;
      await until(() => rig.env.overlays.length === 1, "защищённый overlay");
      assert.match(rig.statusText(), /защищено Herdr/);

      const releasesBefore = mock.count(RELEASE);
      await rig.api.emit("turn_start", { type: "turn_start" });
      await rig.api.emit("agent_end", { type: "agent_end" });
      await settle(40);
      assert.equal(mock.count(RELEASE), releasesBefore, "волны не отправляют ни одного release");
      assert.equal(mock.guard().question_tokens["q-guard"], token2, "question_tokens[Q] == T2");
      assert.equal(mock.guard().closed, true, "closed == true");
    });
  });
});

test("fail-open (п.2): отклонённый сервером release не считается успехом", async () => {
  await withMock(async (mock) => {
    const stateDir = tempDir();
    const cwd = tempDir("cwd-");
    await withEnv(herdrEnv(stateDir, mock), async () => {
      const rig = createGuardRig({ mock, stateDir, cwd, session: createSession(cwd) });
      mock.controls.barrierConfirmed = false;
      const controller = new AbortController();
      const invoke = rig.api.invokeTool("ask_user", validParams(), { signal: controller.signal });
      await until(() => rig.env.overlays.length === 1, "диалог без подтверждённого барьера");
      assert.match(rig.statusText(), /изоляция не подтверждена/);

      // Сервер отклоняет фоновый release по устаревшему токену; вопрос не
      // разрешён, поэтому ветка S4 терминальна и гейт не открыт.
      mock.override(RELEASE, (params, ctx) => {
        ctx.replyError("input_guard_stale", "устаревший токен");
        return true;
      });
      await until(() => mock.received(STATUS).length >= 1, "сверка status после отказа");
      await settle(40);

      assert.match(
        rig.statusText(),
        /изоляция не подтверждена/,
        "отклонённый release не переводит индикацию в «без изоляции Herdr»",
      );
      assert.equal(mock.guard().closed, true, "гейт не открыт");

      await rig.api.emit("turn_start", { type: "turn_start" });
      await settle(20);
      assert.match(rig.statusText(), /изоляция не подтверждена/, "повторов нет");

      controller.abort();
      await invoke;
    });
  });
});

test("fail-open (п.2): успешный повтор волной переводит индикацию в «без изоляции Herdr»", async () => {
  await withMock(async (mock) => {
    const stateDir = tempDir();
    const cwd = tempDir("cwd-");
    await withEnv(herdrEnv(stateDir, mock), async () => {
      const rig = createGuardRig({ mock, stateDir, cwd, session: createSession(cwd) });
      mock.controls.barrierConfirmed = false;
      mock.controls.drop.add(RELEASE);
      const controller = new AbortController();
      const invoke = rig.api.invokeTool("ask_user", validParams(), { signal: controller.signal });
      await until(() => rig.env.overlays.length === 1, "диалог без подтверждённого барьера");
      assert.match(rig.statusText(), /изоляция не подтверждена/);
      await until(() => mock.count(RELEASE) >= 3, "первичный release упал по сети", 5000);
      await settle(20);
      assert.match(rig.statusText(), /изоляция не подтверждена/, "до волны индикация не меняется");

      // Сеть восстановилась: волна повторяет release и открывает гейт.
      mock.controls.drop.clear();
      await rig.api.emit("turn_start", { type: "turn_start" });
      await until(() => mock.guard() === null, "повтор волной снял guard");
      await settle(20);
      assert.match(rig.statusText(), /без изоляции Herdr/, "индикация после успешного повтора");

      controller.abort();
      await invoke;
    });
  });
});
