/**
 * §12.1 п. 1 — белый список RPC, wire и Windows endpoint (`M-09-9`, `M-09-7`),
 * п. 8 — вне Herdr и не-TUI режимы. Пакет работает против mock-сервера Herdr
 * на настоящем Unix-сокете (`drivers/herdr-guard.mjs`).
 */

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { GUARD_METHODS, startGuardMock } from "../drivers/herdr-guard.mjs";
import {
  assertNoWideRelease,
  computeGuardId,
  computeScopeKey,
  createGuardRig,
  createSession,
  guardModule,
  readJson,
  runCommand,
  rawCall,
  settle,
  until,
  validParams,
  withEnv,
} from "../drivers/guard-rig.mjs";
import { loadBuiltExtension } from "../drivers/loader.mjs";
import { ROOT } from "../drivers/paths.mjs";
import { createRpcUiDouble } from "../drivers/rpc.mjs";
import { createExtensionApiDouble } from "../drivers/extension-api.mjs";

const FIVE = [...GUARD_METHODS];
const PANE = "%1";

function tempDir(prefix = "pi-ask-user-guard-wire-") {
  return mkdtempSync(join(tmpdir(), prefix));
}

async function withMock(options, fn) {
  const mock = await startGuardMock({ paneId: PANE, ...options });
  try {
    return await fn(mock);
  } finally {
    // Ошибка пакета не должна проходить зелёной: ни один release не снимает
    // сразу все вопросы панели.
    assertNoWideRelease(mock);
    await mock.close();
  }
}

function herdrEnv(stateDir, mock, extra = {}) {
  return {
    PI_ASK_USER_STATE_DIR: stateDir,
    HERDR_ENV: "1",
    HERDR_SOCKET_PATH: mock.socketPath,
    HERDR_PANE_ID: PANE,
    ...extra,
  };
}

function assertWhitelist(mock) {
  const requests = mock.requests;
  assert.ok(requests.length >= 4, "наблюдается полный жизненный цикл RPC");
  for (const request of requests) {
    assert.equal(typeof request.id, "string", "у каждого сообщения есть строковый id");
    assert.ok(request.id.length > 0);
    assert.equal(typeof request.method, "string", "у каждого сообщения есть method");
    assert.ok(FIVE.includes(request.method), `метод вне белого списка: ${request.method}`);
    assert.equal(Object.hasOwn(request.params, "force"), false, `force в params ${request.method}`);
    for (const key of Object.keys(request.params)) assert.notEqual(key.toLowerCase(), "force");
  }
  assert.equal(mock.connections, mock.requests.length, "каждый RPC использует отдельное соединение");
  const forbidden = requests.filter(
    (request) =>
      request.method.startsWith("agent.") ||
      request.method.includes("clear") ||
      request.method.includes("report_agent") ||
      request.method === "pane.input_guard.clear",
  );
  assert.deepEqual(forbidden, [], "нет outbox RPC и нет pane.input_guard.clear");
}

test("M-09-9 (п.1): белый список RPC, wire и неизменность хранилища", async () => {
  await withMock({}, async (mock) => {
    const stateDir = tempDir();
    const cwd = tempDir("cwd-");
    const session = createSession(cwd);
    await withEnv(herdrEnv(stateDir, mock), async () => {
      const rig = createGuardRig({ mock, stateDir, cwd, session });
      const invoke = rig.api.invokeTool("ask_user", validParams());
      await until(() => rig.env.overlays.length === 1, "монтирование overlay");
      assert.match(rig.statusText(), /защищено Herdr/, "GuardHandle после подтверждённого acquire");

      const pendingBefore = readFileSync(join(stateDir, "pending.json"), "utf8");
      const questionBefore = readFileSync(join(stateDir, "questions", "q-guard.json"), "utf8");

      // Скрытие по Escape и возврат через /ask-user open не дают ни одного RPC.
      const before = mock.requests.length;
      rig.env.pressKey("\x1b");
      await runCommand(rig.api, "open");
      await settle();
      assert.equal(mock.requests.length, before, "Escape/open не создают RPC");

      rig.env.pressKey("\r");
      const { result } = await invoke;
      assert.equal(result.structuredContent.status, "answered");
      await mock.whenApplied("pane.input_guard.release");

      await rig.api.emit("session_shutdown", { type: "session_shutdown", reason: "reload" });
      await mock.whenApplied("pane.input_guard.detach");
      await rig.api.emit("session_start", { type: "session_start", reason: "reload" });
      await mock.whenApplied("pane.input_guard.status");
      await settle();

      assertWhitelist(mock);
      assert.deepEqual(
        [...new Set(mock.requests.map((request) => request.method))].sort(),
        ["pane.input_guard.acquire", "pane.input_guard.detach", "pane.input_guard.release", "pane.input_guard.status"],
        "пакет обращается только к разрешённым методам",
      );

      // `pending.json` и `questions/<id>.json` не меняются и не получают inputGuardId.
      assert.equal(readFileSync(join(stateDir, "pending.json"), "utf8"), pendingBefore);
      assert.equal(readFileSync(join(stateDir, "questions", "q-guard.json"), "utf8"), questionBefore);
      for (const name of ["pending.json", "questions/q-guard.json", "resolutions/q-guard.json"]) {
        assert.equal(readFileSync(join(stateDir, name), "utf8").includes("inputGuardId"), false, `${name} без inputGuardId`);
      }
    });
  });
});

test("M-09-9 (п.1): белый список клиента — ровно пять методов", async () => {
  await withMock({}, async (mock) => {
    const client = guardModule.createInputGuardClient(
      { HERDR_ENV: "1", HERDR_SOCKET_PATH: mock.socketPath, HERDR_PANE_ID: PANE },
      "linux",
    );
    const methodKeys = Object.keys(client).filter((key) => typeof client[key] === "function");
    assert.deepEqual(methodKeys.sort(), FIVE.map((m) => m.split(".").at(-1)).sort());
    assert.equal(Object.hasOwn(client, "clear"), false);
    assert.equal(Object.hasOwn(client, "reportAgent"), false);
    const mutation = {
      pane_id: PANE,
      scope_key: "s-wire",
      question_id: "q-wire",
      guard_id: "g-wire",
      owner_pid: process.pid,
      question_token: "t-wire",
    };
    await client.acquire(mutation);
    await client.adopt({ ...mutation, question_id: "q-wire-2", question_token: "t-wire-2" });
    await client.release({ pane_id: PANE, question_id: "q-wire", owner_pid: process.pid, guard_id: "g-wire", question_token: "t-wire", force: true });
    await client.detach({ pane_id: PANE, guard_id: "g-wire", reason: "process_exit", owner_pid: process.pid });
    await client.status({ pane_id: PANE });
    await client.adopt({ ...mutation, question_id: "q-wire-3", question_token: "t-wire-3", force: true });
    assert.deepEqual([...new Set(mock.requests.map((r) => r.method))].sort(), [...FIVE].sort(), "множество методов строго равно пяти");
    for (const request of mock.requests) {
      assert.equal(typeof request.id, "string");
      assert.equal(Object.hasOwn(request.params, "force"), false, "force отфильтрован даже при прямом вызове");
    }
    // Серверное правило [AIG-4]: сырой кадр с `force` отклоняется `invalid_request`.
    const guardBefore = mock.guard();
    const raw = await rawCall(mock.socketPath, {
      id: "raw-force",
      method: "pane.input_guard.release",
      params: { pane_id: PANE, question_id: "q-wire", guard_id: "g-wire", owner_pid: process.pid, force: true },
    });
    assert.equal(raw.error?.code, "invalid_request");
    assert.deepEqual(mock.guard(), guardBefore, "отклонённый кадр не изменил guard");
  });
});

test("M-09-9 (п.1): ответы с чужим id и без id игнорируются", async () => {
  await withMock({}, async (mock) => {
    mock.controls.noise.push(
      { id: "foreign", result: { released: true, state: "released", already_released: true } },
      { result: { state: "released", already_released: true, barrier_confirmed: false } },
      { id: 42, result: { state: "released", already_released: true } },
    );
    const stateDir = tempDir();
    const cwd = tempDir("cwd-");
    await withEnv(herdrEnv(stateDir, mock), async () => {
      const rig = createGuardRig({ mock, stateDir, cwd, session: createSession(cwd) });
      const invoke = rig.api.invokeTool("ask_user", validParams());
      await until(() => rig.env.overlays.length === 1, "монтирование overlay");
      assert.match(rig.statusText(), /защищено Herdr/, "чужие кадры не изменили результат acquire");
      assert.equal(rig.customCalls.length, 1);
      assert.equal(mock.count("pane.input_guard.acquire"), 1, "нет повтора acquire");

      rig.env.pressKey("\r");
      const { result } = await invoke;
      assert.equal(result.structuredContent.status, "answered");
      await mock.whenApplied("pane.input_guard.release");
      await settle();
      assert.equal(mock.guard(), null, "мок применил release");
      assert.equal(mock.replies.filter((reply) => reply.result?.released === true).length >= 1, true);
    });
  });
});

test("M-09-7 (п.1): invalid_request старого Herdr открывает LegacyHandle после roundtrip", async () => {
  await withMock({}, async (mock) => {
    mock.controls.legacy = true;
    const stateDir = tempDir();
    const cwd = tempDir("cwd-");
    await withEnv(herdrEnv(stateDir, mock), async () => {
      const rig = createGuardRig({ mock, stateDir, cwd, session: createSession(cwd) });
      const invoke = rig.api.invokeTool("ask_user", validParams());
      await until(() => rig.env.overlays.length === 1, "монтирование overlay");
      assert.match(rig.statusText(), /без изоляции Herdr/);
      assert.deepEqual(mock.methods(), ["acquire"], "один roundtrip acquire без повторов");
      rig.assertNoOverlayErrors();

      rig.env.pressKey("\r");
      const { result } = await invoke;
      assert.equal(result.structuredContent.status, "answered");
      await until(() => mock.count("pane.input_guard.release") === 1, "release из финализатора в LegacyHandle");
      await settle();
      assert.deepEqual(mock.methods(), ["acquire", "release"], "ошибка release не ретраится");
      assert.equal(rig.eventsOf("herdr:blocked").filter((event) => event.active === false).length, 1);
    });
  });
});

test("M-09-7 (п.1, п.8): HERDR_ENV !== \"1\" — соединение не открывается", async () => {
  await withMock({}, async (mock) => {
    const stateDir = tempDir();
    const cwd = tempDir("cwd-");
    // Сокет и панель заданы, но HERDR_ENV не равен "1".
    await withEnv(
      { PI_ASK_USER_STATE_DIR: stateDir, HERDR_SOCKET_PATH: mock.socketPath, HERDR_PANE_ID: PANE },
      async () => {
        const rig = createGuardRig({ mock, stateDir, cwd, session: createSession(cwd) });
        const invoke = rig.api.invokeTool("ask_user", validParams());
        await until(() => rig.env.overlays.length === 1, "монтирование overlay");
        rig.env.pressKey("\r");
        const { result } = await invoke;
        assert.equal(result.structuredContent.status, "answered");
        await settle(80);
        assert.equal(mock.connections, 0, "ни одного сетевого подключения");
        assert.equal(mock.requests.length, 0);
        rig.assertNoOverlayErrors();
      },
    );
    // То же при сокете без панели (свежее состояние: первый блок уже разрешил вопрос).
    const stateDir2 = tempDir();
    const cwd2 = tempDir("cwd-");
    await withEnv(
      { PI_ASK_USER_STATE_DIR: stateDir2, HERDR_ENV: "1", HERDR_SOCKET_PATH: mock.socketPath },
      async () => {
        const rig = createGuardRig({ mock, stateDir: stateDir2, cwd: cwd2, session: createSession(cwd2) });
        const invoke = rig.api.invokeTool("ask_user", validParams());
        await until(() => rig.env.overlays.length === 1, "монтирование overlay");
        assert.match(rig.statusText(), /без изоляции Herdr/);
        await settle(50);
        assert.equal(mock.connections, 0);
        rig.env.pressKey("\r");
        const { result } = await invoke;
        assert.equal(result.structuredContent.status, "answered");
      },
    );
  });
});

test("M-09-7 (п.8): вне tui (rpc/print/json) — ни одного подключения", async () => {
  await withMock({}, async (mock) => {
    for (const mode of ["rpc", "print", "json"]) {
      const stateDir = tempDir();
      const cwd = tempDir("cwd-");
      await withEnv(herdrEnv(stateDir, mock, { PI_COORDINATOR_TASK_DIR: undefined }), async () => {
        let rig;
        if (mode === "rpc") {
          const ui = createRpcUiDouble();
          rig = createGuardRig({ mock, stateDir, cwd, mode, ui, session: createSession(cwd) });
        } else {
          rig = createGuardRig({ mock, stateDir, cwd, mode, session: createSession(cwd) });
        }
        const invoke = rig.api.invokeTool("ask_user", { ...validParams(), question_id: `q-${mode}` });
        if (mode === "rpc") {
          await until(() => rig.ui.pendingCount() === 1, "RPC-диалог");
          rig.ui.respond(rig.ui.requests[0].options[0]);
        }
        const { result } = await invoke;
        assert.equal(
          result.structuredContent.status,
          mode === "rpc" ? "answered" : "waiting_user",
          `режим ${mode}`,
        );
        await settle(80);
        assert.equal(mock.connections, 0, `режим ${mode}: ни одного подключения`);
      });
    }
  });
});

test("M-09-9 (п.1): Windows endpoint и детерминированный guard_id", async () => {
  assert.equal(guardModule.computeInputGuardSocketEndpoint("herdr", "win32"), String.raw`\\.\pipe\herdr`);
  assert.equal(guardModule.computeInputGuardSocketEndpoint("/tmp/herdr.sock", "linux"), "/tmp/herdr.sock");
  assert.equal(guardModule.computeInputGuardSocketEndpoint("herdr", "darwin"), "herdr");

  // Другой экземпляр модуля и «перезагрузка»: то же значение.
  const fresh = await import(new URL("dist/index.js?instance=2", `file://${ROOT}/`).href);
  const scopeKey = computeScopeKey("/tmp/guard-scope");
  const expected = computeGuardId("%1", scopeKey);
  assert.match(expected, /^g-[0-9a-f]{48}$/);
  assert.equal(fresh.computeGuardId("%1", scopeKey), expected);
  assert.equal(fresh.computeScopeKey("/tmp/guard-scope"), scopeKey);
});
