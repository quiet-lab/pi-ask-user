/**
 * Mock-сервер Herdr `pane.input_guard.*` на настоящем Unix-сокете.
 *
 * Настоящий `net.createServer` на временном сокете в `tmpdir()`, протокол —
 * строки JSON по `\n`, ответ `{id, result}` / `{id, error: {code, message}}`.
 * Сервер записывает **все** входящие сообщения и реализует серверную модель
 * guard (`active_questions`, `closed`, `epoch`/`write_epoch`, общий `guard_id`,
 * per-attempt `question_tokens`, tombstones, fencing устаревшего `release`,
 * `already_released`, liveness владельца).
 *
 * Двойник не содержит продуктовой логики `ask_user`: тест управляет им только
 * через публичные ручки (`hold`, `releaseHeld`, `silent`, `override`, `seed`).
 *
 * Сервер всегда использует настоящие таймеры, захваченные при загрузке модуля:
 * тесты подменяют глобальные `setTimeout`/`setInterval` двойниками (`[X-04]`),
 * а управляемые задержки ответов мока должны выдерживаться по реальному времени.
 */

import { EventEmitter, once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

const realSetTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;

/** Настоящий сон мока (не зависит от подмены глобальных таймеров тестом). */
export function realSleep(ms) {
  return new Promise((resolve) => realSetTimeout(resolve, ms));
}

export const GUARD_METHODS = Object.freeze([
  "pane.input_guard.acquire",
  "pane.input_guard.adopt",
  "pane.input_guard.release",
  "pane.input_guard.detach",
  "pane.input_guard.status",
]);

const METHOD_SHORT = {
  "pane.input_guard.acquire": "acquire",
  "pane.input_guard.adopt": "adopt",
  "pane.input_guard.release": "release",
  "pane.input_guard.detach": "detach",
  "pane.input_guard.status": "status",
};

/** Короткое имя метода для удобства ассертов (`acquire`/`release`/...). */
export function shortMethod(method) {
  return METHOD_SHORT[method] ?? method;
}

function errorFrame(id, code, message) {
  return { id, error: { code, message } };
}

/**
 * Запускает mock-сервер.
 *
 * @param {object} [options]
 * @param {boolean} [options.barrierConfirmed=true] Ответ `barrier_confirmed` acquire/adopt.
 * @param {string} [options.paneId="%1"] Панель, для которой ведётся запись guard.
 * @returns {Promise<object>} Объект мока с состоянием, журналом и ручками управления.
 */
export async function startGuardMock(options = {}) {
  const dir = mkdtempSync(join(tmpdir(), "pi-ask-user-herdr-"));
  const socketPath = join(dir, "herdr.sock");
  const events = new EventEmitter();
  const paneId = options.paneId ?? "%1";

  /** Состояние сервера (полностью открыто тестам для сидинга и ассертов). */
  const state = {
    /** Запись guard панели или `null`. */
    guard: null,
    /** Tombstones: `question_id → { question_token, guard_id, at }`. */
    tombstones: new Map(),
    /** Владельцы, которых сервер считает мёртвыми. */
    deadOwners: new Set(),
    /** Очередь outbox для `promptNext()`. */
    outbox: [],
    stateVersion: 0,
  };

  /** Все входящие сообщения в порядке получения. */
  const requests = [];
  /** Применённые запросы в порядке применения сервером. */
  const applied = [];
  /** Отправленные ответы в порядке отправки. */
  const replies = [];
  /** Принятые и удержанные запросы (до `releaseHeld()`). */
  const held = [];
  let connections = 0;
  const sockets = new Set();

  // Ручки управления.
  const controls = {
    /** Старый Herdr 0.9.5: любой метод → `invalid_request`. */
    legacy: false,
    /** Принимать соединения и никогда не отвечать. */
    silent: false,
    /** Значение `barrier_confirmed` в ответе acquire/adopt. */
    barrierConfirmed: options.barrierConfirmed ?? true,
    /** Методы, ответы которых задерживаются на N мс (запрос применяется сразу). */
    replyDelay: {},
    /** Методы, которые сервер удерживает до явного `releaseHeld()`. */
    hold: new Set(),
    /** Методы, соединение на которых обрывается без ответа (`drop`). */
    drop: new Set(),
    /** Кадры-помехи, отправляемые перед каждым ответом. */
    noise: [],
    /** Пользовательские обработчики: `fn(params, ctx) → true`, если ответ дан. */
    overrides: [],
  };

  function mutate() {
    state.stateVersion += 1;
  }

  function alive(pid) {
    return !state.deadOwners.has(pid);
  }

  function guardState() {
    if (!state.guard) return null;
    return alive(state.guard.owner_pid) ? "active" : "suspended_dead_owner";
  }

  function summary() {
    const guard = state.guard;
    if (!guard) return null;
    return {
      active_questions: [...guard.active_questions],
      scope_key: guard.scope_key,
      guard_id: guard.guard_id,
      epoch: guard.epoch,
      state: guardState(),
      owner_pid: guard.owner_pid,
      owner_start_time: guard.owner_start_time,
    };
  }

  function send(socket, frame) {
    if (socket.destroyed) return;
    for (const noise of controls.noise) socket.write(JSON.stringify(noise) + "\n");
    socket.write(JSON.stringify(frame) + "\n");
    replies.push(frame);
  }

  const replyResult = (socket, request, result) => send(socket, { id: request.id, result });
  const replyError = (socket, request, code, message) =>
    send(socket, errorFrame(request.id, code, message));

  function openGateIfEmpty() {
    const guard = state.guard;
    if (guard.active_questions.length > 0) return false;
    guard.closed = false;
    guard.write_epoch += 1;
    mutate();
    state.guard = null;
    return true;
  }

  function writeTombstone(questionId, token) {
    state.tombstones.set(questionId, {
      question_token: token ?? null,
      guard_id: state.guard?.guard_id ?? null,
      at: Date.now(),
    });
  }

  function removeQuestion(questionId) {
    const guard = state.guard;
    guard.active_questions = guard.active_questions.filter((qid) => qid !== questionId);
    delete guard.question_tokens[questionId];
    writeTombstone(questionId, null);
    mutate();
  }

  // --- серверные правила ---------------------------------------------------

  function handleAcquire(request, params, adopted) {
    const questionId = params.question_id;
    if (state.tombstones.has(questionId)) {
      return {
        guard_id: state.guard?.guard_id ?? params.guard_id,
        epoch: state.guard?.epoch ?? 0,
        state: "released",
        already_released: true,
        barrier_confirmed: false,
      };
    }
    const guard = state.guard;
    if (guard && guard.scope_key !== params.scope_key) {
      return { error: ["input_guard_conflict", "панель занята другой областью"] };
    }
    let didAdopt = false;
    if (guard) {
      if (guard.owner_pid !== params.owner_pid) {
        if (alive(guard.owner_pid)) {
          return { error: ["input_guard_owner_alive", "владелец guard жив"] };
        }
        // implicit-adopt мёртвого владельца: существующие вопросы сохраняются.
        guard.owner_pid = params.owner_pid;
        guard.owner_start_time = 1;
        didAdopt = true;
      }
      // Ветка (d): тот же живой владелец — токен перезаписывается одним
      // коммитом, `epoch`/`write_epoch`/`closed` не меняются.
      const known = guard.active_questions.includes(questionId);
      if (!known) guard.active_questions.push(questionId);
      if (params.question_token !== undefined) guard.question_tokens[questionId] = params.question_token;
      if (didAdopt || !known) mutate();
    } else {
      state.guard = {
        pane_id: params.pane_id,
        scope_key: params.scope_key,
        guard_id: params.guard_id,
        owner_pid: params.owner_pid,
        owner_start_time: 1,
        epoch: 1,
        write_epoch: 1,
        closed: true,
        active_questions: [questionId],
        question_tokens: params.question_token !== undefined ? { [questionId]: params.question_token } : {},
      };
      mutate();
    }
    state.guard.closed = true;
    return {
      result: {
        guard_id: state.guard.guard_id,
        epoch: state.guard.epoch,
        state: "active",
        already_released: false,
        ...(adopted ? { adopted: didAdopt } : {}),
        barrier_confirmed: controls.barrierConfirmed,
        ...(params.question_token !== undefined ? { question_token: params.question_token } : {}),
      },
    };
  }

  function handleRelease(request, params) {
    if (Object.hasOwn(params, "force")) {
      return { error: ["invalid_request", "unknown field `force`"] };
    }
    const questionId = params.question_id ?? null;
    if (questionId === null && params.reconcile_stale !== true) {
      return { error: ["invalid_request", "question_id: null допустим только с reconcile_stale"] };
    }
    const guard = state.guard;
    if (!guard || params.guard_id !== guard.guard_id) {
      return { error: ["input_guard_stale", "guard_id не совпадает с записью"] };
    }
    if (params.pane_id !== guard.pane_id) {
      return { error: ["input_guard_owner_not_pane_process", "вызывающий не принадлежит панели"] };
    }
    const ownerDead = !alive(guard.owner_pid);
    const active = questionId === null ? [] : guard.active_questions.includes(questionId) ? [questionId] : [];

    if (params.reconcile_stale === true) {
      if (!ownerDead && params.owner_pid !== guard.owner_pid) {
        return { error: ["input_guard_owner_alive", "записанный владелец жив"] };
      }
      if (questionId !== null && active.length === 0) {
        // release-intent tombstone по уже снятому вопросу.
        writeTombstone(questionId, params.question_token ?? null);
        return {
          released: true,
          already_released: true,
          state: guardState() ?? "released",
          guard_id: guard.guard_id,
          guard_still_active: guard.active_questions.length > 0,
        };
      }
      for (const qid of questionId === null ? [...guard.active_questions] : active) removeQuestion(qid);
      const opened = openGateIfEmpty();
      return {
        released: true,
        state: opened ? "released" : guardState(),
        guard_id: guard.guard_id,
        guard_still_active: !opened,
      };
    }

    // Обычный release.
    if (active.length === 0) {
      if (!ownerDead && guard.active_questions.length > 0 && params.owner_pid !== guard.owner_pid) {
        return { error: ["input_guard_owner_alive", "владелец guard жив"] };
      }
      writeTombstone(questionId, params.question_token ?? null);
      mutate();
      return {
        released: true,
        already_released: true,
        state: guardState() ?? "released",
        guard_id: guard.guard_id,
        guard_still_active: guard.active_questions.length > 0,
      };
    }
    if (params.owner_pid !== guard.owner_pid) {
      return {
        error: [
          ownerDead ? "input_guard_stale" : "input_guard_owner_alive",
          ownerDead ? "записанный владелец мёртв: нужен reconcile_stale" : "release от чужого владельца",
        ],
      };
    }
    if (params.question_token !== undefined && guard.question_tokens[questionId] !== params.question_token) {
      // Fencing: устаревший токен попытки ничего не меняет.
      return { error: ["input_guard_stale", "устаревший question_token"] };
    }
    const guardId = guard.guard_id;
    removeQuestion(questionId);
    const opened = openGateIfEmpty();
    return {
      released: true,
      state: opened ? "released" : guardState(),
      guard_id: guardId,
      guard_still_active: !opened,
    };
  }

  function handleStatus(request) {
    return {
      result: {
        supported: true,
        state_version: state.stateVersion,
        guard: summary(),
        outbox_queued_count: state.outbox.length,
        structured_consumer: true,
      },
    };
  }

  /** Применяет запрос к состоянию и возвращает `{result}` или `{error: [code, message]}`. */
  function applyRules(request) {
    if (!GUARD_METHODS.includes(request.method)) {
      return { error: ["invalid_request", `unknown method ${request.method}`] };
    }
    const params = request.params ?? {};
    // Серверное правило [AIG-4]: поле `force` отсутствует в схеме всех методов
    // input guard и отклоняется `invalid_request`.
    if (Object.hasOwn(params, "force")) {
      return { error: ["invalid_request", "unknown field `force`"] };
    }
    switch (request.method) {
      case "pane.input_guard.acquire":
        return handleAcquire(request, params, false);
      case "pane.input_guard.adopt":
        return handleAcquire(request, params, true);
      case "pane.input_guard.release":
        return handleRelease(request, params);
      case "pane.input_guard.status":
        return handleStatus(request);
      case "pane.input_guard.detach":
        return {
          result: {
            state: guardState() ?? "released",
            closed_gate: state.guard?.closed ?? false,
          },
        };
      default:
        return { error: ["invalid_request", `unknown method ${request.method}`] };
    }
  }

  function respond(socket, request, outcome) {
    if (socket.destroyed) return;
    if (outcome.error) replyError(socket, request, outcome.error[0], outcome.error[1]);
    else replyResult(socket, request, outcome.result);
  }

  /** Применяет запрос: override → legacy → правила сервера; отвечает с задержкой. */
  async function processRequest(socket, request) {
    applied.push(request);
    const ctx = {
      state,
      reply: (result) => replyResult(socket, request, result),
      replyError: (code, message) => replyError(socket, request, code, message),
      raw: { request, socket },
    };
    for (const override of controls.overrides) {
      if (await override(request.params ?? {}, { ...ctx, method: request.method, request })) {
        events.emit("applied", request);
        return;
      }
    }
    let outcome;
    if (controls.legacy) outcome = { error: ["invalid_request", "unknown method"] };
    else outcome = applyRules(request);
    if (!outcome.error && !Object.hasOwn(outcome, "result")) outcome = { result: outcome };
    events.emit("applied", request);
    if (controls.silent) return;
    const delay = controls.replyDelay[request.method] ?? 0;
    if (delay > 0) await realSleep(delay);
    respond(socket, request, outcome);
  }

  function onLine(socket, line, conn) {
    let request;
    try {
      request = JSON.parse(line);
    } catch {
      requests.push({ conn, raw: line, malformed: true });
      send(socket, errorFrame(null, "invalid_request", "Некорректный JSON"));
      return;
    }
    const entry = { conn, index: requests.length, at: Date.now(), ...request };
    entry.params = request.params ?? {};
    requests.push(entry);
    events.emit("request", entry);
    if (controls.drop.has(request.method)) {
      socket.destroy();
      return;
    }
    if (controls.hold.has(request.method)) {
      held.push({ socket, request: entry });
      return;
    }
    void processRequest(socket, entry);
  }

  const server = net.createServer((socket) => {
    connections += 1;
    const conn = connections;
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.setNoDelay(true);
    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      let newline = buffer.indexOf("\n");
      while (newline >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (line.trim() !== "") onLine(socket, line, conn);
        newline = buffer.indexOf("\n");
      }
    });
    socket.on("error", () => {});
  });
  server.listen(socketPath);
  await once(server, "listening");

  const mock = {
    socketPath,
    paneId,
    state,
    events,
    requests,
    applied,
    replies,
    held,
    controls,
    barrierConfirmed: controls.barrierConfirmed,
    /** Закрывает сервер и удаляет временный каталог. */
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(() => resolve()));
      rmSync(dir, { recursive: true, force: true });
    },
    /** Число открытых соединений. */
    get connections() {
      return connections;
    },
    /** Применённые запросы указанного метода. */
    of(method) {
      return applied.filter((request) => request.method === method);
    },
    /** Полученные (включая удержанные) запросы указанного метода. */
    received(method) {
      return requests.filter((request) => request.method === method);
    },
    count(method) {
      return mock.received(method).length;
    },
    /** Короткие имена всех полученных методов в порядке получения. */
    methods() {
      return requests.map((request) => shortMethod(request.method));
    },
    /** Подписка на применение запроса; возвращает Promise (с защитой от зависания). */
    whenApplied(method, predicate = () => true, limitMs = 5000) {
      const found = applied.find((request) => request.method === method && predicate(request.params));
      if (found) return Promise.resolve(found);
      return new Promise((resolve, reject) => {
        const timer = realSetTimeout(() => {
          events.off("applied", listener);
          reject(new Error(`превышено ожидание применения ${method} (${limitMs} мс)`));
        }, limitMs);
        const listener = (request) => {
          if (request.method !== method || !predicate(request.params)) return;
          events.off("applied", listener);
          realClearTimeout(timer);
          resolve(request);
        };
        events.on("applied", listener);
      });
    },
    /** Очищает журнал запросов/ответов (состояние guard сохраняется). */
    reset() {
      requests.length = 0;
      applied.length = 0;
      replies.length = 0;
      held.length = 0;
    },
    /** Применяет удержанные запросы в порядке получения (или только подходящие). */
    releaseHeld(predicate = () => true) {
      const pending = held.splice(0);
      for (const entry of pending) {
        if (predicate(entry.request)) void processRequest(entry.socket, entry.request);
        else held.push(entry);
      }
    },
    /** Сидинг записи guard (например, мёртвый владелец 100). */
    seed({ owner_pid: ownerPid, scope_key: scopeKey, guard_id: guardId, active_questions: questions, question_tokens: tokens = {} }) {
      state.guard = {
        pane_id: paneId,
        scope_key: scopeKey,
        guard_id: guardId,
        owner_pid: ownerPid,
        owner_start_time: 1,
        epoch: 7,
        write_epoch: 3,
        closed: true,
        active_questions: [...questions],
        question_tokens: { ...tokens },
      };
      mutate();
    },
    killOwner(pid) {
      state.deadOwners.add(pid);
    },
    /** Устанавливает override для метода; `fn` возвращает `true`, если ответила. */
    override(method, fn) {
      const wrapped = (params, ctx) => (ctx.method === method ? fn(params, ctx) : false);
      controls.overrides.push(wrapped);
      return () => {
        controls.overrides = controls.overrides.filter((candidate) => candidate !== wrapped);
      };
    },
    /** Имитирует `prompt_next` Herdr: гейт закрыт → `input_guard_active`. */
    promptNext() {
      if (state.guard?.closed) return { ok: false, code: "input_guard_active" };
      const entry = state.outbox.shift();
      return { ok: true, delivered: entry ?? null };
    },
    /** Снимок guard для ассертов. */
    guard() {
      return state.guard ? { ...state.guard, active_questions: [...state.guard.active_questions], question_tokens: { ...state.guard.question_tokens } } : null;
    },
    /** Tombstones как обычный объект. */
    tombstones() {
      return Object.fromEntries(state.tombstones);
    },
  };
  return mock;
}
