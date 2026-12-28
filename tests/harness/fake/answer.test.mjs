/**
 * Фальшивый набор ответа и отзыва (ANSWER-4).
 *
 * Проверяет наблюдаемое поведение пакета через публичные границы: двойник
 * Extension API (инструменты и команда `/ask-user`), запуск собранного
 * `dist/respond.js` и файлы состояния как внешний контракт. Внутренние модули
 * `src/` не импортируются.
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runNodeCli } from "../drivers/cli.mjs";
import { createExtensionApiDouble, createToolContextDouble } from "../drivers/extension-api.mjs";
import { loadBuiltExtension } from "../drivers/loader.mjs";
import { ROOT } from "../drivers/paths.mjs";

const { defaultExport } = await loadBuiltExtension(ROOT);

const RESPOND = join(ROOT, "dist", "respond.js");

const ENV_KEYS = [
  "PI_ASK_USER_STATE_DIR",
  "PI_COORDINATOR_TASK_DIR",
  "PI_COORDINATOR_TASK",
  "HERDR_WORKSPACE_ID",
  "HERDR_TAB_ID",
  "HERDR_PANE_ID",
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

function tempDir(prefix = "pi-ask-user-answer-") {
  return mkdtempSync(join(tmpdir(), prefix));
}

function validParams(overrides = {}) {
  return {
    question_id: "choice-storage",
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

async function invoke(api, name, params, options = {}) {
  return api.invokeTool(name, params, options);
}

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function resolutionRecord(stateDir, id) {
  const path = join(stateDir, "resolutions", `${id}.json`);
  return existsSync(path) ? readJson(path) : null;
}

function decisionRecord(taskDir, id) {
  const path = join(taskDir, "decisions", `${id}.json`);
  return existsSync(path) ? readJson(path) : null;
}

function questionRecord(stateDir, id) {
  const path = join(stateDir, "questions", `${id}.json`);
  return existsSync(path) ? readJson(path) : null;
}

function stateDirForTask(taskDir) {
  return join(realpathSync(taskDir), "ask-user");
}

function makeTaskDir() {
  const taskDir = join(tempDir(), "task dir");
  mkdirSync(taskDir, { recursive: true });
  return taskDir;
}

/** Последние уведомления команды `/ask-user`. */
function notifyMessages(api) {
  return api.ui.calls.filter((call) => call[0] === "notify").map((call) => call[1]);
}

/** Выполняет команду `/ask-user` и возвращает её уведомления. */
async function runCommand(api, args) {
  const command = api.commands.get("ask-user");
  assert.ok(command, "команда ask-user зарегистрирована");
  const before = api.ui.calls.length;
  await command.handler(args, createToolContextDouble(api));
  return api.ui.calls.slice(before).filter((call) => call[0] === "notify").map((call) => call[1]);
}

/** Создаёт вопрос через инструмент `ask_user` в print-режиме. */
async function createQuestion(api) {
  const { result } = await invoke(api, "ask_user", validParams());
  assert.equal(result.structuredContent.status, "waiting_user");
  return result;
}

function runRespond(args) {
  return runNodeCli(RESPOND, args);
}

function runRespondAsync(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [RESPOND, ...args], {
      env: { ...process.env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (chunk) => {
      out += chunk;
    });
    child.stderr.on("data", (chunk) => {
      err += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ status: code, stdout: out, stderr: err }));
  });
}

// ---------------------------------------------------------------------------
// A-01 / A-06: единый приём ответа и проекция решения
// ---------------------------------------------------------------------------

test("A-01-1 / A-06-1: ответ командой в task-owned режиме создаёт исход, entry и файл решения", async () => {
  const taskDir = makeTaskDir();
  const stateMd = "Принятые решения:\n";
  const rulesMd = "## Переданные\n- ничего\n";
  writeFileSync(join(taskDir, "state.md"), stateMd, "utf8");
  writeFileSync(join(taskDir, "rules.md"), rulesMd, "utf8");

  await withEnv(
    { PI_COORDINATOR_TASK_DIR: taskDir, PI_COORDINATOR_TASK: "задача", HERDR_WORKSPACE_ID: "w-answer" },
    async () => {
      const api = newApi();
      defaultExport(api);
      await createQuestion(api);

      const notifications = await runCommand(api, "answer choice-storage --option task-state");
      assert.equal(notifications.length, 1);
      assert.ok(notifications[0].includes("answered"), notifications[0]);
      assert.ok(notifications[0].includes("state.md") && notifications[0].includes("Переданные"), notifications[0]);

      const stateDir = stateDirForTask(taskDir);
      const resolution = resolutionRecord(stateDir, "choice-storage");
      assert.equal(resolution.kind, "answer");
      assert.equal(resolution.answer.kind, "option");
      assert.equal(resolution.answer.option_id, "task-state");
      assert.ok(/^res-[0-9a-f]{64}$/.test(resolution.resolution_id));

      const answerEntries = api.appendedEntries.filter((entry) => entry.customType === "ask_user.answer");
      assert.equal(answerEntries.length, 1);

      const decision = decisionRecord(taskDir, "choice-storage");
      assert.ok(decision, "файл решения создан");
      assert.equal(decision.schema, "ask_user/decision/v1");
      assert.equal(decision.answer_id, resolution.resolution_id);
      assert.equal(decision.answer.option_id, "task-state");

      assert.equal(readFileSync(join(taskDir, "state.md"), "utf8"), stateMd);
      assert.equal(readFileSync(join(taskDir, "rules.md"), "utf8"), rulesMd);
    },
  );
});

test("A-01 / A-06-5: ответ в tool-managed режиме не создаёт файл решения, но требует отражение", async () => {
  const stateDir = tempDir();
  const cwd = tempDir("cwd-");
  await withEnv({ PI_ASK_USER_STATE_DIR: stateDir, HERDR_WORKSPACE_ID: "w-tool-answer" }, async () => {
    const api = newApi({ cwd });
    defaultExport(api);
    await createQuestion(api);

    const notifications = await runCommand(api, "answer choice-storage --text свободный текст");
    assert.equal(notifications.length, 1);
    assert.ok(notifications[0].includes("answered"));
    assert.ok(notifications[0].includes("state.md") && notifications[0].includes("Переданные"));

    const resolution = resolutionRecord(stateDir, "choice-storage");
    assert.equal(resolution.kind, "answer");
    assert.equal(resolution.answer.kind, "free");
    assert.equal(resolution.answer.text, "свободный текст");

    assert.equal(api.appendedEntries.filter((entry) => entry.customType === "ask_user.answer").length, 1);
    assert.equal(existsSync(join(cwd, "decisions", "choice-storage.json")), false, "файла решения в tool-managed нет");
  });
});

test("A-01-3: несуществующий вариант отклоняется, вопрос остаётся ожидающим", async () => {
  const stateDir = tempDir();
  await withEnv({ PI_ASK_USER_STATE_DIR: stateDir, HERDR_WORKSPACE_ID: "w-bad-option" }, async () => {
    const api = newApi();
    defaultExport(api);
    await createQuestion(api);

    const notifications = await runCommand(api, "answer choice-storage --option missing");
    assert.equal(notifications.length, 1);
    assert.ok(notifications[0].includes("error"));
    assert.equal(resolutionRecord(stateDir, "choice-storage"), null);
    assert.equal(api.appendedEntries.filter((entry) => entry.customType === "ask_user.answer").length, 0);
    assert.ok(questionRecord(stateDir, "choice-storage"), "вопрос остаётся ожидающим");
  });
});

test("A-01-3: пустой свободный ответ отклоняется", async () => {
  const stateDir = tempDir();
  await withEnv({ PI_ASK_USER_STATE_DIR: stateDir, HERDR_WORKSPACE_ID: "w-empty-answer" }, async () => {
    const api = newApi();
    defaultExport(api);
    await createQuestion(api);

    for (const args of ["answer choice-storage --text", "answer choice-storage --text    "]) {
      const notifications = await runCommand(api, args);
      assert.equal(notifications.length, 1);
      assert.ok(notifications[0].includes("error"), notifications[0]);
      assert.equal(resolutionRecord(stateDir, "choice-storage"), null);
    }
    assert.equal(api.appendedEntries.filter((entry) => entry.customType === "ask_user.answer").length, 0);
  });
});

test("A-01-4 / A-06-4: ответ сценарием без живого процесса создаёт исход и решение, не трогая state/rules", async () => {
  const taskDir = makeTaskDir();
  const stateMd = "Старое состояние\n";
  const rulesMd = "## Переданные\n- старое\n";
  writeFileSync(join(taskDir, "state.md"), stateMd, "utf8");
  writeFileSync(join(taskDir, "rules.md"), rulesMd, "utf8");
  const canonicalTaskDir = realpathSync(taskDir);

  await withEnv(
    { PI_COORDINATOR_TASK_DIR: taskDir, PI_COORDINATOR_TASK: "задача", HERDR_WORKSPACE_ID: "w-cli" },
    async () => {
      const api = newApi();
      defaultExport(api);
      await createQuestion(api);

      const result = runRespond([
        "--task-dir",
        taskDir,
        "--workspace",
        "w-cli",
        "--task",
        canonicalTaskDir,
        "--question-id",
        "choice-storage",
        "--option",
        "task-state",
      ]);
      assert.equal(result.status, 0, result.stderr);
      const report = JSON.parse(result.stdout);
      assert.equal(report.status, "answered");
      assert.ok(report.requirement.includes("state.md") && report.requirement.includes("Переданные"));

      const stateDir = stateDirForTask(taskDir);
      const resolution = resolutionRecord(stateDir, "choice-storage");
      assert.equal(resolution.kind, "answer");
      assert.equal(resolution.source, "main");
      assert.ok(decisionRecord(taskDir, "choice-storage"));

      assert.equal(readFileSync(join(taskDir, "state.md"), "utf8"), stateMd);
      assert.equal(readFileSync(join(taskDir, "rules.md"), "utf8"), rulesMd);
    },
  );
});

test("A-04-2: ответ сценарием с чужим workspace отклоняется до записи", async () => {
  const stateDir = tempDir();
  const cwd = tempDir("cwd-");
  await withEnv({ PI_ASK_USER_STATE_DIR: stateDir, HERDR_WORKSPACE_ID: "w-owner" }, async () => {
    const api = newApi({ cwd });
    defaultExport(api);
    await createQuestion(api);

    const task = `tool-managed:${realpathSync(cwd)}`;
    const result = runRespond([
      "--state-dir",
      stateDir,
      "--workspace",
      "w-other",
      "--task",
      task,
      "--question-id",
      "choice-storage",
      "--option",
      "task-state",
    ]);
    assert.notEqual(result.status, 0);
    assert.equal(JSON.parse(result.stderr).status, "error");
    assert.equal(resolutionRecord(stateDir, "choice-storage"), null);
  });
});

test("A-04-1: ответ адресован только нужному координатору", async () => {
  const stateDirA = tempDir("a-");
  const stateDirB = tempDir("b-");
  const cwd = tempDir("cwd-");
  const task = `tool-managed:${realpathSync(cwd)}`;

  await withEnv({ PI_ASK_USER_STATE_DIR: stateDirA, HERDR_WORKSPACE_ID: "w-a" }, async () => {
    const api = newApi({ cwd });
    defaultExport(api);
    await createQuestion(api);
  });
  await withEnv({ PI_ASK_USER_STATE_DIR: stateDirB, HERDR_WORKSPACE_ID: "w-b" }, async () => {
    const api = newApi({ cwd });
    defaultExport(api);
    await createQuestion(api);
  });

  await withEnv({}, async () => {
    const result = runRespond([
      "--state-dir",
      stateDirA,
      "--workspace",
      "w-a",
      "--task",
      task,
      "--question-id",
      "choice-storage",
      "--option",
      "task-state",
    ]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(resolutionRecord(stateDirA, "choice-storage").kind, "answer");
    assert.equal(resolutionRecord(stateDirB, "choice-storage"), null, "вопрос B остаётся ожидающим");
  });
});

// ---------------------------------------------------------------------------
// A-03: дубликаты и гонки не перезаписывают первый ответ
// ---------------------------------------------------------------------------

test("A-03-1: повтор того же ответа даёт already_answered и не создаёт дублей", async () => {
  const stateDir = tempDir();
  await withEnv({ PI_ASK_USER_STATE_DIR: stateDir, HERDR_WORKSPACE_ID: "w-repeat-answer" }, async () => {
    const api = newApi();
    defaultExport(api);
    await createQuestion(api);

    const first = await runCommand(api, "answer choice-storage --option task-state");
    const resolutionAfterFirst = resolutionRecord(stateDir, "choice-storage");

    const second = await runCommand(api, "answer choice-storage --option task-state");
    assert.ok(second[0].includes("already_answered"), second[0]);

    const resolutionAfterSecond = resolutionRecord(stateDir, "choice-storage");
    assert.equal(resolutionAfterSecond.resolution_id, resolutionAfterFirst.resolution_id);
    assert.equal(readdirSync(join(stateDir, "resolutions")).length, 1);
    assert.equal(api.appendedEntries.filter((entry) => entry.customType === "ask_user.answer").length, 1);
  });
});

test("A-03-2: другой ответ после принятия даёт already_answered с принятым ответом", async () => {
  const stateDir = tempDir();
  await withEnv({ PI_ASK_USER_STATE_DIR: stateDir, HERDR_WORKSPACE_ID: "w-other-answer" }, async () => {
    const api = newApi();
    defaultExport(api);
    await createQuestion(api);

    await runCommand(api, "answer choice-storage --option task-state");
    const before = resolutionRecord(stateDir, "choice-storage");

    const notifications = await runCommand(api, "answer choice-storage --option session-only");
    assert.ok(notifications[0].includes("already_answered"));
    const after = resolutionRecord(stateDir, "choice-storage");
    assert.equal(after.answer.option_id, "task-state", "первый ответ не перезаписан");
    assert.deepEqual(after, before);
  });
});

test("A-03-3 / A-01-6: гонка разных ответов — один побеждает, второй получает существующий исход", async () => {
  const stateDir = tempDir();
  const cwd = tempDir("cwd-race-answer-");
  const task = `tool-managed:${realpathSync(cwd)}`;
  await withEnv({ PI_ASK_USER_STATE_DIR: stateDir, HERDR_WORKSPACE_ID: "w-race-answer" }, async () => {
    const api = newApi({ cwd });
    defaultExport(api);
    await createQuestion(api);
  });

  await withEnv({}, async () => {
    const [a, b] = await Promise.all([
      runRespondAsync(["--state-dir", stateDir, "--workspace", "w-race-answer", "--task", task, "--question-id", "choice-storage", "--option", "task-state"]),
      runRespondAsync(["--state-dir", stateDir, "--workspace", "w-race-answer", "--task", task, "--question-id", "choice-storage", "--option", "session-only"]),
    ]);
    assert.equal(a.status, 0);
    assert.equal(b.status, 0);
    const resolution = resolutionRecord(stateDir, "choice-storage");
    assert.ok(resolution, "исход целый JSON");
    const kinds = [JSON.parse(a.stdout).status, JSON.parse(b.stdout).status].sort();
    assert.deepEqual(kinds, ["already_answered", "answered"]);
    assert.equal(readdirSync(join(stateDir, "resolutions")).length, 1);
  });
});

test("A-01-6: гонка ответа и отзыва — первый создатель побеждает", async () => {
  const stateDir = tempDir();
  const cwd = tempDir("cwd-race-mix-");
  const task = `tool-managed:${realpathSync(cwd)}`;
  await withEnv({ PI_ASK_USER_STATE_DIR: stateDir, HERDR_WORKSPACE_ID: "w-race-mix" }, async () => {
    const api = newApi({ cwd });
    defaultExport(api);
    await createQuestion(api);
  });

  await withEnv({}, async () => {
    const [answer, withdraw] = await Promise.all([
      runRespondAsync(["--state-dir", stateDir, "--workspace", "w-race-mix", "--task", task, "--question-id", "choice-storage", "--option", "task-state"]),
      runRespondAsync(["--state-dir", stateDir, "--workspace", "w-race-mix", "--task", task, "--question-id", "choice-storage", "--withdraw", "передумал"]),
    ]);
    assert.equal(answer.status, 0);
    assert.equal(withdraw.status, 0);
    const resolution = resolutionRecord(stateDir, "choice-storage");
    assert.ok(["answer", "withdrawn"].includes(resolution.kind));
    assert.equal(readdirSync(join(stateDir, "resolutions")).length, 1);
  });
});

// ---------------------------------------------------------------------------
// A-07 / A-08: отзыв вопроса
// ---------------------------------------------------------------------------

test("A-07-1: отзыв инструментом создаёт withdrawn, entry без решения", async () => {
  const taskDir = makeTaskDir();
  await withEnv(
    { PI_COORDINATOR_TASK_DIR: taskDir, PI_COORDINATOR_TASK: "задача", HERDR_WORKSPACE_ID: "w-withdraw" },
    async () => {
      const api = newApi();
      defaultExport(api);
      await createQuestion(api);

      const { result } = await invoke(api, "ask_user_withdraw", { question_id: "choice-storage", reason: "передумал" });
      assert.equal(result.structuredContent.status, "withdrawn");
      assert.equal(result.isError, true);
      assert.equal(result.structuredContent.answer, undefined);

      const stateDir = stateDirForTask(taskDir);
      const resolution = resolutionRecord(stateDir, "choice-storage");
      assert.equal(resolution.kind, "withdrawn");
      assert.equal(resolution.reason, "передумал");

      assert.equal(api.appendedEntries.filter((entry) => entry.customType === "ask_user.withdrawn").length, 1);
      assert.equal(api.appendedEntries.filter((entry) => entry.customType === "ask_user.answer").length, 0);
      assert.equal(existsSync(join(realpathSync(taskDir), "decisions", "choice-storage.json")), false);
    },
  );
});

test("A-07-2: отзыв после ответа даёт already_answered", async () => {
  const stateDir = tempDir();
  await withEnv({ PI_ASK_USER_STATE_DIR: stateDir, HERDR_WORKSPACE_ID: "w-withdraw-after" }, async () => {
    const api = newApi();
    defaultExport(api);
    await createQuestion(api);
    await runCommand(api, "answer choice-storage --option task-state");

    const { result } = await invoke(api, "ask_user_withdraw", { question_id: "choice-storage", reason: "поздно" });
    assert.equal(result.structuredContent.status, "already_answered");
    assert.equal(result.structuredContent.answer.option_id, "task-state");
    assert.equal(resolutionRecord(stateDir, "choice-storage").kind, "answer");
  });
});

test("A-07-3: повторный отзыв идемпотентен", async () => {
  const stateDir = tempDir();
  await withEnv({ PI_ASK_USER_STATE_DIR: stateDir, HERDR_WORKSPACE_ID: "w-withdraw-repeat" }, async () => {
    const api = newApi();
    defaultExport(api);
    await createQuestion(api);

    const first = await invoke(api, "ask_user_withdraw", { question_id: "choice-storage", reason: "раз" });
    const resolutionAfterFirst = resolutionRecord(stateDir, "choice-storage");

    const second = await invoke(api, "ask_user_withdraw", { question_id: "choice-storage", reason: "два" });
    assert.equal(second.result.structuredContent.status, "withdrawn");
    const resolutionAfterSecond = resolutionRecord(stateDir, "choice-storage");
    assert.equal(resolutionAfterSecond.resolution_id, resolutionAfterFirst.resolution_id);
    assert.equal(readdirSync(join(stateDir, "resolutions")).length, 1);
    assert.equal(api.appendedEntries.filter((entry) => entry.customType === "ask_user.withdrawn").length, 1);
  });
});

test("A-01-5 / A-07-5: ответ после отзыва и повторный ask_user дают withdrawn", async () => {
  const stateDir = tempDir();
  await withEnv({ PI_ASK_USER_STATE_DIR: stateDir, HERDR_WORKSPACE_ID: "w-withdrawn-state" }, async () => {
    const api = newApi();
    defaultExport(api);
    await createQuestion(api);
    await invoke(api, "ask_user_withdraw", { question_id: "choice-storage", reason: "отменён" });

    const answerNotifications = await runCommand(api, "answer choice-storage --option task-state");
    assert.ok(answerNotifications[0].includes("withdrawn"), answerNotifications[0]);
    assert.equal(resolutionRecord(stateDir, "choice-storage").kind, "withdrawn");
    assert.equal(api.appendedEntries.filter((entry) => entry.customType === "ask_user.answer").length, 0);

    const repeat = await invoke(api, "ask_user", validParams());
    assert.equal(repeat.result.structuredContent.status, "withdrawn");
  });
});

test("A-08-1: отзыв несуществующего вопроса инструментом даёт error без файлов", async () => {
  const stateDir = tempDir();
  await withEnv({ PI_ASK_USER_STATE_DIR: stateDir, HERDR_WORKSPACE_ID: "w-orphan-withdraw" }, async () => {
    const api = newApi();
    defaultExport(api);
    const { result } = await invoke(api, "ask_user_withdraw", { question_id: "ghost", reason: "нет" });
    assert.equal(result.structuredContent.status, "error");
    assert.equal(result.isError, true);
    assert.equal(resolutionRecord(stateDir, "ghost"), null);
  });
});

test("A-08-1: отзыв несуществующего вопроса сценарием даёт error без файлов", async () => {
  const stateDir = tempDir();
  await withEnv({ PI_ASK_USER_STATE_DIR: stateDir, HERDR_WORKSPACE_ID: "w-orphan-cli" }, async () => {
    const result = runRespond([
      "--state-dir",
      stateDir,
      "--workspace",
      "w-orphan-cli",
      "--task",
      "tool-managed:/x",
      "--question-id",
      "ghost",
      "--withdraw",
      "нет",
    ]);
    assert.notEqual(result.status, 0);
    assert.equal(JSON.parse(result.stderr).status, "error");
    assert.equal(existsSync(join(stateDir, "resolutions", "ghost.json")), false);
  });
});

test("A-07-4: внешний отзыв сценарием создаёт withdrawn без файла решения", async () => {
  const taskDir = makeTaskDir();
  const canonicalTaskDir = realpathSync(taskDir);
  await withEnv(
    { PI_COORDINATOR_TASK_DIR: taskDir, PI_COORDINATOR_TASK: "задача", HERDR_WORKSPACE_ID: "w-external-withdraw" },
    async () => {
      const api = newApi();
      defaultExport(api);
      await createQuestion(api);

      const result = runRespond([
        "--task-dir",
        taskDir,
        "--workspace",
        "w-external-withdraw",
        "--task",
        canonicalTaskDir,
        "--question-id",
        "choice-storage",
        "--withdraw",
        "внешняя причина",
      ]);
      assert.equal(result.status, 0, result.stderr);
      const report = JSON.parse(result.stdout);
      assert.equal(report.status, "withdrawn");
      assert.equal(report.reason, "внешняя причина");
      assert.equal(report.requirement, undefined, "при отзыве нет требования отразить ответ");

      const stateDir = stateDirForTask(taskDir);
      assert.equal(resolutionRecord(stateDir, "choice-storage").kind, "withdrawn");
      assert.equal(existsSync(join(canonicalTaskDir, "decisions", "choice-storage.json")), false);

      // Повторный вызов ask_user после внешнего отзыва возвращает withdrawn.
      const repeat = await invoke(api, "ask_user", validParams());
      assert.equal(repeat.result.structuredContent.status, "withdrawn");
    },
  );
});

// ---------------------------------------------------------------------------
// A-06: один файл решения и отсутствие правки state.md/rules.md
// ---------------------------------------------------------------------------

test("A-06-2: повторная проекция после restart не меняет файл решения", async () => {
  const taskDir = makeTaskDir();
  const canonicalTaskDir = realpathSync(taskDir);
  await withEnv(
    { PI_COORDINATOR_TASK_DIR: taskDir, PI_COORDINATOR_TASK: "задача", HERDR_WORKSPACE_ID: "w-reproject" },
    async () => {
      const api = newApi();
      defaultExport(api);
      await createQuestion(api);

      const first = runRespond([
        "--task-dir",
        taskDir,
        "--workspace",
        "w-reproject",
        "--task",
        canonicalTaskDir,
        "--question-id",
        "choice-storage",
        "--option",
        "task-state",
      ]);
      assert.equal(first.status, 0);
      const decisionBefore = readJson(join(canonicalTaskDir, "decisions", "choice-storage.json"));

      // «Restart»: новый процесс повторяет тот же ответ.
      const second = runRespond([
        "--task-dir",
        taskDir,
        "--workspace",
        "w-reproject",
        "--task",
        canonicalTaskDir,
        "--question-id",
        "choice-storage",
        "--option",
        "task-state",
      ]);
      assert.equal(second.status, 0);
      assert.equal(JSON.parse(second.stdout).status, "already_answered");

      const decisionAfter = readJson(join(canonicalTaskDir, "decisions", "choice-storage.json"));
      assert.deepEqual(decisionAfter, decisionBefore, "файл решения не изменился");
      assert.equal(readdirSync(join(canonicalTaskDir, "decisions")).length, 1);
    },
  );
});

test("A-06-3: отсутствующий раздел «Переданные» не создаётся", async () => {
  const taskDir = makeTaskDir();
  const rulesMd = "Правила без раздела переданные\n";
  writeFileSync(join(taskDir, "rules.md"), rulesMd, "utf8");

  await withEnv(
    { PI_COORDINATOR_TASK_DIR: taskDir, PI_COORDINATOR_TASK: "задача", HERDR_WORKSPACE_ID: "w-no-section" },
    async () => {
      const api = newApi();
      defaultExport(api);
      await createQuestion(api);
      await runCommand(api, "answer choice-storage --option task-state");

      assert.equal(readFileSync(join(taskDir, "rules.md"), "utf8"), rulesMd, "раздел не создан");
      assert.ok(decisionRecord(taskDir, "choice-storage"), "решение сохранено только в файле решения");
    },
  );
});

test("A-06: ответ не создаёт state.md и rules.md, если их не было", async () => {
  const taskDir = makeTaskDir();
  await withEnv(
    { PI_COORDINATOR_TASK_DIR: taskDir, PI_COORDINATOR_TASK: "задача", HERDR_WORKSPACE_ID: "w-no-state-files" },
    async () => {
      const api = newApi();
      defaultExport(api);
      await createQuestion(api);
      await runCommand(api, "answer choice-storage --option task-state");

      assert.equal(existsSync(join(taskDir, "state.md")), false);
      assert.equal(existsSync(join(taskDir, "rules.md")), false);
      assert.ok(decisionRecord(taskDir, "choice-storage"));
    },
  );
});

test("A-06-2: гонка одинаковых ответов сценарием создаёт один файл решения", async () => {
  const taskDir = makeTaskDir();
  const canonicalTaskDir = realpathSync(taskDir);
  await withEnv(
    { PI_COORDINATOR_TASK_DIR: taskDir, PI_COORDINATOR_TASK: "задача", HERDR_WORKSPACE_ID: "w-decision-race" },
    async () => {
      const api = newApi();
      defaultExport(api);
      await createQuestion(api);
    },
  );

  await withEnv({}, async () => {
    const args = [
      "--task-dir",
      taskDir,
      "--workspace",
      "w-decision-race",
      "--task",
      canonicalTaskDir,
      "--question-id",
      "choice-storage",
      "--option",
      "task-state",
    ];
    const [a, b] = await Promise.all([runRespondAsync(args), runRespondAsync(args)]);
    assert.equal(a.status, 0);
    assert.equal(b.status, 0);
    const statuses = [JSON.parse(a.stdout).status, JSON.parse(b.stdout).status].sort();
    assert.deepEqual(statuses, ["already_answered", "answered"]);
    assert.equal(readdirSync(join(canonicalTaskDir, "decisions")).length, 1);
  });
});

// ---------------------------------------------------------------------------
// Дополнительно: валидация аргументов и безопасный разбор CLI
// ---------------------------------------------------------------------------

test("ask_user_withdraw: валидация аргументов отклоняет недопустимый ввод", async () => {
  const stateDir = tempDir();
  await withEnv({ PI_ASK_USER_STATE_DIR: stateDir, HERDR_WORKSPACE_ID: "w-withdraw-validation" }, async () => {
    const api = newApi();
    defaultExport(api);
    const cases = [
      { question_id: "x", reason: "", extra: 1 },
      { question_id: "x", reason: "   " },
      { question_id: "bad id", reason: "причина" },
      { question_id: "x" },
    ];
    for (const params of cases) {
      const { result } = await invoke(api, "ask_user_withdraw", params);
      assert.equal(result.structuredContent.status, "error");
      assert.equal(result.isError, true);
    }
    assert.equal(existsSync(join(stateDir, "resolutions", "x.json")), false);
  });
});

test("команда /ask-user отклоняет некорректный разбор аргументов", async () => {
  const stateDir = tempDir();
  await withEnv({ PI_ASK_USER_STATE_DIR: stateDir, HERDR_WORKSPACE_ID: "w-cmd-parse" }, async () => {
    const api = newApi();
    defaultExport(api);
    const bad = [
      "unknown foo",
      "answer choice-storage",
      "answer choice-storage --bogus x",
      "withdraw",
      "answer bad/id --option task-state",
    ];
    for (const args of bad) {
      const notifications = await runCommand(api, args);
      assert.equal(notifications.length, 1, args);
      assert.ok(notifications[0].includes("error"), `${args} -> ${notifications[0]}`);
    }
  });
});

test("A-08: отзыв по claim без копии вопроса работает и проверяет маршрут", async () => {
  const stateDir = tempDir();
  await withEnv({ PI_ASK_USER_STATE_DIR: stateDir, HERDR_WORKSPACE_ID: "w-claim-only" }, async () => {
    const api = newApi();
    defaultExport(api);
    await createQuestion(api);
    unlinkSync(join(stateDir, "questions", "choice-storage.json"));

    const { result } = await invoke(api, "ask_user_withdraw", { question_id: "choice-storage", reason: "по claim" });
    assert.equal(result.structuredContent.status, "withdrawn");
    assert.equal(resolutionRecord(stateDir, "choice-storage").kind, "withdrawn");
  });
});

test("A-01 / M-06-3: свободный ответ сценарием и повтор ask_user с принятым текстом", async () => {
  const stateDir = tempDir();
  const cwd = tempDir("cwd-free-");
  const task = `tool-managed:${realpathSync(cwd)}`;
  await withEnv({ PI_ASK_USER_STATE_DIR: stateDir, HERDR_WORKSPACE_ID: "w-free-cli" }, async () => {
    const api = newApi({ cwd });
    defaultExport(api);
    await createQuestion(api);

    const result = runRespond([
      "--state-dir",
      stateDir,
      "--workspace",
      "w-free-cli",
      "--task",
      task,
      "--question-id",
      "choice-storage",
      "--text",
      "свободный текст",
    ]);
    assert.equal(result.status, 0, result.stderr);
    const report = JSON.parse(result.stdout);
    assert.equal(report.status, "answered");
    assert.equal(report.answer.kind, "free");
    assert.equal(report.answer.text, "свободный текст");

    const repeat = await invoke(api, "ask_user", validParams());
    assert.equal(repeat.result.structuredContent.status, "already_answered");
    assert.equal(repeat.result.structuredContent.answer.kind, "free");
    assert.ok(repeat.result.content[0].text.includes("свободный текст"));
  });
});

test("A-04 / I-02: ответный CLI безопасно разбирает и отклоняет аргументы", async () => {
  const help = runRespond(["--help"]);
  assert.equal(help.status, 0);
  assert.ok(help.stdout.includes("--question-id"));

  const cases = [
    [["--bogus", "x"], "неизвестный аргумент"],
    [["--state-dir"], "нет значения"],
    [
      ["--task-dir", "/a", "--state-dir", "/b", "--workspace", "w", "--task", "t", "--question-id", "q", "--option", "o"],
      "ровно один из --task-dir или --state-dir",
    ],
    [
      ["--state-dir", "/a", "--workspace", "w", "--task", "t", "--question-id", "q"],
      "ровно один из --option, --text или --withdraw",
    ],
    [["--state-dir", "/a", "--task", "t", "--question-id", "q", "--option", "o"], "--workspace"],
    [["--state-dir", "/a", "--workspace", "w", "--question-id", "q", "--option", "o"], "--task"],
    [["--state-dir", "/a", "--workspace", "w", "--task", "t", "--option", "o"], "--question-id"],
  ];
  for (const [args, expected] of cases) {
    const result = runRespond(args);
    assert.notEqual(result.status, 0, args.join(" "));
    assert.ok(result.stderr.includes(expected), `${args.join(" ")} -> ${result.stderr}`);
  }
});

test("A-07: отзыв командой /ask-user withdraw создаёт withdrawn без решения", async () => {
  const taskDir = makeTaskDir();
  await withEnv(
    { PI_COORDINATOR_TASK_DIR: taskDir, PI_COORDINATOR_TASK: "задача", HERDR_WORKSPACE_ID: "w-command-withdraw" },
    async () => {
      const api = newApi();
      defaultExport(api);
      await createQuestion(api);

      const notifications = await runCommand(api, "withdraw choice-storage команда передумала");
      assert.equal(notifications.length, 1);
      assert.ok(notifications[0].includes("withdrawn"), notifications[0]);

      const stateDir = stateDirForTask(taskDir);
      const resolution = resolutionRecord(stateDir, "choice-storage");
      assert.equal(resolution.kind, "withdrawn");
      assert.equal(resolution.reason, "команда передумала");
      assert.equal(api.appendedEntries.filter((entry) => entry.customType === "ask_user.withdrawn").length, 1);
      assert.equal(existsSync(join(realpathSync(taskDir), "decisions", "choice-storage.json")), false);
    },
  );
});

test("A-07: отзыв командой без причины использует причину по умолчанию", async () => {
  const stateDir = tempDir();
  await withEnv({ PI_ASK_USER_STATE_DIR: stateDir, HERDR_WORKSPACE_ID: "w-command-withdraw-default" }, async () => {
    const api = newApi();
    defaultExport(api);
    await createQuestion(api);

    const notifications = await runCommand(api, "withdraw choice-storage");
    assert.equal(notifications.length, 1);
    assert.ok(notifications[0].includes("withdrawn"));
    const resolution = resolutionRecord(stateDir, "choice-storage");
    assert.equal(resolution.kind, "withdrawn");
    assert.ok(resolution.reason.length > 0);
  });
});

test("A-06-2: повторный respond.js восстанавливает отсутствующий decision", async () => {
  const taskDir = makeTaskDir();
  const canonicalTaskDir = realpathSync(taskDir);

  await withEnv(
    { PI_COORDINATOR_TASK_DIR: taskDir, PI_COORDINATOR_TASK: "задача", HERDR_WORKSPACE_ID: "w-repair-decision" },
    async () => {
      const api = newApi();
      defaultExport(api);
      await createQuestion(api);
    },
  );

  await withEnv({}, async () => {
    const args = [
      "--task-dir",
      taskDir,
      "--workspace",
      "w-repair-decision",
      "--task",
      canonicalTaskDir,
      "--question-id",
      "choice-storage",
      "--option",
      "task-state",
    ];
    const first = runRespond(args);
    assert.equal(first.status, 0, first.stderr);
    assert.equal(JSON.parse(first.stdout).status, "answered");

    // Моделируем сбой между созданием resolution и decision.
    const decisionPath = join(canonicalTaskDir, "decisions", "choice-storage.json");
    unlinkSync(decisionPath);

    const second = runRespond(args);
    assert.equal(second.status, 0, second.stderr);
    assert.equal(JSON.parse(second.stdout).status, "already_answered");
    assert.ok(existsSync(decisionPath), "decision восстановлен повторным вызовом");
  });
});
