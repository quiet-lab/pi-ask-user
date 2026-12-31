/**
 * Оснастка поведенческих тестов транспортной изоляции ввода: окружение
 * Herdr, двойники TUI/Extension API с общей шкалой событий и ожидание по
 * событиям (без глобальных таймеров и без фиксированных снов).
 *
 * Пакет загружается только через `loadBuiltExtension`; внутренние модули
 * `src/` не импортируются.
 */

import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import net from "node:net";
import { performance } from "node:perf_hooks";
import { join } from "node:path";
import { createExtensionApiDouble, createToolContextDouble } from "./extension-api.mjs";
import { shortMethod } from "./herdr-guard.mjs";
import { loadBuiltExtension } from "./loader.mjs";
import { ROOT } from "./paths.mjs";
import { createSessionDouble } from "./session.mjs";
import { createTuiDouble, createTuiUiDouble } from "./tui.mjs";

export const { module: guardModule, defaultExport } = await loadBuiltExtension(ROOT);
export const { computeGuardId, computeScopeKey } = guardModule;

/** Переменные окружения, которые тесты изолируют на время сценария. */
export const GUARD_ENV_KEYS = [
  "PI_ASK_USER_STATE_DIR",
  "PI_COORDINATOR_TASK_DIR",
  "PI_COORDINATOR_TASK",
  "HERDR_WORKSPACE_ID",
  "HERDR_TAB_ID",
  "HERDR_PANE_ID",
  "HERDR_ENV",
  "HERDR_SOCKET_PATH",
  "HOME",
];

/** Подменяет окружение маршрутизации/Herdr на время `fn`. */
export async function withEnv(overrides, fn) {
  const saved = {};
  for (const key of GUARD_ENV_KEYS) saved[key] = process.env[key];
  try {
    for (const key of GUARD_ENV_KEYS) {
      if (overrides[key] === undefined) delete process.env[key];
      else process.env[key] = overrides[key];
    }
    return await fn();
  } finally {
    for (const key of GUARD_ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
}

export function validParams(overrides = {}) {
  return {
    question_id: "q-guard",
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

/** События пакета, которые наблюдает шкала событий. */
export const OBSERVED_EVENTS = [
  "herdr:blocked",
  "herdr:ask_user_protection_ready",
  "ask_user:guard_release_stale",
  "ask_user:watcher_error",
  "ask_user:resolution_ignored",
];

/** Реальное ожидание без `setTimeout`: цикл `setImmediate` пропускает I/O. */
export async function until(predicate, label = "условие", limitMs = 5000) {
  const started = performance.now();
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (performance.now() - started > limitMs) {
      throw new Error(`превышено ожидание «${label}» (${Math.round(limitMs)} мс)`);
    }
    await new Promise((resolve) => setImmediate(resolve));
  }
}

/** Даёт I/O и фоновым RPC несколько итераций цикла событий. */
export async function settle(turns = 30) {
  for (let index = 0; index < turns; index += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

/** Читает JSON-файл или возвращает `null`. */
export function readJson(path) {
  return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : null;
}

/**
 * Ни один `release` не должен снимать сразу все вопросы панели: `question_id`
 * обязан быть конкретным идентификатором (ошибка пакета не должна проходить
 * зелёной).
 */
export function assertNoWideRelease(mock, label = "") {
  const wide = mock
    .received("pane.input_guard.release")
    .filter((request) => request.params.question_id === null || request.params.question_id === undefined);
  assert.equal(wide.length, 0, `${label}ни один release не содержит question_id: null`);
}

/**
 * Внешний процесс записывает durable resolution вопроса (без пакета).
 * Возвращает запись исхода.
 */
export function writeExternalResolution(stateDir, questionId, optionId = "task-state") {
  const question = readJson(join(stateDir, "questions", `${questionId}.json`));
  assert.ok(question, `вопрос ${questionId} сохранён`);
  const option = question.question.options.find((candidate) => candidate.id === optionId);
  assert.ok(option, `вариант ${optionId} существует`);
  const resolution = {
    schema: "ask_user/v1",
    type: "resolution",
    kind: "answer",
    question_id: question.question_id,
    workspace: question.workspace,
    task: question.task,
    idempotency_key: question.idempotency_key,
    resolution_id: `res-external-${questionId}-${Date.now()}`,
    answer: { kind: "option", option_id: option.id, label: option.label },
    source: "external",
    submitted_at: new Date().toISOString(),
  };
  mkdirSync(join(stateDir, "resolutions"), { recursive: true });
  writeFileSync(join(stateDir, "resolutions", `${questionId}.json`), JSON.stringify(resolution));
  return resolution;
}

/**
 * Собирает окружение сценария: двойник TUI, инструментированный `ctx.ui`
 * (порядок `custom`/`done`), двойник Extension API с подпиской на события
 * пакета и регистрацию расширения. Шкала `timeline` фиксирует порядок
 * RPC мока, вызовов `ctx.ui.custom`, `done()` и событий пакета.
 */
export function createGuardRig({ mock, stateDir, cwd, session, mode = "tui", width = 80, height = 40, ui: customUi }) {
  const timeline = [];
  const observed = [];
  let env = null;
  let ui = customUi ?? null;
  const customCalls = [];
  const resolutionPath = join(stateDir, "resolutions", "q-guard.json");

  if (!ui) {
    env = createTuiDouble({ width, height });
    ui = createTuiUiDouble(env);
    const originalCustom = ui.custom.bind(ui);
    ui.custom = (factory, options) => {
      const record = { done: [], at: Date.now() };
      customCalls.push(record);
      timeline.push({ kind: "custom", at: Date.now(), overlays: env.overlays.length });
      return originalCustom(
        (tui, theme, keybindings, done) =>
          factory(tui, theme, keybindings, (value) => {
            const entry = { value, resolutionExists: existsSync(resolutionPath), at: Date.now() };
            record.done.push(entry);
            timeline.push({
              kind: "done",
              outcome: value.kind,
              resolutionExists: entry.resolutionExists,
              overlaysBefore: env.overlays.length,
            });
            done(value);
          }),
        options,
      );
    };
  }

  const api = createExtensionApiDouble({ mode, cwd, ui, sessionManager: session ?? null });
  for (const name of OBSERVED_EVENTS) {
    api.events.on(name, (payload) => {
      observed.push({ name, payload, at: Date.now() });
      timeline.push({ kind: `event:${name}`, payload, overlays: env ? env.overlays.length : null });
    });
  }
  if (mock) {
    mock.events.on("applied", (request) => {
      timeline.push({
        kind: `rpc:${shortMethod(request.method)}`,
        method: request.method,
        params: request.params,
        overlays: env ? env.overlays.length : null,
        doneCalls: customCalls.reduce((sum, record) => sum + record.done.length, 0),
      });
    });
  }
  defaultExport(api);

  return {
    api,
    env,
    ui,
    customCalls,
    observed,
    timeline,
    /** Короткая шкала: имена в порядке наступления. */
    trace() {
      return timeline.map((entry) => entry.kind);
    },
    /** События пакета заданного имени. */
    eventsOf(name) {
      return observed.filter((entry) => entry.name === name).map((entry) => entry.payload);
    },
    /** Последний текст статуса ожидания (`защищено Herdr` / `без изоляции Herdr` / ...). */
    statusText() {
      const statuses = env ? ui.getStatuses?.().get("ask_user") : undefined;
      return statuses ?? "";
    },
    /** Текст отрисованного overlay (без markup темы), или `""` без overlay. */
    overlayText() {
      return env && env.overlays.length > 0 ? env.buffer().join("\n") : "";
    },
    assertNoOverlayErrors() {
      const errors = ui.calls.filter((call) => call.kind === "notify" && call.type === "error");
      assert.deepEqual(errors, [], "нет уведомлений об ошибке");
    },
  };
}

/** Выполняет команду `/ask-user ...` и возвращает её уведомления. */
export async function runCommand(api, args) {
  const command = api.commands.get("ask-user");
  assert.ok(command, "команда ask-user зарегистрирована");
  const notifications = [];
  const ui = api.ui;
  const original = ui.notify;
  ui.notify = (message, type) => {
    notifications.push({ message, type });
    original(message, type);
  };
  try {
    await command.handler(args, createToolContextDouble(api));
  } finally {
    ui.notify = original;
  }
  return notifications;
}

/** Сырой кадр на сокет мока (в обход клиента пакета); возвращает ответ. */
export function rawCall(socketPath, frame) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ path: socketPath });
    let buffer = "";
    socket.setTimeout(2000);
    socket.on("connect", () => socket.write(JSON.stringify(frame) + "\n"));
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      const newline = buffer.indexOf("\n");
      if (newline < 0) return;
      socket.destroy();
      resolve(JSON.parse(buffer.slice(0, newline)));
    });
    socket.on("timeout", () => {
      socket.destroy();
      reject(new Error("rawCall: таймаут"));
    });
    socket.on("error", reject);
  });
}

/** Создаёт двойник сессии с файлом сессии в `cwd`. */
export function createSession(cwd) {
  return createSessionDouble({ cwd, sessionFile: join(cwd, "session.jsonl") });
}
