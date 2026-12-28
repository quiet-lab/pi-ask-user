import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { buildFullNotificationText, buildRespondCommandLines } from "./format.js";
import { computeRoute, type Route } from "./route.js";
import { readPending, readResolution } from "./store.js";

/**
 * События Herdr со стороны пакета (HERDR-PKG-1).
 *
 * Пакет публикует только `pi.events` и не ведёт собственный отправитель
 * состояния панели: `pane.report_agent`, свой seq/session ref и копия
 * integration Herdr запрещены (H-09-3). События испускаются только в режиме
 * `tui`; в `rpc`, `print` и `json` панель Herdr не блокируется (H-01-5).
 *
 * Контроллер держит сбалансированный цикл `active:true`/`active:false`:
 * `active:true` — при создании и восстановлении ожидающего вопроса,
 * `active:false` — только после разрешения этого вопроса (H-01). Смена
 * активного вопроса внутри пакета не выполняется.
 */

export interface HerdrBlockedController {
  /** Зафиксировать создание ожидающего вопроса в режиме `tui`. */
  onQuestionCreated(route: Route, questionId: string, fullText: string): void;
  /** Зафиксировать разрешение вопроса (ответ или отзыв) в режиме `tui`. */
  onQuestionResolved(
    questionId: string,
    mode: Route["mode"],
    hasActiveExecute: boolean,
    sendContinuation: () => void,
  ): void;
}

export function createHerdrBlockedController(pi: ExtensionAPI, packageDir: string): HerdrBlockedController {
  /** Вопрос, для которого уже испущен `active:true` и ещё не испущен `active:false`. */
  let blockedQuestionId: string | null = null;
  /** Разрешённый вопрос, снятие blocked которого отложено до `turn_start`/`agent_settled`. */
  let deferredLift: string | null = null;

  function emitActiveTrue(questionId: string, fullText: string): void {
    // Смена активного вопроса внутри пакета не выполняется: если панель уже
    // заблокирована, повторное открытие и новый вопрос не публикуют active:true.
    if (blockedQuestionId !== null) return;
    pi.events.emit("herdr:blocked", { active: true, label: fullText });
    blockedQuestionId = questionId;
  }

  function emitActiveFalse(questionId: string): void {
    if (blockedQuestionId !== questionId) return;
    pi.events.emit("herdr:blocked", { active: false });
    blockedQuestionId = null;
    deferredLift = null;
  }

  /**
   * Восстановление blocked по запросу официальной integration.
   *
   * Обработчик синхронный и не зависит от порядка обработчиков `session_start`:
   * он читает `pending.json` из каталога, вычисленного из `workspace` и
   * канонического `cwd` нагрузки (не из `process.cwd()`), а task-owned каталог
   * определяет по `PI_COORDINATOR_TASK_DIR` тем же алгоритмом, что при создании.
   */
  pi.events.on("herdr:blocked:restore", (data: unknown) => {
    const payload = data as { workspace?: unknown; cwd?: unknown } | null | undefined;
    if (payload === null || typeof payload !== "object") return;
    if (typeof payload.workspace !== "string" || typeof payload.cwd !== "string") return;

    const route = computeRoute(process.env as Record<string, string | undefined>, {
      cwd: payload.cwd,
      workspace: payload.workspace,
      mode: "tui",
    });

    const pending = readPending(route.stateDir);
    if (pending.kind !== "present") return;

    const record = pending.record;
    // Существующий исход означает разрешённый вопрос: active:true не публикуется
    // (S-03-3, R-06-2).
    if (readResolution(route.stateDir, record.question_id) !== null) return;

    const fullText =
      record.full_notification_text ||
      buildFullNotificationText(
        route,
        record.question,
        record.question_id,
        buildRespondCommandLines(route, record.question, record.question_id, packageDir),
      );
    emitActiveTrue(record.question_id, fullText);
  });

  // Снятие blocked после разрешения без активного execute() отложено до
  // `turn_start` продолжения либо `agent_settled` (H-04).
  pi.on("turn_start", () => {
    if (deferredLift !== null) {
      emitActiveFalse(deferredLift);
    }
  });

  pi.on("agent_settled", () => {
    if (deferredLift !== null) {
      emitActiveFalse(deferredLift);
    }
  });

  return {
    onQuestionCreated(route, questionId, fullText) {
      if (route.mode !== "tui") return;
      emitActiveTrue(questionId, fullText);
    },
    onQuestionResolved(questionId, mode, hasActiveExecute, sendContinuation) {
      // Доставка ответа модели работает в `tui` и `rpc` (S-05-1); ограничение
      // режимом `tui` относится только к событиям herdr:blocked (H-01-5).
      // В `print`/`json` ответ доставляется результатом повторного вызова.
      if (mode === "rpc") {
        if (!hasActiveExecute) {
          try {
            sendContinuation();
          } catch {
            // Ошибка доставки в режиме без панели Herdr не поднимается выше.
          }
        }
        return;
      }
      if (mode !== "tui") return;
      const isBlocked = blockedQuestionId === questionId;

      if (hasActiveExecute) {
        if (isBlocked) emitActiveFalse(questionId);
        return;
      }

      // Без активного execute() продолжение доставляется всегда, даже если
      // blocked в этом процессе ещё не публиковался (восстановление исхода).
      try {
        sendContinuation();
      } catch {
        // Ошибка отправки продолжения снимает blocked немедленно (H-04).
        if (isBlocked) emitActiveFalse(questionId);
        return;
      }
      if (isBlocked) deferredLift = questionId;
    },
  };
}
