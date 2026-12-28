/**
 * Фальшивый набор ядра (CORE-7).
 *
 * Проверяет наблюдаемое поведение пакета `pi-ask-user` через публичные
 * границы: загрузку собранной точки входа (`loadBuiltExtension`), двойник
 * Extension API, файлы состояния и разбор напечатанной команды. Внутренние
 * модули `src/` не импортируются.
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
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parseShellCommand } from "../drivers/cli.mjs";
import { createExtensionApiDouble } from "../drivers/extension-api.mjs";
import { loadBuiltExtension } from "../drivers/loader.mjs";
import { createSessionDouble } from "../drivers/session.mjs";
import { ROOT } from "../drivers/paths.mjs";

const { defaultExport } = await loadBuiltExtension(ROOT);

const WORKER = fileURLToPath(new URL("./core-process-worker.mjs", import.meta.url));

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

function tempDir(prefix = "pi-ask-user-core-") {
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

async function invoke(api, params, options = {}) {
  return api.invokeTool("ask_user", params, options);
}

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function pendingRecord(stateDir) {
  const path = join(stateDir, "pending.json");
  return existsSync(path) ? readJson(path) : null;
}

function questionRecord(stateDir, id) {
  const path = join(stateDir, "questions", `${id}.json`);
  return existsSync(path) ? readJson(path) : null;
}

function resolutionRecord(stateDir, id) {
  const path = join(stateDir, "resolutions", `${id}.json`);
  return existsSync(path) ? readJson(path) : null;
}

function writeResolution(stateDir, { questionId, workspace, task, idempotencyKey, kind = "answer" }) {
  mkdirSync(join(stateDir, "resolutions"), { recursive: true });
  const record = {
    schema: "ask_user/v1",
    type: "resolution",
    kind,
    question_id: questionId,
    workspace,
    task,
    idempotency_key: idempotencyKey,
    resolution_id: `res-${"0".repeat(64)}`,
    source: "main",
    submitted_at: new Date().toISOString(),
  };
  if (kind === "answer") {
    record.answer = { kind: "option", option_id: "task-state", label: "Сохранить в состоянии задачи" };
  } else {
    record.reason = "вопрос отозван";
  }
  writeFileSync(join(stateDir, "resolutions", `${questionId}.json`), JSON.stringify(record), "utf8");
  return record;
}

/** Извлекает строки-команды (начинающиеся с `node `) из текста. */
function commandLines(text) {
  return text.split("\n").filter((line) => line.startsWith("node "));
}

function runWorker(params, env, cwd = "/tmp/pi-ask-user-work") {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [WORKER, JSON.stringify({ mode: "print", cwd, params })],
      {
        env: { ...process.env, ...env },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let out = "";
    let err = "";
    child.stdout.on("data", (chunk) => {
      out += chunk;
    });
    child.stderr.on("data", (chunk) => {
      err += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) {
        reject(new Error(`worker завершился с кодом ${code}: ${err}`));
        return;
      }
      resolve(JSON.parse(out));
    });
  });
}

// ---------------------------------------------------------------------------
// Q-01 / Q-02: валидация и доверенная маршрутизация
// ---------------------------------------------------------------------------

test("Q-01-1: полный допустимый запрос сохраняет вопрос и возвращает waiting_user", async () => {
  const stateDir = tempDir();
  const cwd = tempDir("pi-ask-user-cwd-");
  await withEnv({ PI_ASK_USER_STATE_DIR: stateDir, HERDR_WORKSPACE_ID: "w-q01", HERDR_TAB_ID: "w-q01:t1", HERDR_PANE_ID: "w-q01:p1" }, async () => {
    const api = newApi({ cwd });
    defaultExport(api);
    const { result } = await invoke(api, validParams());

    assert.equal(result.structuredContent.status, "waiting_user");
    assert.equal(result.isError, false);
    assert.equal(result.terminate, true);
    assert.equal(result.structuredContent.workspace, "w-q01");
    assert.equal(result.structuredContent.mode, "print");
    assert.ok(result.structuredContent.question_file.endsWith("questions/choice-storage.json"));
    assert.ok(result.structuredContent.resolution_file.endsWith("resolutions/choice-storage.json"));
    assert.equal(result.structuredContent.question.topic, "Хранение решения");
    assert.equal(result.structuredContent.question.options.length, 2);
    assert.ok(/^sha256:[0-9a-f]{64}$/.test(result.structuredContent.idempotency_key));

    const text = result.content[0].text;
    assert.ok(text.includes("Хранение решения"));
    assert.ok(text.includes("Какой вариант использовать?"));
    assert.ok(text.includes(result.structuredContent.question_file));
    assert.ok(text.includes("node "));

    // Публикация вопроса владельцем claim (custom entry).
    assert.equal(api.appendedEntries.length, 1);
    assert.equal(api.appendedEntries[0].customType, "ask_user.question");
    assert.equal(api.appendedEntries[0].data.question_id, "choice-storage");

    // Outbox: claim, копия вопроса, каталоги исходов.
    assert.ok(pendingRecord(stateDir));
    assert.equal(pendingRecord(stateDir).question_id, "choice-storage");
    assert.ok(questionRecord(stateDir, "choice-storage"));
    assert.ok(existsSync(join(stateDir, "resolutions")));
  });
});

test("Q-01-2: недопустимый option.id отклоняется до создания вопроса", async () => {
  const stateDir = tempDir();
  await withEnv({ PI_ASK_USER_STATE_DIR: stateDir }, async () => {
    const api = newApi();
    defaultExport(api);
    const cases = [
      { id: "" },
      { id: "bad id" },
      { id: "bad;id" },
      { id: "a".repeat(129) },
    ];
    for (const extra of cases) {
      const params = validParams({
        options: [
          { id: extra.id, label: "Первый", consequence: "Последствие", recommended: true },
          { id: "second", label: "Второй", consequence: "Последствие", recommended: false },
        ],
      });
      const { result } = await invoke(api, params);
      assert.equal(result.structuredContent.status, "error", `id=${extra.id}`);
      assert.equal(result.isError, true);
    }
    assert.equal(existsSync(join(stateDir, "pending.json")), false);
    assert.equal(api.appendedEntries.length, 0);
  });
});

test("Q-01-2: повторяющийся option.id отклоняется", async () => {
  const stateDir = tempDir();
  await withEnv({ PI_ASK_USER_STATE_DIR: stateDir }, async () => {
    const api = newApi();
    defaultExport(api);
    const params = validParams({
      options: [
        { id: "dup", label: "Первый", consequence: "Последствие", recommended: true },
        { id: "dup", label: "Второй", consequence: "Последствие", recommended: false },
      ],
    });
    const { result } = await invoke(api, params);
    assert.equal(result.structuredContent.status, "error");
    assert.equal(existsSync(join(stateDir, "pending.json")), false);
  });
});

test("Q-01-3: недопустимый question_id отклоняется", async () => {
  const stateDir = tempDir();
  await withEnv({ PI_ASK_USER_STATE_DIR: stateDir }, async () => {
    const api = newApi();
    defaultExport(api);
    for (const question_id of ["", "a".repeat(129), "bad id", "bad/id"]) {
      const { result } = await invoke(api, validParams({ question_id }));
      assert.equal(result.structuredContent.status, "error", question_id);
      assert.equal(result.structuredContent.question, undefined);
    }
  });
});

test("Q-01-4: отсутствие «По документам» отклоняется", async () => {
  const stateDir = tempDir();
  await withEnv({ PI_ASK_USER_STATE_DIR: stateDir }, async () => {
    const api = newApi();
    defaultExport(api);
    const { result } = await invoke(api, validParams({ docs: "записей нет" }));
    assert.equal(result.structuredContent.status, "error");
    assert.ok(result.content[0].text.includes("По документам"));
  });
});

test("Q-01-5: рекомендация не первым отклоняется", async () => {
  const stateDir = tempDir();
  await withEnv({ PI_ASK_USER_STATE_DIR: stateDir }, async () => {
    const api = newApi();
    defaultExport(api);
    const params = validParams({
      options: [
        { id: "a", label: "Первый", consequence: "Последствие", recommended: false },
        { id: "b", label: "Второй", consequence: "Последствие", recommended: true },
      ],
    });
    const { result } = await invoke(api, params);
    assert.equal(result.structuredContent.status, "error");
  });
});

test("Q-02-1: неизвестные ключи и маршрутные поля отклоняются, additionalProperties: false", async () => {
  const stateDir = tempDir();
  await withEnv({ PI_ASK_USER_STATE_DIR: stateDir }, async () => {
    const api = newApi();
    defaultExport(api);
    const tool = api.tools.get("ask_user");
    assert.equal(tool.parameters.additionalProperties, false);

    const { result } = await invoke(api, { ...validParams(), workspace: "чужой", statePath: "/x" });
    assert.equal(result.structuredContent.status, "error");
    assert.ok(result.content[0].text.includes("workspace") || result.content[0].text.includes("statePath"));
    assert.equal(existsSync(join(stateDir, "pending.json")), false);
  });
});

// ---------------------------------------------------------------------------
// R-01 / R-02: маршрут и размещение outbox
// ---------------------------------------------------------------------------

test("R-01-1 / R-02-1: task-owned режим использует PI_COORDINATOR_TASK_DIR", async () => {
  const taskDir = join(tempDir(), "task с пробелом");
  const cwd = tempDir();
  await withEnv({ PI_COORDINATOR_TASK_DIR: taskDir, PI_COORDINATOR_TASK: "задача-1", HERDR_WORKSPACE_ID: "w-task" }, async () => {
    const api = newApi({ cwd });
    defaultExport(api);
    const { result } = await invoke(api, validParams());

    assert.equal(result.structuredContent.task, realpathSync(taskDir));
    const stateDir = join(realpathSync(taskDir), "ask-user");
    assert.equal(result.structuredContent.question_file, join(stateDir, "questions", "choice-storage.json"));
    assert.ok(existsSync(join(stateDir, "pending.json")));
    assert.equal(pendingRecord(stateDir).question_id, "choice-storage");
  });
});

test("R-01-2 / R-02-2: tool-managed маршрут стабилен по workspace + cwd", async () => {
  const cwd = tempDir();
  const stateDirA = tempDir("state-a-");
  const stateDirB = tempDir("state-b-");
  const params = validParams();
  const seen = {};
  for (const [name, stateDir] of [["a", stateDirA], ["b", stateDirB]]) {
    await withEnv({ PI_ASK_USER_STATE_DIR: stateDir, HERDR_WORKSPACE_ID: "w-tool" }, async () => {
      const api = newApi({ cwd });
      defaultExport(api);
      const { result } = await invoke(api, params);
      assert.equal(result.structuredContent.task, `tool-managed:${realpathSync(cwd)}`);
      seen[name] = result.structuredContent.idempotency_key;
    });
  }
  // Одинаковый маршрут + содержимое — одинаковый ключ идемпотентности.
  assert.equal(seen.a, seen.b);
});

test("R-02-3: разные PI_ASK_USER_STATE_DIR изолированы", async () => {
  const cwd = tempDir();
  const stateDir1 = tempDir("iso-1-");
  const stateDir2 = tempDir("iso-2-");

  await withEnv({ PI_ASK_USER_STATE_DIR: stateDir1, HERDR_WORKSPACE_ID: "w-iso" }, async () => {
    const api = newApi({ cwd });
    defaultExport(api);
    await invoke(api, validParams());
  });
  await withEnv({ PI_ASK_USER_STATE_DIR: stateDir2, HERDR_WORKSPACE_ID: "w-iso" }, async () => {
    const api = newApi({ cwd });
    defaultExport(api);
    await invoke(api, validParams({ question_id: "other-question" }));
  });

  assert.ok(existsSync(join(stateDir1, "pending.json")));
  assert.ok(existsSync(join(stateDir2, "pending.json")));
  assert.equal(pendingRecord(stateDir1).question_id, "choice-storage");
  assert.equal(pendingRecord(stateDir2).question_id, "other-question");
  assert.equal(existsSync(join(stateDir1, "questions", "other-question.json")), false);
  assert.equal(existsSync(join(stateDir2, "questions", "choice-storage.json")), false);
});

// ---------------------------------------------------------------------------
// R-03: идемпотентность, повтор и конфликт
// ---------------------------------------------------------------------------

test("R-03-1 / M-06-2: повтор ожидающего вопроса возвращает тот же waiting_user без дублей", async () => {
  const stateDir = tempDir();
  await withEnv({ PI_ASK_USER_STATE_DIR: stateDir, HERDR_WORKSPACE_ID: "w-repeat" }, async () => {
    const api = newApi();
    defaultExport(api);
    const first = await invoke(api, validParams());
    const second = await invoke(api, validParams());

    assert.equal(second.result.structuredContent.status, "waiting_user");
    assert.equal(second.result.terminate, true);
    assert.equal(second.result.structuredContent.idempotency_key, first.result.structuredContent.idempotency_key);
    assert.equal(api.appendedEntries.length, 1, "второй диалог/запись не создаются");
    assert.equal(readdirSync(join(stateDir, "questions")).length, 1);
  });
});

test("R-03-2 / M-06-3: повтор после ответа возвращает already_answered", async () => {
  const stateDir = tempDir();
  await withEnv({ PI_ASK_USER_STATE_DIR: stateDir, HERDR_WORKSPACE_ID: "w-answered" }, async () => {
    const api = newApi();
    defaultExport(api);
    const first = await invoke(api, validParams());
    writeResolution(stateDir, {
      questionId: "choice-storage",
      workspace: "w-answered",
      task: first.result.structuredContent.task,
      idempotencyKey: first.result.structuredContent.idempotency_key,
      kind: "answer",
    });

    const second = await invoke(api, validParams());
    assert.equal(second.result.structuredContent.status, "already_answered");
    assert.equal(second.result.isError, true);
    assert.equal(second.result.structuredContent.answer.kind, "option");
    assert.equal(second.result.structuredContent.answer.option_id, "task-state");
    assert.ok(second.result.structuredContent.answer_id);
    assert.equal(second.result.structuredContent.question_id, "choice-storage");
  });
});

test("R-03-3 / X-02-1: исход без записи вопроса не создаёт новый вопрос и не реконструирует группу", async () => {
  const stateDir = tempDir();
  const task = `tool-managed:${realpathSync(tempDir("cwd-"))}`;
  await withEnv({ PI_ASK_USER_STATE_DIR: stateDir, HERDR_WORKSPACE_ID: "w-defect" }, async () => {
    writeResolution(stateDir, {
      questionId: "orphan",
      workspace: "w-defect",
      task,
      idempotencyKey: "sha256:orphan",
      kind: "answer",
    });
    const api = newApi({ cwd: task.replace("tool-managed:", "") });
    defaultExport(api);
    const { result } = await invoke(api, validParams({ question_id: "orphan" }));

    assert.equal(result.structuredContent.status, "already_answered");
    assert.equal(result.structuredContent.question, undefined);
    assert.equal(result.structuredContent.question_id, undefined);
    assert.ok(result.structuredContent.answer);
    assert.ok(result.structuredContent.answer_id);
    assert.equal(existsSync(join(stateDir, "pending.json")), false);
  });
});

test("R-03-4: конфликт содержимого не перезаписывает сохранённый вопрос", async () => {
  const stateDir = tempDir();
  await withEnv({ PI_ASK_USER_STATE_DIR: stateDir, HERDR_WORKSPACE_ID: "w-conflict" }, async () => {
    const api = newApi();
    defaultExport(api);
    const first = await invoke(api, validParams());
    const before = readJson(join(stateDir, "questions", "choice-storage.json"));

    const { result } = await invoke(api, validParams({ question: "Другой вопрос?" }));
    assert.equal(result.structuredContent.status, "conflict");
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent.question_id, "choice-storage");
    assert.equal(result.structuredContent.question.question, "Какой вариант использовать?");

    const after = readJson(join(stateDir, "questions", "choice-storage.json"));
    assert.deepEqual(after, before, "сохранённый вопрос не изменён");
    assert.equal(result.structuredContent.idempotency_key, first.result.structuredContent.idempotency_key);
  });
});

test("R-03-5: независимые координаторы не блокируют друг друга", async () => {
  const stateDirA = tempDir("coord-a-");
  const stateDirB = tempDir("coord-b-");
  const cwd = tempDir("cwd-");
  let keyA;
  let keyB;
  await withEnv({ PI_ASK_USER_STATE_DIR: stateDirA, HERDR_WORKSPACE_ID: "ws-a" }, async () => {
    const api = newApi({ cwd });
    defaultExport(api);
    const { result } = await invoke(api, validParams({ question_id: "local-id" }));
    keyA = result.structuredContent.idempotency_key;
  });
  await withEnv({ PI_ASK_USER_STATE_DIR: stateDirB, HERDR_WORKSPACE_ID: "ws-b" }, async () => {
    const api = newApi({ cwd });
    defaultExport(api);
    const { result } = await invoke(api, validParams({ question_id: "local-id" }));
    keyB = result.structuredContent.idempotency_key;
  });
  assert.notEqual(keyA, keyB);
  assert.equal(pendingRecord(stateDirA).question_id, "local-id");
  assert.equal(pendingRecord(stateDirB).question_id, "local-id");
});

// ---------------------------------------------------------------------------
// R-04: один ожидающий вопрос и busy
// ---------------------------------------------------------------------------

test("R-04-1 / X-01-2: новый вопрос при ожидающем возвращает busy с pending_question_id", async () => {
  const stateDir = tempDir();
  await withEnv({ PI_ASK_USER_STATE_DIR: stateDir, HERDR_WORKSPACE_ID: "w-busy" }, async () => {
    const api = newApi();
    defaultExport(api);
    await invoke(api, validParams());
    const { result } = await invoke(api, validParams({ question_id: "second" }));

    assert.equal(result.structuredContent.status, "busy");
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent.pending_question_id, "choice-storage");
    assert.equal(result.structuredContent.question, undefined);
    assert.equal(existsSync(join(stateDir, "questions", "second.json")), false);
  });
});

test("R-04-2: нечитаемый pending.json — ошибка, файл не удаляется", async () => {
  const stateDir = tempDir();
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(stateDir, "pending.json"), "{не json", "utf8");
  await withEnv({ PI_ASK_USER_STATE_DIR: stateDir }, async () => {
    const api = newApi();
    defaultExport(api);
    const { result } = await invoke(api, validParams());
    assert.equal(result.structuredContent.status, "error");
    assert.equal(result.isError, true);
    assert.ok(existsSync(join(stateDir, "pending.json")), "повреждённый файл не удаляется");
    assert.equal(existsSync(join(stateDir, "questions", "choice-storage.json")), false);
  });
});

// ---------------------------------------------------------------------------
// R-05: устаревший claim, гонки и атомарность
// ---------------------------------------------------------------------------

test("R-05-4 / R-06-2: устаревший claim заменяется новым вопросом с сохранением копии", async () => {
  const stateDir = tempDir();
  await withEnv({ PI_ASK_USER_STATE_DIR: stateDir, HERDR_WORKSPACE_ID: "w-stale" }, async () => {
    const api = newApi();
    defaultExport(api);
    const old = await invoke(api, validParams({ question_id: "old-question" }));
    writeResolution(stateDir, {
      questionId: "old-question",
      workspace: "w-stale",
      task: old.result.structuredContent.task,
      idempotencyKey: old.result.structuredContent.idempotency_key,
      kind: "answer",
    });

    const { result } = await invoke(api, validParams({ question_id: "fresh-question" }));
    assert.equal(result.structuredContent.status, "waiting_user");
    assert.equal(pendingRecord(stateDir).question_id, "fresh-question");
    assert.ok(questionRecord(stateDir, "old-question"), "копия устаревшего вопроса сохранена");
    assert.ok(questionRecord(stateDir, "fresh-question"));
  });
});

test("R-05-1: два процесса одной области — один занимает слот, второй получает busy", async () => {
  const stateDir = tempDir();
  const cwd = tempDir("cwd-race-");
  const env = { PI_ASK_USER_STATE_DIR: stateDir, HERDR_WORKSPACE_ID: "w-race" };
  await withEnv(env, async () => {
    const [a, b] = await Promise.all([
      runWorker(validParams({ question_id: "proc-a" }), env),
      runWorker(validParams({ question_id: "proc-b" }), env),
    ]);
    const statuses = [a.structured.status, b.structured.status].sort();
    assert.deepEqual(statuses, ["busy", "waiting_user"]);
    const winner = a.structured.status === "waiting_user" ? a : b;
    const loser = a.structured.status === "busy" ? a : b;
    assert.equal(pendingRecord(stateDir).question_id, winner.structured.question_id);
    assert.equal(loser.structured.pending_question_id, winner.structured.question_id);
  });
});

test("R-05-2: гонка одинакового question_id не даёт busy и не дублирует вопрос", async () => {
  const stateDir = tempDir();
  const env = { PI_ASK_USER_STATE_DIR: stateDir, HERDR_WORKSPACE_ID: "w-same" };
  await withEnv(env, async () => {
    const [a, b] = await Promise.all([
      runWorker(validParams({ question_id: "same-question" }), env),
      runWorker(validParams({ question_id: "same-question" }), env),
    ]);
    assert.equal(a.structured.status, "waiting_user");
    assert.equal(b.structured.status, "waiting_user");
    assert.equal(a.structured.idempotency_key, b.structured.idempotency_key);
    assert.equal(readdirSync(join(stateDir, "questions")).length, 1);
  });
});

test("R-05-3: гонка конфликтующего содержимого — один публикует, второй conflict", async () => {
  const stateDir = tempDir();
  const env = { PI_ASK_USER_STATE_DIR: stateDir, HERDR_WORKSPACE_ID: "w-race-conflict" };
  await withEnv(env, async () => {
    const [a, b] = await Promise.all([
      runWorker(validParams({ question_id: "race-id", question: "Содержимое A?" }), env),
      runWorker(validParams({ question_id: "race-id", question: "Содержимое B?" }), env),
    ]);
    const statuses = [a.structured.status, b.structured.status].sort();
    assert.deepEqual(statuses, ["conflict", "waiting_user"]);
    const stored = questionRecord(stateDir, "race-id");
    const winner = a.structured.status === "waiting_user" ? a : b;
    assert.equal(stored.question.question, winner.structured.question.question);
  });
});

test("R-05-5: два читателя устаревшего claim — один публикует, второй busy", async () => {
  const stateDir = tempDir();
  const cwd = tempDir("cwd-stale-race-");
  const env = { PI_ASK_USER_STATE_DIR: stateDir, HERDR_WORKSPACE_ID: "w-stale-race" };
  await withEnv(env, async () => {
    const api = newApi({ cwd });
    defaultExport(api);
    const old = await invoke(api, validParams({ question_id: "resolved-x" }));
    writeResolution(stateDir, {
      questionId: "resolved-x",
      workspace: "w-stale-race",
      task: old.result.structuredContent.task,
      idempotencyKey: old.result.structuredContent.idempotency_key,
      kind: "answer",
    });

    const [y, z] = await Promise.all([
      runWorker(validParams({ question_id: "fresh-y" }), env),
      runWorker(validParams({ question_id: "fresh-z" }), env),
    ]);
    const statuses = [y.structured.status, z.structured.status].sort();
    assert.deepEqual(statuses, ["busy", "waiting_user"]);
    const winner = y.structured.status === "waiting_user" ? y : z;
    assert.equal(pendingRecord(stateDir).question_id, winner.structured.question_id);
    assert.ok(questionRecord(stateDir, "resolved-x"), "копия X сохранена");
    assert.ok(questionRecord(stateDir, winner.structured.question_id), "свежий вопрос сохранён");
  });
});

// ---------------------------------------------------------------------------
// X-01 / X-03: контракт результата
// ---------------------------------------------------------------------------

test("X-01-1: ошибка валидации содержит только status/workspace/task/mode", async () => {
  const stateDir = tempDir();
  await withEnv({ PI_ASK_USER_STATE_DIR: stateDir, HERDR_WORKSPACE_ID: "w-x" }, async () => {
    const api = newApi();
    defaultExport(api);
    const { result } = await invoke(api, { question_id: "x" });
    assert.equal(result.structuredContent.status, "error");
    assert.deepEqual(Object.keys(result.structuredContent).sort(), ["mode", "status", "task", "workspace"]);
  });
});

test("X-01-4: сбой после сохранения вопроса даёт error с группой вопроса", async () => {
  const stateDir = tempDir();
  await withEnv({ PI_ASK_USER_STATE_DIR: stateDir, HERDR_WORKSPACE_ID: "w-savefail" }, async () => {
    const session = createSessionDouble();
    session.appendCustomEntry = () => {
      throw new Error("сбой записи сессии");
    };
    const api = newApi({ sessionManager: session });
    defaultExport(api);
    const { result } = await invoke(api, validParams());

    assert.equal(result.structuredContent.status, "error");
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent.question_id, "choice-storage");
    assert.ok(result.structuredContent.question_file);
    assert.ok(existsSync(join(stateDir, "questions", "choice-storage.json")), "вопрос сохранён в outbox");
  });
});

test("X-01-6 / X-03-2: already_answered несёт группу вопроса и принятый ответ", async () => {
  const stateDir = tempDir();
  await withEnv({ PI_ASK_USER_STATE_DIR: stateDir, HERDR_WORKSPACE_ID: "w-x6" }, async () => {
    const api = newApi();
    defaultExport(api);
    const first = await invoke(api, validParams());
    writeResolution(stateDir, {
      questionId: "choice-storage",
      workspace: "w-x6",
      task: first.result.structuredContent.task,
      idempotencyKey: first.result.structuredContent.idempotency_key,
      kind: "answer",
    });
    const { result } = await invoke(api, validParams());
    assert.equal(result.structuredContent.status, "already_answered");
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent.answer.option_id, "task-state");
    assert.ok(result.structuredContent.answer_id);
    assert.equal(result.terminate, undefined);
  });
});

test("X-03-2: исход отзыва возвращает withdrawn с isError: true без ответа", async () => {
  const stateDir = tempDir();
  await withEnv({ PI_ASK_USER_STATE_DIR: stateDir, HERDR_WORKSPACE_ID: "w-withdrawn" }, async () => {
    const api = newApi();
    defaultExport(api);
    const first = await invoke(api, validParams());
    writeResolution(stateDir, {
      questionId: "choice-storage",
      workspace: "w-withdrawn",
      task: first.result.structuredContent.task,
      idempotencyKey: first.result.structuredContent.idempotency_key,
      kind: "withdrawn",
    });
    const { result } = await invoke(api, validParams());
    assert.equal(result.structuredContent.status, "withdrawn");
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent.answer, undefined);
    assert.equal(result.structuredContent.answer_id, undefined);
  });
});

test("X-01 / CORE-5: outputSchema объявляет восемь статусов и executionMode sequential", () => {
  const api = newApi();
  defaultExport(api);
  const tool = api.tools.get("ask_user");
  assert.equal(tool.executionMode, "sequential");
  const statuses = tool.outputSchema.properties.status.anyOf.map((item) => item.const).sort();
  assert.deepEqual(statuses, [
    "aborted",
    "already_answered",
    "answered",
    "busy",
    "conflict",
    "error",
    "waiting_user",
    "withdrawn",
  ]);
});

// ---------------------------------------------------------------------------
// A-05: безопасная команда адресного ответа
// ---------------------------------------------------------------------------

test("A-05-1: команда адресного ответа разбирается целиком в обоих режимах", async () => {
  // Task-owned: каталог задачи с пробелом.
  const taskDir = join(tempDir(), "task с пробелом");
  const cwd = tempDir("cwd-cmd-");
  await withEnv({ PI_COORDINATOR_TASK_DIR: taskDir, HERDR_WORKSPACE_ID: "w-cmd" }, async () => {
    const api = newApi({ cwd });
    defaultExport(api);
    const { result } = await invoke(api, validParams());
    const lines = commandLines(result.content[0].text);
    assert.ok(lines.length >= 4);
    const optionLine = lines.find((line) => line.includes("--option 'task-state'"));
    assert.ok(optionLine, "есть команда для первого варианта");
    const tokens = parseShellCommand(optionLine);
    assert.equal(tokens[0], "node");
    assert.ok(tokens[1].endsWith("dist/respond.js"));
    assert.deepEqual(tokens.slice(2), [
      "--task-dir",
      realpathSync(taskDir),
      "--workspace",
      "w-cmd",
      "--task",
      realpathSync(taskDir),
      "--question-id",
      "choice-storage",
      "--option",
      "task-state",
    ]);
  });

  // Tool-managed: каталог состояния с пробелом и свободный ответ с кавычками.
  const stateDir = join(tempDir(), "state с пробелом");
  await withEnv({ PI_ASK_USER_STATE_DIR: stateDir, HERDR_WORKSPACE_ID: "w-cmd2" }, async () => {
    const api = newApi({ cwd });
    defaultExport(api);
    const { result } = await invoke(api, validParams());
    const lines = commandLines(result.content[0].text);
    const freeLine = lines.find((line) => line.includes("--text"));
    assert.ok(freeLine);
    const tokens = parseShellCommand(freeLine);
    const stateIndex = tokens.indexOf("--state-dir");
    assert.ok(stateIndex >= 0);
    assert.equal(tokens[stateIndex + 1], stateDir);
    const textIndex = tokens.indexOf("--text");
    assert.ok(textIndex >= 0);
    assert.equal(tokens[textIndex + 1], "Свободный ответ (например: 'да' или 'нет')");
  });
});

test("A-05-1: сборка команды не создаёт побочных файлов и временных артефактов", async () => {
  const stateDir = tempDir();
  await withEnv({ PI_ASK_USER_STATE_DIR: stateDir, HERDR_WORKSPACE_ID: "w-noside" }, async () => {
    const api = newApi();
    defaultExport(api);
    await invoke(api, validParams());
    const entries = readdirSync(stateDir).sort();
    assert.deepEqual(entries, ["claim.lock", "pending.json", "questions", "resolutions"]);
    const questions = readdirSync(join(stateDir, "questions"));
    assert.deepEqual(questions, ["choice-storage.json"]);
    assert.equal(readdirSync(join(stateDir, "resolutions")).length, 0);
  });
});

// ---------------------------------------------------------------------------
// M-06 / M-07: пакетный режим без UI и ожидания
// ---------------------------------------------------------------------------

test("M-06-1: print/json не вызывают UI-методы и возвращают результат немедленно", async () => {
  for (const mode of ["print", "json"]) {
    const stateDir = tempDir();
    const ui = recordingUi();
    await withEnv({ PI_ASK_USER_STATE_DIR: stateDir, HERDR_WORKSPACE_ID: "w-m06" }, async () => {
      const api = newApi({ mode, ui });
      defaultExport(api);
      const { result } = await invoke(api, validParams());
      assert.equal(result.structuredContent.mode, mode);
      assert.equal(result.structuredContent.status, "waiting_user");
      assert.equal(result.terminate, true);
      assert.equal(ui.calls.length, 0, `UI не вызывается в ${mode}`);
    });
  }
});

test("M-07-1: пакетный результат несёт полный текст, путь файла вопроса и команду", async () => {
  const stateDir = tempDir();
  await withEnv({ PI_ASK_USER_STATE_DIR: stateDir, HERDR_WORKSPACE_ID: "w-m07" }, async () => {
    const api = newApi();
    defaultExport(api);
    const { result } = await invoke(api, validParams());
    const text = result.content[0].text;
    assert.ok(text.includes("Полный контекст вопроса без сокращения."));
    assert.ok(text.includes("Сохранить в состоянии задачи"));
    assert.ok(text.includes(result.structuredContent.question_file));
    assert.ok(commandLines(text).length >= 4);
  });
});
