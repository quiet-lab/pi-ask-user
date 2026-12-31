import type {
  AgentToolResult,
  ExtensionAPI,
  ExtensionContext,
  ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";
import {
  acceptAnswer,
  projectDecision,
  type AcceptPayload,
} from "./accept.js";
import { buildToolResult, type ResultStatus } from "./format.js";
import type { GuardSessionController, ProtectionMode } from "./guard-session.js";
import type { HerdrBlockedController } from "./herdr.js";
import { computeGuardId, computeScopeKey } from "./input-guard.js";
import { answerEntryData, deliverAnswerMessage, withdrawnEntryData } from "./project.js";
import type { Route } from "./route.js";
import type { QuestionRecord, Resolution } from "./store.js";
import { readResolution } from "./store.js";
import { checkRpcOptionStringsUnique, runRpcQuestion } from "./ui-rpc.js";
import { openTuiQuestion, type TuiOutcome, type TuiSession } from "./ui-tui.js";

/**
 * Активное интерактивное ожидание `execute()` (пакет MODES): TUI-overlay либо
 * штатные RPC-диалоги, обработка `AbortSignal`, внешнего исхода от watcher и
 * снятие Herdr blocked с корректным `hasActiveExecute` (H-04).
 */

export type WaitOutcome =
  | { kind: "answer"; payload: AcceptPayload }
  | { kind: "resolution"; resolution: Resolution }
  | { kind: "aborted" }
  | { kind: "error"; message: string };

interface ActiveWaiter {
  questionId: string;
  stateDir: string;
  promise: Promise<WaitOutcome>;
  resolve: (outcome: WaitOutcome) => void;
}

export interface InteractiveController {
  /** Общий жизненный цикл guard текущего экземпляра расширения. */
  readonly guardSession: GuardSessionController;
  /** Начать ожидание активного `execute()` для вопроса. */
  beginWait(questionId: string, stateDir: string): ActiveWaiter;
  /** Завершить активное ожидание (в конце `execute()`). */
  endWait(questionId: string, stateDir: string): void;
  /** Есть ли активное ожидание для вопроса. */
  hasActiveWait(questionId: string, stateDir: string): boolean;
  /** Разрешить активное ожидание внешним исходом. */
  tryResolveExternal(questionId: string, stateDir: string, resolution: Resolution): boolean;
  /** Ошибка watcher/фона: завершить активное ожидание `error` без ответа. */
  failActiveWait(questionId: string, stateDir: string, message: string): void;
  /** Повторно открыть TUI-вопрос после restart (без активного `execute()`). */
  restoreQuestion(ctx: ExtensionContext, route: Route, question: QuestionRecord): void;
  /** Открыть текущий скрытый вопрос (`/ask-user open`, shortcut), tui или rpc. */
  openCurrentQuestion(ctx: ExtensionContext): void | Promise<void>;
  /** Закрыть вопрос, если он является текущим. */
  closeQuestion(questionId: string): void;
  /** Зарегистрировать TUI-сессию активного `execute()` для повторного открытия. */
  setCurrentTui(session: TuiSession | null): void;
  /** Запомнить текущий UI для статуса/виджета. */
  rememberUi(ui: ExtensionContext["ui"]): void;
  /** Запомнить текущий вопрос для повторного открытия (tui и rpc). */
  rememberQuestion(route: Route, question: QuestionRecord): void;
  /** Идентификатор текущего запомненного вопроса (если есть). */
  getCurrentQuestionId(): string | null;
  /** Показать/скрыть overlay текущего вопроса по активной ветви. */
  setCurrentQuestionVisible(visible: boolean): void;
  /** Отметить проекцию исхода, чтобы не дублировать custom entry/решение. */
  markProjected(resolution: Resolution): boolean;
  /**
   * Статус/виджет ожидания. Режим защиты вычисляется из актуального состояния
   * guard-сессии; `questionId` нужен там, где вопрос ещё не запомнен как
   * текущий (ветвь без записи вопроса, S-03-2).
   */
  setWaitingVisible(visible: boolean, questionId?: string | null): void;
}

function waiterKey(questionId: string, stateDir: string): string {
  return `${stateDir}\u0000${questionId}`;
}

function applyWaiting(ui: ExtensionContext["ui"], visible: boolean, protection?: ProtectionMode): void {
  if (visible) {
    const protectionText =
      protection === "protected"
        ? "защищено Herdr"
        : protection === "unconfirmed"
          ? "изоляция не подтверждена"
          : protection === "unprotected"
            ? "без изоляции Herdr"
            : null;
    ui.setStatus(
      "ask_user",
      `Ожидание ответа пользователя${protectionText ? ` — ${protectionText}` : ""}`,
    );
    ui.setWidget("ask_user", [
      `Вопрос ожидает ответа${protectionText ? ` — ${protectionText}` : ""} — /ask-user open`,
    ]);
  } else {
    ui.setStatus("ask_user", undefined);
    ui.setWidget("ask_user", undefined);
  }
}

/** Проекция исхода при активном `execute()`: custom entry, решение и снятие blocked. */
function completeActiveResolution(
  pi: ExtensionAPI,
  herdr: HerdrBlockedController,
  guardSession: GuardSessionController,
  controller: InteractiveController,
  route: Route,
  question: QuestionRecord,
  resolution: Resolution,
): void {
  if (!controller.markProjected(resolution)) return;
  if (resolution.kind === "answer") {
    pi.appendEntry("ask_user.answer", answerEntryData(route, question, resolution));
    projectDecision(route.taskDir, resolution);
  } else {
    pi.appendEntry("ask_user.withdrawn", withdrawnEntryData(route, question, resolution));
  }
  controller.setWaitingVisible(false);
  guardSession.finalizeResolvedQuestion({
    herdr,
    controller,
    route,
    question,
    resolution,
    hadActiveExecute: true,
    sendContinuation: () => {},
  });
}

/** Проекция исхода без активного `execute()`: запись, решение, доставка и снятие blocked. */
function completeResolutionWithoutActive(
  pi: ExtensionAPI,
  herdr: HerdrBlockedController,
  guardSession: GuardSessionController,
  controller: InteractiveController,
  route: Route,
  question: QuestionRecord,
  resolution: Resolution,
): void {
  if (!controller.markProjected(resolution)) return;
  if (resolution.kind === "answer") {
    pi.appendEntry("ask_user.answer", answerEntryData(route, question, resolution));
    projectDecision(route.taskDir, resolution);
  } else {
    pi.appendEntry("ask_user.withdrawn", withdrawnEntryData(route, question, resolution));
  }
  controller.setWaitingVisible(false);
  const deliver =
    resolution.kind === "answer"
      ? () => deliverAnswerMessage(pi, question, resolution)
      : () => {};
  guardSession.finalizeResolvedQuestion({
    herdr,
    controller,
    route,
    question,
    resolution,
    hadActiveExecute: false,
    sendContinuation: deliver,
  });
}

/** Принимает ответ из восстановленного TUI-overlay (без активного `execute()`). */
function acceptWithoutActive(
  pi: ExtensionAPI,
  herdr: HerdrBlockedController,
  guardSession: GuardSessionController,
  controller: InteractiveController,
  ctx: ExtensionContext,
  route: Route,
  question: QuestionRecord,
  payload: AcceptPayload,
  source: "tui" | "rpc",
): void {
  const outcome = acceptAnswer(
    route.stateDir,
    question.question_id,
    route.workspace,
    route.task,
    source,
    payload,
  );
  if (outcome.kind === "error") {
    ctx.ui.notify(`ask-user: error — ${outcome.message}`, "error");
    return;
  }
  if (outcome.kind === "answered") {
    completeResolutionWithoutActive(pi, herdr, guardSession, controller, route, outcome.question, outcome.resolution);
  }
}

/**
 * Синхронный фасад: acquire выполняется в фоне, а настоящий overlay создаётся
 * только после ответа Herdr. Закрытие и видимость до монтирования буферизуются.
 */
export function openTuiQuestionGated(
  pi: ExtensionAPI,
  herdr: HerdrBlockedController,
  controller: InteractiveController,
  ctx: ExtensionContext,
  route: Route,
  question: QuestionRecord,
): TuiSession {
  const guardSession = controller.guardSession;
  const questionId = question.question_id;
  const paneId = route.paneId ?? guardSession.inputGuard.paneId;
  const scopeKey = computeScopeKey(route.stateDir);
  const guardId = paneId ? computeGuardId(paneId, scopeKey) : "";
  const questionToken = guardSession.newQuestionToken(questionId);
  const bootSessionEpoch = guardSession.sessionEpoch;
  let inner: TuiSession | null = null;
  let desiredVisible = true;
  let closedByFacade = false;
  let closeValue: TuiOutcome | null = null;
  let finished = false;
  let resolveOutcome: (value: TuiOutcome) => void = () => {};
  const outcome = new Promise<TuiOutcome>((resolve) => {
    resolveOutcome = resolve;
  });

  function finishOutcome(value: TuiOutcome): void {
    if (finished) return;
    finished = true;
    resolveOutcome(value);
  }

  async function onSubmitAnswer(
    payload: AcceptPayload,
    closeOverlay: (value: TuiOutcome) => void,
  ): Promise<void> {
    const accepted = await acceptAnswer(
      route.stateDir,
      questionId,
      route.workspace,
      route.task,
      "tui",
      payload,
    );
    if (accepted.kind === "error") throw new Error(accepted.message);
    if (accepted.kind === "answered") {
      if (controller.hasActiveWait(questionId, route.stateDir)) {
        closeOverlay({ kind: "answer", payload });
      } else {
        // G-B1: восстановленный диалог завершается здесь, без watcher и второго
        // acceptAnswer из подписчика session.outcome.
        completeResolutionWithoutActive(
          pi,
          herdr,
          guardSession,
          controller,
          route,
          accepted.question,
          accepted.resolution,
        );
        closeOverlay({ kind: "answer", payload });
      }
      return;
    }
    // Внешний durable-файл побеждает ввод; AcceptPayload из него не синтезируем.
    controller.tryResolveExternal(questionId, route.stateDir, accepted.resolution);
    closeOverlay({ kind: "aborted" });
  }

  function mountInner(mode: ProtectionMode): void {
    if (inner || closedByFacade || guardSession.sessionEpoch !== bootSessionEpoch) return;
    guardSession.setProtectionMode(questionId, mode);
    try {
      inner = openTuiQuestion(ctx, question, { onSubmitAnswer });
      if (!desiredVisible) inner.setVisible(false);
      void inner.outcome.then(
        (value) => finishOutcome(value),
        (error) => finishOutcome({ kind: "error", message: String(error) }),
      );
    } catch (error) {
      finishOutcome({ kind: "error", message: (error as Error).message });
    }
  }

  async function bootFacade(): Promise<void> {
    if (ctx.mode !== "tui" || !guardSession.inputGuard.available || !paneId) {
      mountInner("unprotected");
      return;
    }
    let result = null;
    try {
      result = await guardSession.inputGuard.acquire({
        pane_id: paneId,
        scope_key: scopeKey,
        question_id: questionId,
        guard_id: guardId,
        owner_pid: process.pid,
        question_token: questionToken,
      });
    } catch {
      // Ошибка acquire никогда не компенсируется release: ответ сервера неизвестен.
    }

    if (guardSession.sessionEpoch !== bootSessionEpoch) {
      finishOutcome({ kind: "aborted" });
      return;
    }
    if (closedByFacade) {
      if (result?.state === "active" && result.already_released !== true) {
        guardSession.confirmAcquire(questionId);
        if (readResolution(route.stateDir, questionId) !== null) {
          void guardSession.releaseQuestionGuardBestEffort(route, questionId, questionToken).catch(() => {});
        }
      }
      if (closeValue) finishOutcome(closeValue);
      return;
    }
    if (result?.state === "active" && result.already_released !== true) {
      guardSession.confirmAcquire(questionId);
      if (result.barrier_confirmed === true) {
        mountInner("protected");
      } else {
        mountInner("unconfirmed");
        void guardSession.releaseFailOpen(route, questionId, questionToken)
          .then((released) => {
            if (
              released &&
              guardSession.sessionEpoch === bootSessionEpoch &&
              guardSession.isCurrentQuestionToken(questionId, questionToken)
            ) {
              guardSession.setProtectionMode(questionId, "unprotected");
            }
          })
          .catch(() => {});
      }
      return;
    }
    if (result && (result.state === "released" || result.already_released === true)) {
      const durable = readResolution(route.stateDir, questionId);
      if (durable) {
        controller.tryResolveExternal(questionId, route.stateDir, durable);
        finishOutcome({ kind: "aborted" });
      } else {
        mountInner("unprotected");
      }
      return;
    }
    mountInner("unprotected");
  }

  void bootFacade().catch((error) => {
    if (!inner && !closedByFacade && guardSession.sessionEpoch === bootSessionEpoch) {
      mountInner("unprotected");
    } else if (!finished) {
      finishOutcome({ kind: "error", message: (error as Error).message });
    }
  });

  return {
    outcome,
    close(value) {
      if (closedByFacade) return;
      closedByFacade = true;
      closeValue = value;
      if (inner) inner.close(value);
      else finishOutcome(value);
    },
    setVisible(visible) {
      desiredVisible = visible;
      inner?.setVisible(visible);
    },
    isHidden() {
      return inner ? inner.isHidden() : !desiredVisible;
    },
    focus() {
      inner?.focus();
    },
  };
}

export function createInteractiveController(
  pi: ExtensionAPI,
  herdr: HerdrBlockedController,
  guardSession: GuardSessionController,
): InteractiveController {
  const waiters = new Map<string, ActiveWaiter>();
  const projected = new Set<string>();
  let currentQuestion: { route: Route; question: QuestionRecord; tuiSession: TuiSession | null } | null = null;
  let lastUi: ExtensionContext["ui"] | null = null;
  let waitingVisible = false;
  // Вопрос, для которого показана индикация ожидания. Локальная копия режима
  // защиты не хранится: источник истины — `guardSession.getProtectionMode()`,
  // поэтому `rememberQuestion()` и смена поколения сессии не могут оставить
  // индикацию устаревшей.
  let waitingQuestionId: string | null = null;

  /** Показывает/снимает индикацию ожидания по актуальному режиму защиты. */
  function showWaiting(questionId: string | null, visible: boolean): void {
    waitingVisible = visible;
    waitingQuestionId = visible ? questionId : null;
    if (!lastUi) return;
    const mode = visible && questionId ? guardSession.getProtectionMode(questionId) : undefined;
    applyWaiting(lastUi, visible, mode);
  }

  guardSession.onProtectionModeChange((questionId, mode) => {
    if (!waitingVisible || waitingQuestionId !== questionId || !lastUi) return;
    applyWaiting(lastUi, true, mode);
  });

  return {
    guardSession,
    beginWait(questionId, stateDir) {
      let resolveFn: ((outcome: WaitOutcome) => void) | null = null;
      const promise = new Promise<WaitOutcome>((resolve) => {
        resolveFn = resolve;
      });
      const waiter: ActiveWaiter = {
        questionId,
        stateDir,
        promise,
        resolve: (outcome) => resolveFn?.(outcome),
      };
      waiters.set(waiterKey(questionId, stateDir), waiter);
      return waiter;
    },
    endWait(questionId, stateDir) {
      waiters.delete(waiterKey(questionId, stateDir));
    },
    hasActiveWait(questionId, stateDir) {
      return waiters.has(waiterKey(questionId, stateDir));
    },
    tryResolveExternal(questionId, stateDir, resolution) {
      const waiter = waiters.get(waiterKey(questionId, stateDir));
      if (!waiter) return false;
      waiter.resolve({ kind: "resolution", resolution });
      return true;
    },
    failActiveWait(questionId, stateDir, message) {
      const waiter = waiters.get(waiterKey(questionId, stateDir));
      if (!waiter) return;
      waiter.resolve({ kind: "error", message });
    },
    markProjected(resolution) {
      if (projected.has(resolution.resolution_id)) return false;
      projected.add(resolution.resolution_id);
      return true;
    },
    rememberUi(ui) {
      lastUi = ui;
    },
    setWaitingVisible(visible, questionId) {
      const id = questionId ?? currentQuestion?.question.question_id ?? null;
      showWaiting(id, visible);
    },
    rememberQuestion(route, question) {
      currentQuestion = { route, question, tuiSession: null };
      // Показанная индикация обязана относиться к запомненному вопросу и
      // отражать актуальный режим защиты (восстановительные пути).
      if (waitingVisible) showWaiting(question.question_id, true);
    },
    getCurrentQuestionId() {
      return currentQuestion?.question.question_id ?? null;
    },
    setCurrentQuestionVisible(visible) {
      currentQuestion?.tuiSession?.setVisible(visible);
    },
    restoreQuestion(ctx, route, question) {
      lastUi = ctx.ui;
      const sameQuestion = currentQuestion?.question.question_id === question.question_id;
      if (!sameQuestion || !currentQuestion?.tuiSession) {
        this.rememberQuestion(route, question);
      }
      // Индикация восстановленного вопроса вычисляется из актуального режима
      // guard и обновляется, когда фасад подтвердит его своим `acquire`.
      showWaiting(question.question_id, true);
      if (sameQuestion && currentQuestion?.tuiSession) {
        currentQuestion.tuiSession.setVisible(true);
        return;
      }
      const session = openTuiQuestionGated(pi, herdr, this, ctx, route, question);
      if (currentQuestion) currentQuestion.tuiSession = session;
      session.outcome.then((outcome) => {
        if (outcome.kind === "answer") {
          acceptWithoutActive(pi, herdr, guardSession, this, ctx, route, question, outcome.payload, "tui");
        } else if (outcome.kind === "error") {
          ctx.ui.notify(`ask-user: error — ${outcome.message}`, "error");
        }
      });
    },
    setCurrentTui(session) {
      if (currentQuestion) {
        currentQuestion.tuiSession = session;
      }
    },
    openCurrentQuestion(ctx) {
      lastUi = ctx.ui;
      if (!currentQuestion) {
        ctx.ui.notify("ask-user: нет открытого вопроса", "info");
        return;
      }
      const current = currentQuestion;
      // Повторное открытие скрытого/восстановленного вопроса: индикация
      // ожидания и режим защиты восстанавливаются вместе с overlay.
      showWaiting(current.question.question_id, true);
      if (current.route.mode === "tui") {
        if (current.tuiSession) {
          current.tuiSession.setVisible(true);
        } else {
          this.restoreQuestion(ctx, current.route, current.question);
        }
        return;
      }
      // RPC: повторно запустить штатные select/input (M-04-3, S-02-1).
      return runRpcQuestion(ctx, current.question, undefined).then((outcome) => {
        if (outcome.kind === "answer") {
          acceptWithoutActive(pi, herdr, guardSession, this, ctx, current.route, current.question, outcome.payload, "rpc");
        } else if (outcome.kind === "error") {
          ctx.ui.notify(`ask-user: error — ${outcome.message}`, "error");
        }
      });
    },
    closeQuestion(questionId) {
      if (currentQuestion?.question.question_id !== questionId) return;
      currentQuestion.tuiSession?.close({ kind: "aborted" });
      currentQuestion = null;
    },
  };
}

/**
 * Активное ожидание `execute()` в режиме `tui`/`rpc`.
 *
 * Создаёт канал внешнего исхода (watcher/команда), показывает UI и разрешает
 * первый наступивший исход: ответ, внешний исход, abort или ошибку компонента.
 */
export async function runInteractiveQuestion(
  pi: ExtensionAPI,
  herdr: HerdrBlockedController,
  controller: InteractiveController,
  ctx: ExtensionToolContext,
  route: Route,
  question: QuestionRecord,
  signal: AbortSignal | undefined,
): Promise<AgentToolResult> {
  const questionId = question.question_id;
  const stateDir = route.stateDir;
  const guardSession = controller.guardSession;

  if (route.mode === "rpc") {
    const duplicate = checkRpcOptionStringsUnique(question.question);
    if (duplicate) {
      return buildToolResult({ status: "error", route, question, reason: duplicate });
    }
  }

  controller.rememberUi(ctx.ui);
  controller.rememberQuestion(route, question);
  controller.setWaitingVisible(true);
  const waiter = controller.beginWait(questionId, stateDir);
  let tuiSession: TuiSession | null = null;

  const onAbort = (): void => {
    tuiSession?.close({ kind: "aborted" });
    waiter.resolve({ kind: "aborted" });
  };
  if (signal) {
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  }

  // Синхронный throw `ctx.ui.custom()` (до возврата promise) должен стать
  // структурированным результатом `error`, а не исключением `execute()`.
  let uiPromise: Promise<WaitOutcome>;
  try {
    uiPromise = (() => {
      if (route.mode === "tui") {
        tuiSession = openTuiQuestionGated(pi, herdr, controller, ctx, route, question);
        controller.setCurrentTui(tuiSession);
        return tuiSession.outcome;
      }
      return runRpcQuestion(ctx, question, signal);
    })();
  } catch (error) {
    uiPromise = Promise.resolve({ kind: "error", message: (error as Error).message });
  }

  let outcome: WaitOutcome;
  try {
    outcome = await Promise.race([waiter.promise, uiPromise]);
  } finally {
    if (signal) signal.removeEventListener("abort", onAbort);
    controller.endWait(questionId, stateDir);
    if (route.mode === "tui") controller.setCurrentTui(null);
  }

  // Внешний исход/abort/ошибка закрывают TUI-overlay без повторного выбора.
  if (route.mode === "tui" && tuiSession && outcome.kind !== "answer") {
    tuiSession.close({ kind: "aborted" });
  }

  if (outcome.kind === "aborted") {
    // Вопрос остаётся ожидающим: статус/виджет и Herdr blocked сохраняются.
    return buildToolResult({ status: "aborted", route, question });
  }
  if (outcome.kind === "error") {
    // Ошибка компонента без ответа: вопрос остаётся ожидающим (M-03-3).
    return buildToolResult({ status: "error", route, question, reason: outcome.message });
  }

  let resolution: Resolution;
  let resultQuestion = question;
  if (outcome.kind === "answer") {
    const source = route.mode === "tui" ? "tui" : "rpc";
    const accepted = acceptAnswer(
      stateDir,
      questionId,
      route.workspace,
      route.task,
      source,
      outcome.payload,
    );
    if (accepted.kind === "error") {
      return buildToolResult({ status: "error", route, question, reason: accepted.message });
    }
    resolution = accepted.resolution;
    resultQuestion = accepted.question;
    completeActiveResolution(pi, herdr, guardSession, controller, route, resultQuestion, resolution);
  } else {
    // Внешний исход: проекцию custom entry/решения и снятие blocked выполняет
    // recovery с учётом активной ветви (A-02, S-02-2).
    resolution = outcome.resolution;
  }

  const status: ResultStatus = resolution.kind === "answer" ? "answered" : "withdrawn";
  return buildToolResult({ status, route, question: resultQuestion, resolution });
}
