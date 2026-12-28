/**
 * Фальшивый набор Herdr со стороны пакета (HERDR-PKG-2).
 *
 * Проверяет наблюдаемый контракт `herdr:blocked` пакета `pi-ask-user` через
 * публичные границы: загрузку собранной точки входа, двойник Extension API,
 * файлы состояния и двойники Herdr. Живых панелей и сети нет; внутренние
 * модули `src/` не импортируются.
 */

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createExtensionApiDouble, createToolContextDouble } from "../drivers/extension-api.mjs";
import { createRenderBufferDouble } from "../drivers/herdr.mjs";
import { loadBuiltExtension } from "../drivers/loader.mjs";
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

function tempDir(prefix = "pi-ask-user-herdr-") {
  return mkdtempSync(join(tmpdir(), prefix));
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
    mode: options.mode ?? "tui",
    cwd: options.cwd ?? "/tmp/pi-ask-user-work",
    hasUI: (options.mode ?? "tui") === "tui" || (options.mode ?? "tui") === "rpc",
    ui: options.ui ?? recordingUi(),
    sessionManager: options.sessionManager ?? null,
  });
}

/** Создаёт API в режиме tui, регистрирует расширение и подписывается на события. */
function herdrApi(options = {}) {
  const api = newApi(options);
  const events = [];
  api.events.on("herdr:blocked", (payload) => events.push(payload));
  defaultExport(api);
  return { api, events };
}

function validParams(overrides = {}) {
  return {
    question_id: "q-herdr",
    topic: "Хранение решения",
    step: "Подготовка реализации",
    context: "Первая строка контекста.\nВторая строка контекста без сокращения.",
    docs: "По документам: найденное решение отсутствует.",
    question: "Какой вариант использовать?",
    options: [
      { id: "task-state", label: "Сохранить в состоянии задачи", consequence: "Переживёт перезапуск", recommended: true },
      { id: "session-only", label: "Сохранить только в сессии", consequence: "Не переживёт перезапуск", recommended: false },
      { id: "file-only", label: "Сохранить в файле", consequence: "Явный файл решения", recommended: false },
      { id: "none", label: "Не сохранять", consequence: "Только сессия", recommended: false },
    ],
    ...overrides,
  };
}

/** Выполняет команду `/ask-user` и возвращает уведомления. */
async function runCommand(api, args) {
  const command = api.commands.get("ask-user");
  assert.ok(command, "команда ask-user зарегистрирована");
  const before = api.ui.calls.length;
  await command.handler(args, createToolContextDouble(api));
  return api.ui.calls.slice(before).filter((call) => call[0] === "notify").map((call) => call[1]);
}

test("H-01-1 / H-05-1: создание вопроса в tui публикует один blocked с полным label", async () => {
  const stateDir = tempDir();
  await withEnv(
    { PI_ASK_USER_STATE_DIR: stateDir, HERDR_WORKSPACE_ID: "w-herdr", HERDR_TAB_ID: "t-1", HERDR_PANE_ID: "p-1" },
    async () => {
      const { api, events } = herdrApi({ cwd: tempDir("cwd-") });
      const { result } = await api.invokeTool("ask_user", validParams());

      // Двойник UI здесь отменяет диалог: вопрос создан и Herdr заблокирован,
      // а `execute()` получает aborted без ответа (M-03).
      assert.equal(result.structuredContent.status, "aborted");
      assert.equal(events.length, 1);
      assert.deepEqual(Object.keys(events[0]).sort(), ["active", "label"]);
      assert.equal(events[0].active, true);

      const label = events[0].label;
      assert.match(label, /workspace: w-herdr/);
      assert.match(label, /tab_id: t-1/);
      assert.match(label, /pane_id: p-1/);
      assert.match(label, /question_id: q-herdr/);
      assert.match(label, /Тема: Хранение решения/);
      assert.match(label, /Шаг: Подготовка реализации/);
      assert.ok(label.includes("Первая строка контекста.\nВторая строка контекста без сокращения."), "контекст не сокращён");
      assert.match(label, /По документам: найденное решение отсутствует\./);
      assert.match(label, /Вопрос: Какой вариант использовать\?/);
      assert.match(label, /1\. Сохранить в состоянии задачи — Переживёт перезапуск \(рекомендуется\)/);
      assert.match(label, /2\. Сохранить только в сессии — Не переживёт перезапуск/);
      assert.match(label, /3\. Сохранить в файле — Явный файл решения/);
      assert.match(label, /4\. Не сохранять — Только сессия/);
      assert.match(label, /Свободный ответ доступен\./);
      assert.match(label, /Команда адресного ответа:/);
      assert.ok(label.split("\n").filter((line) => line.startsWith("node ")).length >= 6, "все команды адресного ответа присутствуют");
      assert.ok(label.length > 240, "полный текст не усечён до 240");
    },
  );
});

test("H-01-5: в rpc/print/json события herdr:blocked не публикуются", async () => {
  for (const mode of ["rpc", "print", "json"]) {
    const stateDir = tempDir();
    await withEnv({ PI_ASK_USER_STATE_DIR: stateDir, HERDR_WORKSPACE_ID: "w-mode" }, async () => {
      const { api, events } = herdrApi({ mode, cwd: tempDir("cwd-") });
      const { result } = await api.invokeTool("ask_user", validParams());
      if (mode === "rpc") {
        assert.equal(result.structuredContent.status, "aborted", "двойник RPC отменяет диалог");
      } else {
        assert.equal(result.structuredContent.status, "waiting_user");
      }
      assert.equal(events.length, 0, `режим ${mode} не должен публиковать herdr:blocked`);
    });
  }
});

test("H-01-3: повторное открытие не дублирует active:true", async () => {
  const stateDir = tempDir();
  await withEnv({ PI_ASK_USER_STATE_DIR: stateDir, HERDR_WORKSPACE_ID: "w-repeat" }, async () => {
    const { api, events } = herdrApi({ cwd: tempDir("cwd-") });
    await api.invokeTool("ask_user", validParams());
    const second = await api.invokeTool("ask_user", validParams());

    assert.equal(second.result.structuredContent.status, "aborted", "двойник UI отменяет повторный диалог");
    assert.equal(events.length, 1, "повтор не публикует второй active:true");
    assert.equal(events[0].active, true);
  });
});

test("H-01-2 / H-04: ответ командой снимает blocked после turn_start через sendMessage", async () => {
  const stateDir = tempDir();
  await withEnv({ PI_ASK_USER_STATE_DIR: stateDir, HERDR_WORKSPACE_ID: "w-answer" }, async () => {
    const { api, events } = herdrApi({ cwd: tempDir("cwd-") });
    await api.invokeTool("ask_user", validParams());
    assert.equal(events.length, 1);

    await runCommand(api, "answer q-herdr --option task-state");

    // Без активного execute снятие отложено: active:false ещё нет, а ответ
    // доставлен одним pi.sendMessage(..., {triggerTurn:true}).
    assert.equal(events.filter((event) => event.active === false).length, 0);
    assert.equal(api.sentMessages.length, 1);
    assert.equal(api.sentMessages[0].options.triggerTurn, true);
    assert.equal(api.sentMessages[0].message.customType, "ask_user.answer");

    await api.emit("turn_start", { type: "turn_start", turnIndex: 1, timestamp: Date.now() });

    assert.equal(events.length, 2);
    assert.equal(events[1].active, false);
  });
});

test("H-01-4: последовательный вопрос публикует active:false A затем active:true B", async () => {
  const stateDir = tempDir();
  await withEnv({ PI_ASK_USER_STATE_DIR: stateDir, HERDR_WORKSPACE_ID: "w-seq" }, async () => {
    const { api, events } = herdrApi({ cwd: tempDir("cwd-") });
    await api.invokeTool("ask_user", validParams({ question_id: "q-a", topic: "Вопрос A" }));
    assert.equal(events.length, 1);

    await runCommand(api, "answer q-a --option task-state");
    await api.emit("turn_start", { type: "turn_start", turnIndex: 1, timestamp: Date.now() });
    assert.equal(events.length, 2);
    assert.equal(events[1].active, false);

    const second = await api.invokeTool("ask_user", validParams({ question_id: "q-b", topic: "Вопрос B" }));
    assert.equal(second.result.structuredContent.status, "aborted", "двойник UI отменяет диалог нового вопроса");

    assert.equal(events.length, 3);
    assert.equal(events[0].active, true);
    assert.match(events[0].label, /question_id: q-a/);
    assert.equal(events[1].active, false);
    assert.equal(events[2].active, true);
    assert.match(events[2].label, /question_id: q-b/);
  });
});

test("H-03: ожидающий вопрос не снимает blocked на lifecycle-события", async () => {
  const stateDir = tempDir();
  await withEnv({ PI_ASK_USER_STATE_DIR: stateDir, HERDR_WORKSPACE_ID: "w-pending" }, async () => {
    const { api, events } = herdrApi({ cwd: tempDir("cwd-") });
    await api.invokeTool("ask_user", validParams());
    assert.equal(events.length, 1);

    await api.emit("session_tree", { type: "session_tree", newLeafId: null, oldLeafId: null });
    await api.emit("session_start", { type: "session_start", reason: "reload" });
    await api.emit("session_shutdown", { type: "session_shutdown", reason: "reload" });
    await api.emit("agent_settled", { type: "agent_settled", aborted: false });

    assert.equal(events.length, 1, "пока вопрос ожидает, active:false не публикуется");
    assert.equal(events[0].active, true);
  });
});

test("H-01-6 / H-02-1: восстановление читает область cwd нагрузки, а не process.cwd()", async () => {
  const home = tempDir("home-");
  const cwdA = tempDir("cwd-a-");
  const cwdB = tempDir("cwd-b-");

  await withEnv({ HOME: home, HERDR_WORKSPACE_ID: "w-restore" }, async () => {
    // Вопросы двух tool-managed областей: /a и /b.
    const apiA = herdrApi({ cwd: cwdA });
    await apiA.api.invokeTool("ask_user", validParams({ question_id: "q-a", topic: "Вопрос A" }));
    const apiB = herdrApi({ cwd: cwdB });
    await apiB.api.invokeTool("ask_user", validParams({ question_id: "q-b", topic: "Вопрос B" }));

    // Новая сессия той же области /a. process.cwd() указывает на /b, но
    // восстановление обязано читать каталог из payload {workspace, cwd:/a}.
    const apiC = herdrApi({ cwd: cwdA });
    assert.equal(apiC.events.length, 0);

    const savedCwd = process.cwd();
    try {
      process.chdir(cwdB);
      apiC.api.events.emit("herdr:blocked:restore", { workspace: "w-restore", cwd: realpathSync(cwdA) });
    } finally {
      process.chdir(savedCwd);
    }

    assert.equal(apiC.events.length, 1, "восстановление публикует ровно один active:true");
    assert.equal(apiC.events[0].active, true);
    assert.match(apiC.events[0].label, /question_id: q-a/);
    assert.match(apiC.events[0].label, /Тема: Вопрос A/);
    assert.ok(!apiC.events[0].label.includes("Вопрос B"), "область /b не читается");
  });
});

test("S-03-3: восстановление при существующем исходе не публикует active:true", async () => {
  const home = tempDir("home-");
  const cwd = tempDir("cwd-");

  await withEnv({ HOME: home, HERDR_WORKSPACE_ID: "w-resolved" }, async () => {
    const api = herdrApi({ cwd });
    await api.api.invokeTool("ask_user", validParams({ question_id: "q-resolved" }));
    await runCommand(api.api, "answer q-resolved --option task-state");
    await api.api.emit("turn_start", { type: "turn_start", turnIndex: 1, timestamp: Date.now() });
    assert.equal(api.events.filter((event) => event.active === false).length, 1);

    // Новая сессия той же области: исход уже существует.
    const restored = herdrApi({ cwd });
    assert.equal(restored.events.length, 0);
    restored.api.events.emit("herdr:blocked:restore", { workspace: "w-resolved", cwd: realpathSync(cwd) });
    assert.equal(restored.events.length, 0, "разрешённый вопрос не публикует active:true");
  });
});

test("H-05-2 / H-08: полный многострочный body рендерится с переносом и overflow", async () => {
  const stateDir = tempDir();
  await withEnv({ PI_ASK_USER_STATE_DIR: stateDir, HERDR_WORKSPACE_ID: "w-body" }, async () => {
    const { api, events } = herdrApi({ cwd: tempDir("cwd-") });
    await api.invokeTool("ask_user", validParams());
    const label = events[0].label;

    assert.ok(label.includes("\n"), "body содержит переводы строк");

    const render = createRenderBufferDouble({ width: 80, height: 24 });
    const wide = render.render(label, { width: 80, height: 24 });
    assert.ok(wide.visible.length > 1, "body переносится по ширине");

    const narrow = render.render(label, { width: 40, height: 10 });
    assert.ok(narrow.overflowLines > 0, "нехватка высоты даёт явный overflow");
    assert.ok(render.frames[1].body === label, "полный body остаётся в данных");
  });
});

test("H-04: отзыв инструментом снимает blocked в agent_settled", async () => {
  const stateDir = tempDir();
  await withEnv({ PI_ASK_USER_STATE_DIR: stateDir, HERDR_WORKSPACE_ID: "w-withdraw" }, async () => {
    const { api, events } = herdrApi({ cwd: tempDir("cwd-") });
    await api.invokeTool("ask_user", validParams());
    assert.equal(events.length, 1);

    const { result } = await api.invokeTool("ask_user_withdraw", { question_id: "q-herdr", reason: "передумал" });
    assert.equal(result.structuredContent.status, "withdrawn");
    assert.equal(events.length, 1, "снятие отложено до agent_settled");

    await api.emit("agent_settled", { type: "agent_settled", aborted: false });
    assert.equal(events.length, 2);
    assert.equal(events[1].active, false);
  });
});

test("H-04: ошибка отправки продолжения снимает blocked немедленно", async () => {
  const stateDir = tempDir();
  await withEnv({ PI_ASK_USER_STATE_DIR: stateDir, HERDR_WORKSPACE_ID: "w-send-error" }, async () => {
    const { api, events } = herdrApi({ cwd: tempDir("cwd-") });
    await api.invokeTool("ask_user", validParams());
    api.sendMessage = () => {
      throw new Error("нет продолжения");
    };

    await runCommand(api, "answer q-herdr --option task-state");

    assert.equal(events.length, 2, "ошибка отправки снимает blocked сразу");
    assert.equal(events[1].active, false);
  });
});

test("H-01-6: восстановление восстанавливает полный label без сохранённого full_notification_text", async () => {
  const stateDir = tempDir();
  const cwd = tempDir("cwd-");

  await withEnv({ PI_ASK_USER_STATE_DIR: stateDir, HERDR_WORKSPACE_ID: "w-fallback" }, async () => {
    const seed = newApi({ mode: "print", cwd });
    defaultExport(seed);
    await seed.invokeTool("ask_user", validParams());

    // Старая/внешняя запись без полного текста: восстановление пересобирает label.
    const pendingPath = join(stateDir, "pending.json");
    const pending = JSON.parse(readFileSync(pendingPath, "utf8"));
    delete pending.full_notification_text;
    writeFileSync(pendingPath, JSON.stringify(pending), "utf8");

    const { api, events } = herdrApi({ cwd });
    assert.equal(events.length, 0);
    api.events.emit("herdr:blocked:restore", { workspace: "w-fallback", cwd: realpathSync(cwd) });

    assert.equal(events.length, 1);
    assert.equal(events[0].active, true);
    assert.match(events[0].label, /Тема: Хранение решения/);
    assert.match(events[0].label, /Команда адресного ответа:/);
  });
});

test("H-09-3: пакет публикует только pi.events и не ведёт второй отправитель", async () => {
  const stateDir = tempDir();
  await withEnv({ PI_ASK_USER_STATE_DIR: stateDir, HERDR_WORKSPACE_ID: "w-channels" }, async () => {
    const { api } = herdrApi({ cwd: tempDir("cwd-") });
    const emitted = [];
    const originalEmit = api.events.emit.bind(api.events);
    api.events.emit = (channel, data) => {
      emitted.push(channel);
      return originalEmit(channel, data);
    };

    await api.invokeTool("ask_user", validParams());
    await runCommand(api, "answer q-herdr --option task-state");
    await api.emit("turn_start", { type: "turn_start", turnIndex: 1, timestamp: Date.now() });

    assert.deepEqual(emitted, ["herdr:blocked", "herdr:blocked"], "только события herdr:blocked через pi.events");
  });
});

test("H-02-1 / H-01-6: restore читает workspace из payload при расхождении env", async () => {
  const home = tempDir("home-");
  const cwdA = tempDir("cwd-a-");

  // Вопрос создан в tool-managed области workspace=w-payload, cwd=cwdA.
  await withEnv({ HOME: home, HERDR_WORKSPACE_ID: "w-payload" }, async () => {
    const apiA = herdrApi({ cwd: cwdA });
    await apiA.api.invokeTool("ask_user", validParams({ question_id: "q-a", topic: "Вопрос A" }));
  });

  // Новая сессия той же области, но env workspace отличается: восстановление
  // обязано читать область payload {workspace, cwd}, а не HERDR_WORKSPACE_ID.
  await withEnv({ HOME: home, HERDR_WORKSPACE_ID: "w-env-other" }, async () => {
    const api = herdrApi({ cwd: cwdA });
    assert.equal(api.events.length, 0);
    api.api.events.emit("herdr:blocked:restore", { workspace: "w-payload", cwd: realpathSync(cwdA) });

    assert.equal(api.events.length, 1, "восстановление публикует ровно один active:true");
    assert.equal(api.events[0].active, true);
    assert.match(api.events[0].label, /question_id: q-a/);
    assert.match(api.events[0].label, /Тема: Вопрос A/);
  });
});
