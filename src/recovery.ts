import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { findQuestion, projectDecision } from "./accept.js";
import type { HerdrBlockedController } from "./herdr.js";
import type { InteractiveController } from "./interactive.js";
import {
  answerEntryData,
  deliverAnswerMessage,
  questionEntryData,
  withdrawnEntryData,
} from "./project.js";
import { computeRoute, type Route } from "./route.js";
import { readPending, readResolution, type QuestionRecord, type Resolution } from "./store.js";
import { watchResolutions, type ResolutionWatcher } from "./watcher.js";

/**
 * Восстановление ожидающего вопроса после restart и ветвления, доставка
 * внешнего ответа/отзыва без активного `execute()` и жизненный цикл одного
 * `fs.watch` на `resolutions/` (пакет RECOVERY).
 *
 * События Herdr и момент снятия `blocked` определяет слой HERDR-PKG: здесь
 * используется только его контроллер (`herdr.onQuestionResolved`), а правила
 * импорта/доставки не дублируются.
 */

interface PendingProjection {
  route: Route;
  question: QuestionRecord;
  resolution: Resolution;
}

export interface RecoveryController {
  /**
   * Начало интерактивного ожидания (tui/rpc): при необходимости импортирует
   * запись вопроса в текущую ветвь и открывает watcher.
   */
  onInteractiveQuestion(
    ctx: ExtensionContext,
    route: Route,
    record: QuestionRecord,
    options?: { importIfMissing?: boolean },
  ): void;
  /** Идемпотентно закрывает watcher на `session_shutdown`. */
  shutdown(): void;
}

function isQuestionEntry(entry: SessionEntry, questionId: string): boolean {
  if (entry.type !== "custom" || entry.customType !== "ask_user.question") return false;
  const data = entry.data as { question_id?: unknown } | undefined;
  return data?.question_id === questionId;
}

function isAnswerEntry(entry: SessionEntry, resolutionId: string): boolean {
  if (entry.type !== "custom" || entry.customType !== "ask_user.answer") return false;
  const data = entry.data as { resolution_id?: unknown } | undefined;
  return data?.resolution_id === resolutionId;
}

function isWithdrawnEntry(entry: SessionEntry, resolutionId: string): boolean {
  if (entry.type !== "custom" || entry.customType !== "ask_user.withdrawn") return false;
  const data = entry.data as { resolution_id?: unknown } | undefined;
  return data?.resolution_id === resolutionId;
}

function isDeliveryMarker(entry: SessionEntry, resolutionId: string): boolean {
  if (entry.type !== "custom_message" || entry.customType !== "ask_user.answer") return false;
  const details = entry.details as { resolution_id?: unknown } | undefined;
  return details?.resolution_id === resolutionId;
}

/** Ищет в ветви вызов `ask_user` с заданным `question_id` (для S-04). */
function hasAskUserCall(entries: SessionEntry[], questionId: string): boolean {
  for (const entry of entries) {
    if (entry.type !== "message") continue;
    const message = entry.message as { content?: unknown } | undefined;
    const content = message?.content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (block === null || typeof block !== "object") continue;
      const call = block as { type?: unknown; name?: unknown; arguments?: unknown };
      if (call.type !== "toolCall" || call.name !== "ask_user") continue;
      const args = call.arguments as { question_id?: unknown } | undefined;
      if (args?.question_id === questionId) return true;
    }
  }
  return false;
}

export function createRecoveryController(
  pi: ExtensionAPI,
  herdr: HerdrBlockedController,
  interactive: InteractiveController,
): RecoveryController {
  let watcher: ResolutionWatcher | null = null;
  let watchingQuestionId: string | null = null;
  let watchingStateDir: string | null = null;
  let sessionManager: ExtensionContext["sessionManager"] | null = null;
  const pendingProjections = new Map<string, PendingProjection>();

  function routeFromContext(ctx: ExtensionContext): Route {
    return computeRoute(process.env as Record<string, string | undefined>, {
      cwd: ctx.cwd,
      mode: ctx.mode,
      sessionId: ctx.sessionManager?.getSessionId?.(),
      sessionFile: ctx.sessionManager?.getSessionFile?.(),
    });
  }

  function getBranch(): SessionEntry[] {
    return sessionManager?.getBranch?.() ?? [];
  }

  function closeWatcher(): void {
    watcher?.close();
    watcher = null;
    watchingQuestionId = null;
    watchingStateDir = null;
  }

  function appendQuestionEntry(route: Route, record: QuestionRecord): void {
    try {
      pi.appendEntry("ask_user.question", questionEntryData(route, record));
    } catch {
      // Вопрос уже сохранён в outbox; сбой записи сессии не роняет восстановление.
    }
  }

  function hasQuestionEntry(questionId: string): boolean {
    return getBranch().some((entry) => isQuestionEntry(entry, questionId));
  }

  function completeProjection(
    branch: SessionEntry[],
    route: Route,
    question: QuestionRecord,
    resolution: Resolution,
  ): void {
    interactive.setWaitingVisible(false);
    if (resolution.kind === "answer") {
      if (!branch.some((entry) => isAnswerEntry(entry, resolution.resolution_id))) {
        try {
          pi.appendEntry("ask_user.answer", answerEntryData(route, question, resolution));
        } catch {
          // Запись ответа повторится при следующем восстановлении.
        }
      }
      projectDecision(route.taskDir, resolution);

      if (!branch.some((entry) => isDeliveryMarker(entry, resolution.resolution_id))) {
        // В tui доставка и снятие blocked идут через слой HERDR-PKG; в rpc
        // blocked нет, поэтому ответ доставляется напрямую одним sendMessage.
        if (route.mode === "tui") {
          herdr.onQuestionResolved(question.question_id, route.mode, false, () =>
            deliverAnswerMessage(pi, question, resolution),
          );
        } else {
          deliverAnswerMessage(pi, question, resolution);
        }
      } else {
        // Ответ уже доставлен в прежнем процессе: повторная отправка не нужна,
        // а blocked снимается немедленно (продолжения нет).
        herdr.onQuestionResolved(question.question_id, route.mode, true, () => {});
      }
    } else {
      if (!branch.some((entry) => isWithdrawnEntry(entry, resolution.resolution_id))) {
        try {
          pi.appendEntry("ask_user.withdrawn", withdrawnEntryData(route, question, resolution));
        } catch {
          // Запись отзыва повторится при следующем восстановлении.
        }
      }
      herdr.onQuestionResolved(question.question_id, route.mode, false, () => {});
    }

    interactive.closeCurrentQuestion();
    pendingProjections.delete(question.question_id);
  }

  function processResolution(route: Route, questionId: string, resolution: Resolution): void {
    const question = findQuestion(route.stateDir, questionId);
    if (!question) return;
    // Активный `execute()` получит исход сам: проекцию и снятие blocked выполняет
    // его продолжение, а восстановление не дублирует запись и доставку (M-03, H-04).
    if (interactive.tryResolveExternal(questionId, route.stateDir, resolution)) {
      return;
    }
    const branch = getBranch();
    if (!branch.some((entry) => isQuestionEntry(entry, questionId))) {
      // Активная ветвь без вопроса: запись и продолжение откладываются (A-02).
      pendingProjections.set(questionId, { route, question, resolution });
      return;
    }
    completeProjection(branch, route, question, resolution);
  }

  function checkResolution(route: Route, questionId: string): void {
    const resolution = readResolution(route.stateDir, questionId);
    if (!resolution) return;
    if (watchingQuestionId === questionId && watchingStateDir === route.stateDir) {
      closeWatcher();
    }
    processResolution(route, questionId, resolution);
  }

  function ensureWatcher(route: Route, questionId: string): void {
    if (watcher && watchingQuestionId === questionId && watchingStateDir === route.stateDir) {
      return;
    }
    closeWatcher();
    watchingQuestionId = questionId;
    watchingStateDir = route.stateDir;
    // Сначала подписка, затем разовое чтение существующего исхода (решение 25).
    watcher = watchResolutions(route.stateDir, questionId, () => checkResolution(route, questionId));
    checkResolution(route, questionId);
  }

  function maybeImportQuestion(route: Route, record: QuestionRecord): void {
    const branch = getBranch();
    if (branch.some((entry) => isQuestionEntry(entry, record.question_id))) return;

    // S-04: недостающая запись вопроса восстанавливается при вызове ask_user
    // с этим question_id в ветви, даже при совпадающем session_file.
    if (hasAskUserCall(branch, record.question_id)) {
      appendQuestionEntry(route, record);
      return;
    }

    const questionSessionFile = record.session_file;
    const currentSessionFile = sessionManager?.getSessionFile?.();
    const sameSessionFile =
      questionSessionFile !== undefined &&
      currentSessionFile !== undefined &&
      questionSessionFile === currentSessionFile;
    // S-03: импорт только в новую сессию (session_file отличается или его нет).
    if (!sameSessionFile) {
      appendQuestionEntry(route, record);
    }
  }

  function restoreOnSessionStart(ctx: ExtensionContext, route: Route): void {
    const pending = readPending(route.stateDir);
    if (pending.kind === "present") {
      const record = pending.record;
      const resolution = readResolution(route.stateDir, record.question_id);
      if (resolution) {
        processResolution(route, record.question_id, resolution);
      } else {
        maybeImportQuestion(route, record);
        if (route.mode === "tui" || route.mode === "rpc") {
          ensureWatcher(route, record.question_id);
        }
        if (route.mode === "tui") {
          // Повторно показать вопрос после restart без активного execute() (S-02-1).
          interactive.restoreQuestion(ctx, route, record);
        }
      }
    }
    flushPendingProjections();
  }

  function checkLifecycleResolution(route: Route): void {
    const pending = readPending(route.stateDir);
    if (pending.kind === "present") {
      const resolution = readResolution(route.stateDir, pending.record.question_id);
      if (resolution) {
        processResolution(route, pending.record.question_id, resolution);
      }
    }
    flushPendingProjections();
  }

  function flushPendingProjections(): void {
    const branch = getBranch();
    for (const [questionId, projection] of [...pendingProjections]) {
      if (branch.some((entry) => isQuestionEntry(entry, questionId))) {
        completeProjection(branch, projection.route, projection.question, projection.resolution);
      }
    }
  }

  pi.on("session_start", (_event, ctx) => {
    sessionManager = ctx.sessionManager ?? null;
    restoreOnSessionStart(ctx, routeFromContext(ctx));
  });

  pi.on("session_tree", (_event, ctx) => {
    sessionManager = ctx.sessionManager ?? null;
    checkLifecycleResolution(routeFromContext(ctx));
  });

  pi.on("before_agent_start", (_event, ctx) => {
    sessionManager = ctx.sessionManager ?? null;
    checkLifecycleResolution(routeFromContext(ctx));
  });

  pi.on("agent_settled", (_event, ctx) => {
    sessionManager = ctx.sessionManager ?? null;
    checkLifecycleResolution(routeFromContext(ctx));
  });

  pi.on("session_shutdown", () => {
    closeWatcher();
  });

  return {
    onInteractiveQuestion(ctx, route, record, options) {
      sessionManager = ctx.sessionManager ?? null;
      if (options?.importIfMissing !== false && !hasQuestionEntry(record.question_id)) {
        appendQuestionEntry(route, record);
      }
      ensureWatcher(route, record.question_id);
    },
    shutdown() {
      closeWatcher();
    },
  };
}
