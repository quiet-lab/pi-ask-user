/**
 * Фальшивый набор восстановления (RECOVERY-4).
 *
 * Проверяет наблюдаемое поведение пакета через публичные границы: двойник
 * Extension API, двойник сессии (ветви, JSONL, context-хук), файлы состояния
 * как внешний контракт и двойники часов. Внутренние модули `src/` не
 * импортируются; события ожидаются от источников, без polling/таймеров.
 */

import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmdirSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { installClockDoubles } from "../drivers/clocks.mjs";
import { createExtensionApiDouble, createToolContextDouble } from "../drivers/extension-api.mjs";
import { loadBuiltExtension } from "../drivers/loader.mjs";
import {
  applyContextHook,
  assistantMessageWithToolCall,
  createSessionDouble,
} from "../drivers/session.mjs";
import { createRpcUiDouble } from "../drivers/rpc.mjs";
import { createTuiDouble, createTuiUiDouble } from "../drivers/tui.mjs";
import { ROOT } from "../drivers/paths.mjs";

const { defaultExport } = await loadBuiltExtension(ROOT);

const ENV_KEYS = [
  "PI_ASK_USER_STATE_DIR",
  "PI_COORDINATOR_TASK_DIR",
  "PI_COORDINATOR_TASK",
  "HERDR_WORKSPACE_ID",
  "HERDR_TAB_ID",
  "HERDR_PANE_ID",
  "HOME",
];

/** Изолирует переменные окружения маршрутизации на время выполнения `fn`. */
async function withEnv(overrides, fn) {
  const saved = {};
  for (const key of ENV_KEYS) saved[key] = process.env[key];
  try {
    for (const key of ENV_KEYS) {
      if (overrides[key] === undefined) delete process.env[key];
      else process.env[key] = overrides[key];
    }
    return await fn();
  } finally {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
}

function tempDir(prefix = "pi-ask-user-recovery-") {
  return mkdtempSync(join(tmpdir(), prefix));
}

function validParams(overrides = {}) {
  return {
    question_id: "q-recovery",
    topic: "Хранение решения",
    step: "Подготовка реализации",
    context: "Полный контекст вопроса без сокращения.",
    docs: "По документам: найденное решение отсутствует.",
    question: "Какой вариант использовать?",
    options: [
      { id: "task-state", label: "Сохранить в состоянии задачи", consequence: "Переживёт перезапуск", recommended: true },
      { id: "session-only", label: "Сохранить только в сессии", consequence: "Не переживёт перезапуск", recommended: false },
    ],
    ...overrides,
  };
}

function recordingUi() {
  const calls = [];
  const noop = () => {};
  return {
    calls,
    select: async (...args) => {
      calls.push(["select", ...args]);
      return undefined;
    },
    confirm: async (...args) => {
      calls.push(["confirm", ...args]);
      return true;
    },
    input: async (...args) => {
      calls.push(["input", ...args]);
      return undefined;
    },
    notify: (...args) => calls.push(["notify", ...args]),
    onTerminalInput: () => noop,
    setStatus: noop,
    setWorkingMessage: noop,
    setWorkingVisible: noop,
    setWorkingIndicator: noop,
    setHiddenThinkingLabel: noop,
    setWidget: noop,
    setFooter: noop,
    setHeader: noop,
    setTitle: noop,
    custom: async (...args) => {
      calls.push(["custom", ...args]);
      return undefined;
    },
    pasteToEditor: noop,
    setEditorText: noop,
    getEditorText: () => "",
    editor: async (...args) => {
      calls.push(["editor", ...args]);
      return undefined;
    },
    addAutocompleteProvider: () => noop,
    setEditorComponent: noop,
    getEditorComponent: () => undefined,
    theme: {},
    getAllThemes: () => [],
    getTheme: () => undefined,
    setTheme: () => ({ success: true }),
    getToolsExpanded: () => true,
    setToolsExpanded: noop,
  };
}

function newApi(options = {}) {
  return createExtensionApiDouble({
    mode: options.mode ?? "print",
    cwd: options.cwd ?? "/tmp/pi-ask-user-work",
    hasUI: (options.mode ?? "print") === "tui" || (options.mode ?? "print") === "rpc",
    ui: options.ui ?? recordingUi(),
    sessionManager: options.sessionManager ?? null,
  });
}

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function questionRecord(stateDir, id) {
  const path = join(stateDir, "questions", `${id}.json`);
  return existsSync(path) ? readJson(path) : null;
}

function resolutionRecord(stateDir, id) {
  const path = join(stateDir, "resolutions", `${id}.json`);
  return existsSync(path) ? readJson(path) : null;
}

/** Собирает неизменяемый исход-ответ по сохранённому вопросу. */
function answerResolution(stateDir, questionId, optionId = "task-state") {
  const question = questionRecord(stateDir, questionId);
  assert.ok(question, `вопрос ${questionId} сохранён`);
  const option = question.question.options.find((candidate) => candidate.id === optionId);
  return {
    schema: "ask_user/v1",
    type: "resolution",
    kind: "answer",
    question_id: questionId,
    workspace: question.workspace,
    task: question.task,
    idempotency_key: question.idempotency_key,
    resolution_id: `res-${"a".repeat(64)}`,
    answer: { kind: "option", option_id: option.id, label: option.label },
    source: "main",
    submitted_at: new Date().toISOString(),
  };
}

/** Собирает неизменяемый исход-отзыв по сохранённому вопросу. */
function withdrawnResolution(stateDir, questionId, reason = "передумал") {
  const question = questionRecord(stateDir, questionId);
  assert.ok(question, `вопрос ${questionId} сохранён`);
  return {
    schema: "ask_user/v1",
    type: "resolution",
    kind: "withdrawn",
    question_id: questionId,
    workspace: question.workspace,
    task: question.task,
    idempotency_key: question.idempotency_key,
    resolution_id: `res-${"b".repeat(64)}`,
    reason,
    source: "main",
    submitted_at: new Date().toISOString(),
  };
}

function writeResolutionFile(stateDir, questionId, resolution) {
  mkdirSync(join(stateDir, "resolutions"), { recursive: true });
  writeFileSync(join(stateDir, "resolutions", `${questionId}.json`), JSON.stringify(resolution), "utf8");
}

function customEntries(session, customType) {
  return session.getEntries().filter((entry) => entry.type === "custom" && entry.customType === customType);
}

/** Ожидание одного вызова `sendMessage` от источника (без таймеров). */
function whenSent(api) {
  return new Promise((resolve) => {
    const original = api.sendMessage.bind(api);
    api.sendMessage = (message, options) => {
      original(message, options);
      resolve();
    };
  });
}

// ---------------------------------------------------------------------------
// S-01: внешний ответ доставляется без polling, watcher и разовое чтение
// ---------------------------------------------------------------------------

test("S-01-2 / S-05-1: внешний ответ доставляется одним sendMessage через watcher", async () => {
  const stateDir = tempDir();
  const cwd = tempDir("cwd-");
  const session = createSessionDouble({ cwd, sessionFile: join(cwd, "session.jsonl") });
  await withEnv({ PI_ASK_USER_STATE_DIR: stateDir, HERDR_WORKSPACE_ID: "w-s01" }, async () => {
    const api = newApi({ mode: "rpc", cwd, sessionManager: session });
    defaultExport(api);
    const { result } = await api.invokeTool("ask_user", validParams());
    // Двойник RPC отменяет диалог: вопрос остаётся ожидающим без активного
    // `execute()`, поэтому внешний ответ доставляется одним sendMessage.
    assert.equal(result.structuredContent.status, "aborted");

    const sent = whenSent(api);
    writeResolutionFile(stateDir, "q-recovery", answerResolution(stateDir, "q-recovery"));
    await sent;

    assert.equal(api.sentMessages.length, 1);
    assert.equal(api.sentMessages[0].options.triggerTurn, true);
    assert.equal(api.sentMessages[0].message.customType, "ask_user.answer");
    assert.equal(customEntries(session, "ask_user.answer").length, 1);
  });
});

test("S-01-1: существующий исход обрабатывается один раз при восстановлении", async () => {
  const stateDir = tempDir();
  const cwd = tempDir("cwd-");
  const session = createSessionDouble({ cwd, sessionFile: join(cwd, "session.jsonl") });

  await withEnv({ PI_ASK_USER_STATE_DIR: stateDir, HERDR_WORKSPACE_ID: "w-s01-pre" }, async () => {
    const api = newApi({ mode: "print", cwd, sessionManager: session });
    defaultExport(api);
    await api.invokeTool("ask_user", validParams());
    writeResolutionFile(stateDir, "q-recovery", answerResolution(stateDir, "q-recovery"));
  });

  await withEnv({ PI_ASK_USER_STATE_DIR: stateDir, HERDR_WORKSPACE_ID: "w-s01-pre" }, async () => {
    const api = newApi({ mode: "tui", cwd, sessionManager: session });
    defaultExport(api);
    await api.emit("session_start", { type: "session_start", reason: "reload" });
    assert.equal(api.sentMessages.length, 1);
    assert.equal(customEntries(session, "ask_user.answer").length, 1);

    await api.emit("session_start", { type: "session_start", reason: "reload" });
    assert.equal(api.sentMessages.length, 1, "повторная проверка не создаёт второе сообщение");
    assert.equal(customEntries(session, "ask_user.answer").length, 1);
  });
});

test("S-01-3: повторный session_start не создаёт дублирующего ожидания", async () => {
  const stateDir = tempDir();
  const cwd = tempDir("cwd-");
  const session = createSessionDouble({ cwd, sessionFile: join(cwd, "session.jsonl") });
  await withEnv({ PI_ASK_USER_STATE_DIR: stateDir, HERDR_WORKSPACE_ID: "w-s01-dup" }, async () => {
    const api = newApi({ mode: "rpc", cwd, sessionManager: session });
    defaultExport(api);
    await api.invokeTool("ask_user", validParams());

    await api.emit("session_start", { type: "session_start", reason: "reload" });
    await api.emit("session_start", { type: "session_start", reason: "reload" });

    const sent = whenSent(api);
    writeResolutionFile(stateDir, "q-recovery", answerResolution(stateDir, "q-recovery"));
    await sent;

    assert.equal(api.sentMessages.length, 1, "ровно один активный watcher и одно сообщение");
    assert.equal(customEntries(session, "ask_user.answer").length, 1);
  });
});

test("S-01-4: в print/json фоновое ожидание отсутствует", async () => {
  const cwd = tempDir("cwd-");
  for (const mode of ["print", "json"]) {
    const stateDir = tempDir();
    await withEnv({ PI_ASK_USER_STATE_DIR: stateDir, HERDR_WORKSPACE_ID: "w-s01-batch" }, async () => {
      const api = newApi({ mode, cwd });
      defaultExport(api);
      const { result } = await api.invokeTool("ask_user", validParams());
      assert.equal(result.structuredContent.status, "waiting_user");
      assert.equal(result.terminate, true);
      // В пакетном режиме ответ доставляется результатом повторного вызова, а
      // не фоновым watcher: запись исхода не порождает sendMessage.
      writeResolutionFile(stateDir, "q-recovery", answerResolution(stateDir, "q-recovery"));
      assert.equal(api.sentMessages.length, 0);
      const repeat = await api.invokeTool("ask_user", validParams());
      assert.equal(repeat.result.structuredContent.status, "already_answered");
    });
  }
});

test("S-01-5 / X-04-2: потерянное событие файловой системы находит ответ без таймеров", async () => {
  const clocks = installClockDoubles();
  try {
    const stateDir = tempDir();
    const cwd = tempDir("cwd-");
    const session = createSessionDouble({ cwd, sessionFile: join(cwd, "session.jsonl") });
    await withEnv({ PI_ASK_USER_STATE_DIR: stateDir, HERDR_WORKSPACE_ID: "w-s01-lost" }, async () => {
      const api = newApi({ mode: "rpc", cwd, sessionManager: session });
      defaultExport(api);
      await api.invokeTool("ask_user", validParams());

      // Событие watcher «потеряно»: проверку выполняет следующий жизненный цикл.
      writeResolutionFile(stateDir, "q-recovery", answerResolution(stateDir, "q-recovery"));
      await api.emit("agent_settled", { type: "agent_settled", aborted: false });

      assert.equal(api.sentMessages.length, 1);
      assert.equal(api.sentMessages[0].options.triggerTurn, true);
      assert.equal(customEntries(session, "ask_user.answer").length, 1);
    });
    assert.equal(clocks.count(), 0, "ожидание ответа не использует setTimeout/setInterval");
  } finally {
    clocks.restore();
  }
});

// ---------------------------------------------------------------------------
// S-02 / S-03 / A-02: ветвление, импорт и отложенная доставка
// ---------------------------------------------------------------------------

test("A-02 / S-02-2 / S-02-3: ответ при активной ветви без вопроса откладывается до возврата", async () => {
  const stateDir = tempDir();
  const cwd = tempDir("cwd-");
  const session = createSessionDouble({ cwd, sessionFile: join(cwd, "session.jsonl") });
  const root = session.appendMessage({
    role: "user",
    content: [{ type: "text", text: "начало" }],
    timestamp: Date.now(),
  });

  await withEnv({ PI_ASK_USER_STATE_DIR: stateDir, HERDR_WORKSPACE_ID: "w-a02" }, async () => {
    const api = newApi({ mode: "rpc", cwd, sessionManager: session });
    defaultExport(api);
    await api.invokeTool("ask_user", validParams());
    const questionLeafId = session.getLeafId();

    // Переход в ветвь без вопроса.
    session.branch(root.id);
    writeResolutionFile(stateDir, "q-recovery", answerResolution(stateDir, "q-recovery"));
    await api.emit("session_tree", { type: "session_tree", newLeafId: root.id, oldLeafId: questionLeafId });

    assert.equal(api.sentMessages.length, 0, "доставка отложена");
    assert.equal(customEntries(session, "ask_user.answer").length, 0, "запись ответа отложена");

    // Возврат в ветвь вопроса добавляет ровно одну запись и одно сообщение.
    session.branch(questionLeafId);
    await api.emit("session_tree", { type: "session_tree", newLeafId: questionLeafId, oldLeafId: root.id });

    assert.equal(api.sentMessages.length, 1);
    assert.equal(customEntries(session, "ask_user.answer").length, 1);
  });
});

test("S-02-1: восстановленный TUI-вопрос виден и доступен для ответа без активного execute", async () => {
  const stateDir = tempDir();
  const cwd = tempDir("cwd-");
  const sessionFile = join(cwd, "session.jsonl");
  const session = createSessionDouble({ cwd, sessionFile });

  await withEnv({ PI_ASK_USER_STATE_DIR: stateDir, HERDR_WORKSPACE_ID: "w-s02-1" }, async () => {
    const seed = newApi({ mode: "print", cwd, sessionManager: session });
    defaultExport(seed);
    await seed.invokeTool("ask_user", validParams());
  });

  await withEnv({ PI_ASK_USER_STATE_DIR: stateDir, HERDR_WORKSPACE_ID: "w-s02-1" }, async () => {
    const env = createTuiDouble({ width: 80, height: 40 });
    const ui = createTuiUiDouble(env);
    const api = newApi({ mode: "tui", cwd, ui, sessionManager: session });
    defaultExport(api);

    await api.emit("session_start", { type: "session_start", reason: "reload" });
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(env.overlays.length, 1, "вопрос снова показан в overlay после restart");

    // Enter выбирает рекомендованный первый вариант и принимает ответ.
    env.pressKey("\r");
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    assert.equal(api.sentMessages.length, 1, "ответ доставлен одним sendMessage");
    assert.equal(api.sentMessages[0].options.triggerTurn, true);
    assert.equal(api.sentMessages[0].message.customType, "ask_user.answer");
    assert.equal(customEntries(session, "ask_user.answer").length, 1);
    assert.ok(resolutionRecord(stateDir, "q-recovery"), "исход ответа создан");
  });
});

test("S-03-1: новая сессия импортирует вопрос один раз, а session_tree не импортирует", async () => {
  const stateDir = tempDir();
  const cwd = tempDir("cwd-");
  const sessionA = createSessionDouble({ cwd, sessionFile: join(cwd, "session-a.jsonl") });

  await withEnv({ PI_ASK_USER_STATE_DIR: stateDir, HERDR_WORKSPACE_ID: "w-s03" }, async () => {
    const seed = newApi({ mode: "print", cwd, sessionManager: sessionA });
    defaultExport(seed);
    await seed.invokeTool("ask_user", validParams());
  });

  await withEnv({ PI_ASK_USER_STATE_DIR: stateDir, HERDR_WORKSPACE_ID: "w-s03" }, async () => {
    const sessionB = createSessionDouble({ cwd, sessionFile: join(cwd, "session-b.jsonl") });
    const api = newApi({ mode: "tui", cwd, sessionManager: sessionB });
    defaultExport(api);

    await api.emit("session_start", { type: "session_start", reason: "resume" });
    assert.equal(customEntries(sessionB, "ask_user.question").length, 1);

    await api.emit("session_tree", { type: "session_tree", newLeafId: null, oldLeafId: null });
    assert.equal(customEntries(sessionB, "ask_user.question").length, 1, "session_tree не импортирует");
  });
});

test("S-03-2: возобновление той же сессии на ветви без вопроса не импортирует", async () => {
  const stateDir = tempDir();
  const cwd = tempDir("cwd-");
  const sessionFile = join(cwd, "session.jsonl");
  const session = createSessionDouble({ cwd, sessionFile });
  const root = session.appendMessage({
    role: "user",
    content: [{ type: "text", text: "корень" }],
    timestamp: Date.now(),
  });

  await withEnv({ PI_ASK_USER_STATE_DIR: stateDir, HERDR_WORKSPACE_ID: "w-s03-2" }, async () => {
    const seed = newApi({ mode: "print", cwd, sessionManager: session });
    defaultExport(seed);
    await seed.invokeTool("ask_user", validParams());

    // Возобновление на ветви без вопроса (session_file совпадает, вызова нет).
    session.branch(root.id);
    const api = newApi({ mode: "tui", cwd, sessionManager: session });
    defaultExport(api);
    await api.emit("session_start", { type: "session_start", reason: "resume" });

    assert.equal(customEntries(session, "ask_user.question").length, 1, "вопрос не импортирован повторно");
  });
});

test("S-04-1: недостающая запись вопроса восстанавливается при вызове ask_user в ветви", async () => {
  const stateDir = tempDir();
  const cwd = tempDir("cwd-");
  const sessionFile = join(cwd, "session.jsonl");

  await withEnv({ PI_ASK_USER_STATE_DIR: stateDir, HERDR_WORKSPACE_ID: "w-s04" }, async () => {
    const seedSession = createSessionDouble({ cwd, sessionFile });
    const seed = newApi({ mode: "print", cwd, sessionManager: seedSession });
    defaultExport(seed);
    await seed.invokeTool("ask_user", validParams());
  });

  await withEnv({ PI_ASK_USER_STATE_DIR: stateDir, HERDR_WORKSPACE_ID: "w-s04" }, async () => {
    // Та же сессия, но запись вопроса потеряна между claim и appendEntry:
    // в ветви есть вызов ask_user с этим question_id.
    const session = createSessionDouble({ cwd, sessionFile });
    session.appendMessage(assistantMessageWithToolCall({
      id: "call-q",
      name: "ask_user",
      arguments: validParams(),
    }));

    const api = newApi({ mode: "tui", cwd, sessionManager: session });
    defaultExport(api);
    await api.emit("session_start", { type: "session_start", reason: "resume" });

    assert.equal(customEntries(session, "ask_user.question").length, 1, "запись восстановлена один раз");
  });
});

test("S-03-3 / A-07-5: восстановление после отзыва не открывает вопрос, повтор даёт withdrawn", async () => {
  const stateDir = tempDir();
  const cwd = tempDir("cwd-");
  const session = createSessionDouble({ cwd, sessionFile: join(cwd, "session.jsonl") });

  await withEnv({ PI_ASK_USER_STATE_DIR: stateDir, HERDR_WORKSPACE_ID: "w-s03-3" }, async () => {
    const seed = newApi({ mode: "print", cwd, sessionManager: session });
    defaultExport(seed);
    await seed.invokeTool("ask_user", validParams());
    writeResolutionFile(stateDir, "q-recovery", withdrawnResolution(stateDir, "q-recovery", "отменён"));
  });

  await withEnv({ PI_ASK_USER_STATE_DIR: stateDir, HERDR_WORKSPACE_ID: "w-s03-3" }, async () => {
    const api = newApi({ mode: "tui", cwd, sessionManager: session });
    const events = [];
    api.events.on("herdr:blocked", (payload) => events.push(payload));
    defaultExport(api);

    await api.emit("session_start", { type: "session_start", reason: "reload" });
    assert.equal(api.sentMessages.length, 0, "отзыв не доставляется сообщением");
    assert.equal(customEntries(session, "ask_user.withdrawn").length, 1);

    api.events.emit("herdr:blocked:restore", { workspace: "w-s03-3", cwd });
    assert.equal(events.length, 0, "разрешённый вопрос не публикует active:true");

    const repeat = await api.invokeTool("ask_user", validParams());
    assert.equal(repeat.result.structuredContent.status, "withdrawn");
  });
});

// ---------------------------------------------------------------------------
// S-05 / S-06: доставка без активного execute ровно один раз
// ---------------------------------------------------------------------------

test("S-05-2: повторное восстановление доставленного ответа не создаёт второе сообщение", async () => {
  const stateDir = tempDir();
  const cwd = tempDir("cwd-");
  const session = createSessionDouble({ cwd, sessionFile: join(cwd, "session.jsonl") });

  await withEnv({ PI_ASK_USER_STATE_DIR: stateDir, HERDR_WORKSPACE_ID: "w-s05" }, async () => {
    const seed = newApi({ mode: "print", cwd, sessionManager: session });
    defaultExport(seed);
    await seed.invokeTool("ask_user", validParams());
    writeResolutionFile(stateDir, "q-recovery", answerResolution(stateDir, "q-recovery"));
  });

  await withEnv({ PI_ASK_USER_STATE_DIR: stateDir, HERDR_WORKSPACE_ID: "w-s05" }, async () => {
    const api = newApi({ mode: "rpc", cwd, sessionManager: session });
    defaultExport(api);

    await api.emit("session_start", { type: "session_start", reason: "reload" });
    assert.equal(api.sentMessages.length, 1);
    assert.equal(customEntries(session, "ask_user.answer").length, 1);

    await api.emit("session_start", { type: "session_start", reason: "reload" });
    assert.equal(api.sentMessages.length, 1, "отметка доставки исключает повтор");
    assert.equal(customEntries(session, "ask_user.answer").length, 1);
  });
});

test("S-06-1: доставленный ответ не закрывает сессию и не завершает задачу", async () => {
  const stateDir = tempDir();
  const cwd = tempDir("cwd-");
  const session = createSessionDouble({ cwd, sessionFile: join(cwd, "session.jsonl") });

  await withEnv({ PI_ASK_USER_STATE_DIR: stateDir, HERDR_WORKSPACE_ID: "w-s06" }, async () => {
    const seed = newApi({ mode: "print", cwd, sessionManager: session });
    defaultExport(seed);
    await seed.invokeTool("ask_user", validParams());
    writeResolutionFile(stateDir, "q-recovery", answerResolution(stateDir, "q-recovery"));

    const api = newApi({ mode: "rpc", cwd, sessionManager: session });
    let shutdownCalls = 0;
    api.shutdown = () => {
      shutdownCalls += 1;
    };
    defaultExport(api);
    await api.emit("session_start", { type: "session_start", reason: "reload" });

    assert.equal(api.sentMessages.length, 1);
    assert.equal(shutdownCalls, 0, "расширение не закрывает сессию");
  });
});

// ---------------------------------------------------------------------------
// S-07…S-11: обязательный context-хук для оборванных вызовов
// ---------------------------------------------------------------------------

async function applyContextForStoredQuestion({ stateDir, cwd, session, messages, mode = "tui" }) {
  const api = newApi({ mode, cwd, sessionManager: session });
  defaultExport(api);
  const handlers = [...api.handlers.get("context")];
  return applyContextHook(handlers, messages, createToolContextDouble(api));
}

function toolResultDetails(result, index) {
  return result.messages[index].details;
}

test("S-07-1: несколько оборванных вызовов вставляют результат после своего сообщения", async () => {
  const stateDir = tempDir();
  const cwd = tempDir("cwd-");
  const session = createSessionDouble({ cwd, sessionFile: join(cwd, "session.jsonl") });
  await withEnv({ PI_ASK_USER_STATE_DIR: stateDir, HERDR_WORKSPACE_ID: "w-ctx" }, async () => {
    const seed = newApi({ mode: "print", cwd, sessionManager: session });
    defaultExport(seed);
    await seed.invokeTool("ask_user", validParams());

    const messageA = assistantMessageWithToolCall({ id: "call-a", name: "ask_user", arguments: validParams() });
    const messageB = assistantMessageWithToolCall({ id: "call-b", name: "ask_user", arguments: validParams() });
    const original = [messageA, messageB];
    const result = await applyContextForStoredQuestion({ stateDir, cwd, session, messages: structuredClone(original) });

    assert.equal(original.length, 2, "исходный список не изменён");
    assert.equal(result.messages.length, 4);
    assert.equal(result.messages[0].content[0].id, "call-a");
    assert.equal(result.messages[1].role, "toolResult");
    assert.equal(result.messages[1].toolCallId, "call-a");
    assert.equal(result.messages[2].content[0].id, "call-b");
    assert.equal(result.messages[3].role, "toolResult");
    assert.equal(result.messages[3].toolCallId, "call-b");
    assert.equal(result.messages[1].toolName, "ask_user");
  });
});

test("S-09-1: штатно сохранённый toolResult не дополняется вторым результатом", async () => {
  const stateDir = tempDir();
  const cwd = tempDir("cwd-");
  const session = createSessionDouble({ cwd, sessionFile: join(cwd, "session.jsonl") });
  await withEnv({ PI_ASK_USER_STATE_DIR: stateDir, HERDR_WORKSPACE_ID: "w-ctx" }, async () => {
    const seed = newApi({ mode: "print", cwd, sessionManager: session });
    defaultExport(seed);
    await seed.invokeTool("ask_user", validParams());

    const assistant = assistantMessageWithToolCall({ id: "call-1", name: "ask_user", arguments: validParams() });
    const storedResult = {
      role: "toolResult",
      toolCallId: "call-1",
      toolName: "ask_user",
      content: [{ type: "text", text: "aborted" }],
      isError: true,
      timestamp: Date.now(),
    };
    const result = await applyContextForStoredQuestion({
      stateDir,
      cwd,
      session,
      messages: [assistant, storedResult],
    });

    assert.equal(result.messages.length, 2, "второй результат не вставляется");
  });
});

test("S-09-2: чужой оборванный вызов не получает синтетического результата", async () => {
  const stateDir = tempDir();
  const cwd = tempDir("cwd-");
  const session = createSessionDouble({ cwd, sessionFile: join(cwd, "session.jsonl") });
  await withEnv({ PI_ASK_USER_STATE_DIR: stateDir, HERDR_WORKSPACE_ID: "w-ctx" }, async () => {
    const seed = newApi({ mode: "print", cwd, sessionManager: session });
    defaultExport(seed);
    await seed.invokeTool("ask_user", validParams());

    const assistant = {
      ...assistantMessageWithToolCall({ id: "call-ask", name: "ask_user", arguments: validParams() }),
    };
    assistant.content = [
      { type: "toolCall", id: "call-ask", name: "ask_user", arguments: validParams() },
      { type: "toolCall", id: "call-read", name: "read_file", arguments: { path: "/x" } },
    ];
    const result = await applyContextForStoredQuestion({
      stateDir,
      cwd,
      session,
      messages: [assistant],
    });

    // Один синтетический результат только для ask_user, после сообщения.
    assert.equal(result.messages.length, 2);
    assert.equal(result.messages[1].toolCallId, "call-ask");
    assert.ok(!result.messages.some((message) => message.role === "toolResult" && message.toolCallId === "call-read"));
  });
});

test("S-08-1: dangling toolCall с сохранённым ответом вставляет answered с полями", async () => {
  const stateDir = tempDir();
  const cwd = tempDir("cwd-");
  const session = createSessionDouble({ cwd, sessionFile: join(cwd, "session.jsonl") });
  await withEnv({ PI_ASK_USER_STATE_DIR: stateDir, HERDR_WORKSPACE_ID: "w-ctx" }, async () => {
    const seed = newApi({ mode: "print", cwd, sessionManager: session });
    defaultExport(seed);
    await seed.invokeTool("ask_user", validParams());
    writeResolutionFile(stateDir, "q-recovery", answerResolution(stateDir, "q-recovery"));

    const assistant = assistantMessageWithToolCall({ id: "call-1", name: "ask_user", arguments: validParams() });
    const result = await applyContextForStoredQuestion({ stateDir, cwd, session, messages: [assistant] });

    const details = toolResultDetails(result, 1);
    assert.equal(result.messages[1].role, "toolResult");
    assert.equal(result.messages[1].toolCallId, "call-1");
    assert.equal(result.messages[1].toolName, "ask_user");
    assert.equal(result.messages[1].isError, false);
    assert.equal(details.status, "answered");
    assert.equal(details.question_id, "q-recovery");
    assert.equal(details.answer.option_id, "task-state");
    assert.ok(details.answer_id);
  });
});

test("S-08-2: dangling toolCall после отзыва вставляет withdrawn с причиной", async () => {
  const stateDir = tempDir();
  const cwd = tempDir("cwd-");
  const session = createSessionDouble({ cwd, sessionFile: join(cwd, "session.jsonl") });
  await withEnv({ PI_ASK_USER_STATE_DIR: stateDir, HERDR_WORKSPACE_ID: "w-ctx" }, async () => {
    const seed = newApi({ mode: "print", cwd, sessionManager: session });
    defaultExport(seed);
    await seed.invokeTool("ask_user", validParams());
    writeResolutionFile(stateDir, "q-recovery", withdrawnResolution(stateDir, "q-recovery", "отменён"));

    const assistant = assistantMessageWithToolCall({ id: "call-2", name: "ask_user", arguments: validParams() });
    const result = await applyContextForStoredQuestion({ stateDir, cwd, session, messages: [assistant] });

    const details = toolResultDetails(result, 1);
    assert.equal(result.messages[1].isError, true);
    assert.equal(details.status, "withdrawn");
    assert.equal(details.answer, undefined);
    assert.ok(result.messages[1].content[0].text.includes("отменён"));
  });
});

test("S-10-1: dangling toolCall без ответа вставляет waiting_user с isError:true и группой вопроса", async () => {
  const stateDir = tempDir();
  const cwd = tempDir("cwd-");
  const session = createSessionDouble({ cwd, sessionFile: join(cwd, "session.jsonl") });
  await withEnv({ PI_ASK_USER_STATE_DIR: stateDir, HERDR_WORKSPACE_ID: "w-ctx" }, async () => {
    const seed = newApi({ mode: "print", cwd, sessionManager: session });
    defaultExport(seed);
    await seed.invokeTool("ask_user", validParams());

    const assistant = assistantMessageWithToolCall({ id: "call-3", name: "ask_user", arguments: validParams() });
    const result = await applyContextForStoredQuestion({ stateDir, cwd, session, messages: [assistant] });

    const details = toolResultDetails(result, 1);
    assert.equal(result.messages[1].isError, true);
    assert.equal(details.status, "waiting_user");
    assert.equal(details.question_id, "q-recovery");
    assert.equal(details.answer, undefined);
    assert.equal(details.terminate, undefined);
  });
});

test("S-10-2: оборванный вызов без сохранённого вопроса вставляет error без группы", async () => {
  const stateDir = tempDir();
  const cwd = tempDir("cwd-");
  const session = createSessionDouble({ cwd, sessionFile: join(cwd, "session.jsonl") });
  await withEnv({ PI_ASK_USER_STATE_DIR: stateDir, HERDR_WORKSPACE_ID: "w-ctx" }, async () => {
    const assistant = assistantMessageWithToolCall({ id: "call-x", name: "ask_user", arguments: validParams() });
    const result = await applyContextForStoredQuestion({ stateDir, cwd, session, messages: [assistant] });

    const details = toolResultDetails(result, 1);
    assert.equal(details.status, "error");
    assert.equal(result.messages[1].isError, true);
    assert.equal(details.question_id, undefined);
    assert.ok(result.messages[1].content[0].text.includes("вопрос не сохранён"));
  });
});

test("S-10-3: оборванный ask_user_withdraw без исхода вставляет error", async () => {
  const stateDir = tempDir();
  const cwd = tempDir("cwd-");
  const session = createSessionDouble({ cwd, sessionFile: join(cwd, "session.jsonl") });
  await withEnv({ PI_ASK_USER_STATE_DIR: stateDir, HERDR_WORKSPACE_ID: "w-ctx" }, async () => {
    const seed = newApi({ mode: "print", cwd, sessionManager: session });
    defaultExport(seed);
    await seed.invokeTool("ask_user", validParams());

    const assistant = assistantMessageWithToolCall({
      id: "call-w",
      name: "ask_user_withdraw",
      arguments: { question_id: "q-recovery", reason: "передумал" },
    });
    const result = await applyContextForStoredQuestion({ stateDir, cwd, session, messages: [assistant] });

    const details = toolResultDetails(result, 1);
    assert.equal(details.status, "error");
    assert.equal(result.messages[1].isError, true);
    assert.ok(result.messages[1].content[0].text.includes("отзыв не сохранён"));
  });
});

test("S-08-3: оборванный ask_user_withdraw с исходом вставляет его статус", async () => {
  const stateDir = tempDir();
  const cwd = tempDir("cwd-");
  const session = createSessionDouble({ cwd, sessionFile: join(cwd, "session.jsonl") });
  await withEnv({ PI_ASK_USER_STATE_DIR: stateDir, HERDR_WORKSPACE_ID: "w-ctx" }, async () => {
    const seed = newApi({ mode: "print", cwd, sessionManager: session });
    defaultExport(seed);
    await seed.invokeTool("ask_user", validParams());

    const withdrawArgs = { question_id: "q-recovery", reason: "передумал" };

    // Исход-ответ: статус already_answered с принятым ответом.
    writeResolutionFile(stateDir, "q-recovery", answerResolution(stateDir, "q-recovery"));
    const answerResult = await applyContextForStoredQuestion({
      stateDir,
      cwd,
      session,
      messages: [assistantMessageWithToolCall({ id: "call-w1", name: "ask_user_withdraw", arguments: withdrawArgs })],
    });
    const answerDetails = toolResultDetails(answerResult, 1);
    assert.equal(answerDetails.status, "already_answered");
    assert.equal(answerDetails.answer.option_id, "task-state");

    // Исход-отзыв: статус withdrawn.
    writeResolutionFile(stateDir, "q-recovery", withdrawnResolution(stateDir, "q-recovery", "передумал"));
    const withdrawnResult = await applyContextForStoredQuestion({
      stateDir,
      cwd,
      session,
      messages: [assistantMessageWithToolCall({ id: "call-w2", name: "ask_user_withdraw", arguments: withdrawArgs })],
    });
    const withdrawnDetails = toolResultDetails(withdrawnResult, 1);
    assert.equal(withdrawnDetails.status, "withdrawn");
  });
});

test("S-11-1 / S-11-2: dangling toolCall с расхождением содержимого вставляет conflict", async () => {
  const stateDir = tempDir();
  const cwd = tempDir("cwd-");
  const session = createSessionDouble({ cwd, sessionFile: join(cwd, "session.jsonl") });
  await withEnv({ PI_ASK_USER_STATE_DIR: stateDir, HERDR_WORKSPACE_ID: "w-ctx" }, async () => {
    const seed = newApi({ mode: "print", cwd, sessionManager: session });
    defaultExport(seed);
    await seed.invokeTool("ask_user", validParams());

    const conflicting = validParams({ question: "Другой вопрос?" });
    const assistant = assistantMessageWithToolCall({ id: "call-x", name: "ask_user", arguments: conflicting });

    // Без исхода.
    const result = await applyContextForStoredQuestion({ stateDir, cwd, session, messages: [assistant] });
    const details = toolResultDetails(result, 1);
    assert.equal(details.status, "conflict");
    assert.equal(result.messages[1].isError, true);
    assert.equal(details.question_id, "q-recovery");
    assert.equal(details.question.question, "Какой вариант использовать?", "группа сохранённого вопроса");
    assert.ok(result.messages[1].content[0].text.includes("не совпадает"));

    // С существующим исходом расхождение всё равно conflict, ответ не подставляется.
    writeResolutionFile(stateDir, "q-recovery", answerResolution(stateDir, "q-recovery"));
    const withOutcome = await applyContextForStoredQuestion({ stateDir, cwd, session, messages: [assistant] });
    const withOutcomeDetails = toolResultDetails(withOutcome, 1);
    assert.equal(withOutcomeDetails.status, "conflict");
    assert.equal(withOutcomeDetails.answer, undefined, "ответ из исхода не подставляется");
  });
});

test("S-01-3: session_shutdown закрывает watcher идемпотентно", async () => {
  const stateDir = tempDir();
  const cwd = tempDir("cwd-");
  const session = createSessionDouble({ cwd, sessionFile: join(cwd, "session.jsonl") });
  await withEnv({ PI_ASK_USER_STATE_DIR: stateDir, HERDR_WORKSPACE_ID: "w-s01-shutdown" }, async () => {
    const api = newApi({ mode: "rpc", cwd, sessionManager: session });
    defaultExport(api);
    await api.invokeTool("ask_user", validParams());

    await api.emit("session_shutdown", { type: "session_shutdown", reason: "reload" });
    await api.emit("session_shutdown", { type: "session_shutdown", reason: "reload" });

    // После перезапуска тот же вопрос снова наблюдается одним watcher.
    await api.emit("session_start", { type: "session_start", reason: "reload" });
    const sent = whenSent(api);
    writeResolutionFile(stateDir, "q-recovery", answerResolution(stateDir, "q-recovery"));
    await sent;
    assert.equal(api.sentMessages.length, 1);
  });
});

// ---------------------------------------------------------------------------
// Регрессии независимого ревью fix-review-pkg (1–7)
// ---------------------------------------------------------------------------

test("A-02-1: ответ при живом execute в ветви без вопроса откладывает запись", async () => {
  const stateDir = tempDir();
  const cwd = tempDir("cwd-");
  const session = createSessionDouble({ cwd, sessionFile: join(cwd, "session.jsonl") });
  const root = session.appendMessage({
    role: "user",
    content: [{ type: "text", text: "начало" }],
    timestamp: Date.now(),
  });

  await withEnv({ PI_ASK_USER_STATE_DIR: stateDir, HERDR_WORKSPACE_ID: "w-a02-live" }, async () => {
    const rpc = createRpcUiDouble();
    const api = newApi({ mode: "rpc", cwd, ui: rpc, sessionManager: session });
    defaultExport(api);

    const pending = api.invokeTool("ask_user", validParams());
    await Promise.resolve();
    assert.equal(rpc.pendingCount(), 1, "execute остаётся активным");

    const questionLeafId = session.getLeafId();
    session.branch(root.id); // ветвь B без вопроса

    writeResolutionFile(stateDir, "q-recovery", answerResolution(stateDir, "q-recovery"));
    await api.emit("session_tree", { type: "session_tree", newLeafId: root.id, oldLeafId: questionLeafId });

    const { result } = await pending;
    assert.equal(result.structuredContent.status, "answered", "execute разрешён");
    assert.equal(customEntries(session, "ask_user.answer").length, 0, "в ветви B нет записи ответа");

    // Возврат в ветвь вопроса добавляет ровно одну запись и не шлёт отдельное
    // сообщение: ответ уже доставлен результатом живого execute().
    session.branch(questionLeafId);
    await api.emit("session_tree", { type: "session_tree", newLeafId: questionLeafId, oldLeafId: root.id });

    assert.equal(customEntries(session, "ask_user.answer").length, 1, "ровно одна запись в ветви A");
    assert.equal(api.sentMessages.length, 0, "при живом execute нет отдельного sendMessage");
  });
});

test("S-03-2: возобновление на ветви без вопроса не открывает overlay", async () => {
  const stateDir = tempDir();
  const cwd = tempDir("cwd-");
  const sessionFile = join(cwd, "session.jsonl");
  const session = createSessionDouble({ cwd, sessionFile });
  const root = session.appendMessage({
    role: "user",
    content: [{ type: "text", text: "корень" }],
    timestamp: Date.now(),
  });

  await withEnv({ PI_ASK_USER_STATE_DIR: stateDir, HERDR_WORKSPACE_ID: "w-s03-2-overlay" }, async () => {
    const seed = newApi({ mode: "print", cwd, sessionManager: session });
    defaultExport(seed);
    await seed.invokeTool("ask_user", validParams());
  });

  await withEnv({ PI_ASK_USER_STATE_DIR: stateDir, HERDR_WORKSPACE_ID: "w-s03-2-overlay" }, async () => {
    const env = createTuiDouble({ width: 80, height: 40 });
    const ui = createTuiUiDouble(env);
    session.branch(root.id); // ветвь без вопроса
    const api = newApi({ mode: "tui", cwd, ui, sessionManager: session });
    defaultExport(api);

    await api.emit("session_start", { type: "session_start", reason: "resume" });
    await Promise.resolve();
    await Promise.resolve();

    assert.equal(env.overlays.length, 0, "на ветви без вопроса overlay не открывается");
    assert.equal(customEntries(session, "ask_user.question").length, 1, "вопрос не импортирован повторно");
  });
});

test("S-02-1: RPC-вопрос после restart доступен через /ask-user open", async () => {
  const stateDir = tempDir();
  const cwd = tempDir("cwd-");
  const session = createSessionDouble({ cwd, sessionFile: join(cwd, "session.jsonl") });

  await withEnv({ PI_ASK_USER_STATE_DIR: stateDir, HERDR_WORKSPACE_ID: "w-s02-1-rpc" }, async () => {
    const seed = newApi({ mode: "print", cwd, sessionManager: session });
    defaultExport(seed);
    await seed.invokeTool("ask_user", validParams());
  });

  await withEnv({ PI_ASK_USER_STATE_DIR: stateDir, HERDR_WORKSPACE_ID: "w-s02-1-rpc" }, async () => {
    const rpc = createRpcUiDouble();
    const api = newApi({ mode: "rpc", cwd, ui: rpc, sessionManager: session });
    defaultExport(api);
    await api.emit("session_start", { type: "session_start", reason: "reload" });

    const command = api.commands.get("ask-user");
    const reopen = command.handler("open", createToolContextDouble(api));
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(rpc.pendingCount(), 1, "RPC select показан после restart");

    rpc.respond("1. Сохранить в состоянии задачи — Переживёт перезапуск");
    await reopen;
    assert.equal(api.sentMessages.length, 1);
    assert.equal(api.sentMessages[0].options.triggerTurn, true);
    assert.equal(customEntries(session, "ask_user.answer").length, 1);
  });
});

test("S-05-1: /ask-user answer в rpc без активного execute доставляет ответ", async () => {
  const stateDir = tempDir();
  const cwd = tempDir("cwd-");
  const session = createSessionDouble({ cwd, sessionFile: join(cwd, "session.jsonl") });

  await withEnv({ PI_ASK_USER_STATE_DIR: stateDir, HERDR_WORKSPACE_ID: "w-s05-rpc" }, async () => {
    const api = newApi({ mode: "rpc", cwd, sessionManager: session });
    defaultExport(api);
    const { result } = await api.invokeTool("ask_user", validParams());
    assert.equal(result.structuredContent.status, "aborted", "двойник RPC отменяет диалог");

    const command = api.commands.get("ask-user");
    await command.handler("answer q-recovery --option task-state", createToolContextDouble(api));

    assert.equal(api.sentMessages.length, 1, "ответ доставлен одним sendMessage");
    assert.equal(api.sentMessages[0].options.triggerTurn, true);
    assert.equal(api.sentMessages[0].message.customType, "ask_user.answer");
    assert.equal(customEntries(session, "ask_user.answer").length, 1);
  });
});

test("S-01 / A-04: чужой resolution через session_start игнорируется без записи", async () => {
  const stateDir = tempDir();
  const cwd = tempDir("cwd-");
  const session = createSessionDouble({ cwd, sessionFile: join(cwd, "session.jsonl") });

  await withEnv({ PI_ASK_USER_STATE_DIR: stateDir, HERDR_WORKSPACE_ID: "w-owner" }, async () => {
    const seed = newApi({ mode: "print", cwd, sessionManager: session });
    defaultExport(seed);
    await seed.invokeTool("ask_user", validParams());

    const bad = answerResolution(stateDir, "q-recovery");
    bad.workspace = "w-other";
    bad.task = "tool-managed:/other";
    bad.idempotency_key = `sha256:${"f".repeat(64)}`;
    writeResolutionFile(stateDir, "q-recovery", bad);
  });

  await withEnv({ PI_ASK_USER_STATE_DIR: stateDir, HERDR_WORKSPACE_ID: "w-owner" }, async () => {
    const api = newApi({ mode: "rpc", cwd, sessionManager: session });
    const ignored = [];
    api.events.on("ask_user:resolution_ignored", (payload) => ignored.push(payload));
    defaultExport(api);
    await api.emit("session_start", { type: "session_start", reason: "reload" });

    assert.equal(api.sentMessages.length, 0, "ответ не доставлен");
    assert.equal(customEntries(session, "ask_user.answer").length, 0, "запись ответа не создана");
    assert.equal(ignored.length, 1, "диагностика зафиксирована");
    assert.equal(ignored[0].question_id, "q-recovery");
  });
});

test("S-01: ошибка watcher завершает активный execute error без ответа", async () => {
  const stateDir = tempDir();
  const cwd = tempDir("cwd-");
  const session = createSessionDouble({ cwd, sessionFile: join(cwd, "session.jsonl") });

  await withEnv({ PI_ASK_USER_STATE_DIR: stateDir, HERDR_WORKSPACE_ID: "w-watcher-error" }, async () => {
    const rpc = createRpcUiDouble();
    const api = newApi({ mode: "rpc", cwd, ui: rpc, sessionManager: session });
    const errors = [];
    api.events.on("ask_user:watcher_error", (payload) => errors.push(payload));
    defaultExport(api);

    const pending = api.invokeTool("ask_user", validParams());
    await Promise.resolve();
    assert.equal(rpc.pendingCount(), 1, "execute активен");

    // Ломаем каталог resolutions: повторное открытие watcher не сможет его создать.
    rmdirSync(join(stateDir, "resolutions"));
    writeFileSync(join(stateDir, "resolutions"), "not a dir", "utf8");

    await api.emit("session_shutdown", { type: "session_shutdown", reason: "reload" });
    await api.emit("session_start", { type: "session_start", reason: "reload" });

    const { result } = await pending;
    assert.equal(result.structuredContent.status, "error");
    assert.match(result.content[0].text, /ошибка watcher/);
    assert.equal(existsSync(join(stateDir, "resolutions", "q-recovery.json")), false, "ответ не записан");
    assert.equal(errors.length, 1, "диагностика ошибки watcher");
  });
});

test("S-02-2: session_tree скрывает и возвращает overlay по активной ветви", async () => {
  const stateDir = tempDir();
  const cwd = tempDir("cwd-");
  const session = createSessionDouble({ cwd, sessionFile: join(cwd, "session.jsonl") });
  const root = session.appendMessage({
    role: "user",
    content: [{ type: "text", text: "корень" }],
    timestamp: Date.now(),
  });

  await withEnv({ PI_ASK_USER_STATE_DIR: stateDir, HERDR_WORKSPACE_ID: "w-s02-2-overlay" }, async () => {
    const env = createTuiDouble({ width: 80, height: 40 });
    const ui = createTuiUiDouble(env);
    const api = newApi({ mode: "tui", cwd, ui, sessionManager: session });
    defaultExport(api);

    const pending = api.invokeTool("ask_user", validParams());
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(env.overlays.length, 1, "overlay открыт в ветви вопроса");
    const questionLeafId = session.getLeafId();

    // Переход в ветвь без вопроса скрывает overlay.
    session.branch(root.id);
    await api.emit("session_tree", { type: "session_tree", newLeafId: root.id, oldLeafId: questionLeafId });
    assert.equal(env.overlays.length, 1, "overlay не закрыт, а скрыт");
    assert.equal(env.overlays[0].handle.isHidden(), true, "overlay скрыт на ветви без вопроса");

    // Возврат в ветвь вопроса показывает overlay снова.
    session.branch(questionLeafId);
    await api.emit("session_tree", { type: "session_tree", newLeafId: questionLeafId, oldLeafId: root.id });
    assert.equal(env.overlays[0].handle.isHidden(), false, "overlay снова виден");

    // Завершить вызов ответом, чтобы не оставить зависший execute.
    env.pressKey("\r");
    await pending;
  });
});
