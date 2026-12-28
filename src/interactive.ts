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
import type { HerdrBlockedController } from "./herdr.js";
import { answerEntryData, deliverAnswerMessage, withdrawnEntryData } from "./project.js";
import type { Route } from "./route.js";
import type { QuestionRecord, Resolution } from "./store.js";
import { checkRpcOptionStringsUnique, runRpcQuestion } from "./ui-rpc.js";
import { openTuiQuestion, type TuiSession } from "./ui-tui.js";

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
  /** Начать ожидание активного `execute()` для вопроса. */
  beginWait(questionId: string, stateDir: string): ActiveWaiter;
  /** Завершить активное ожидание (в конце `execute()`). */
  endWait(questionId: string, stateDir: string): void;
  /** Есть ли активное ожидание для вопроса. */
  hasActiveWait(questionId: string, stateDir: string): boolean;
  /** Разрешить активное ожидание внешним исходом. */
  tryResolveExternal(questionId: string, stateDir: string, resolution: Resolution): boolean;
  /** Повторно открыть TUI-вопрос после restart (без активного `execute()`). */
  restoreQuestion(ctx: ExtensionContext, route: Route, question: QuestionRecord): void;
  /** Открыть текущий скрытый overlay (`/ask-user open`, shortcut). */
  openCurrentQuestion(ctx: ExtensionContext): void;
  /** Закрыть текущий overlay (после внешнего исхода без активного `execute()`). */
  closeCurrentQuestion(): void;
  /** Зарегистрировать TUI-сессию активного `execute()` для повторного открытия. */
  setCurrentTui(session: TuiSession | null): void;
  /** Запомнить текущий UI для статуса/виджета. */
  rememberUi(ui: ExtensionContext["ui"]): void;
  /** Отметить проекцию исхода, чтобы не дублировать custom entry/решение. */
  markProjected(resolution: Resolution): boolean;
  /** Статус/виджет ожидания. */
  setWaitingVisible(visible: boolean): void;
}

function waiterKey(questionId: string, stateDir: string): string {
  return `${stateDir}\u0000${questionId}`;
}

function applyWaiting(ui: ExtensionContext["ui"], visible: boolean): void {
  if (visible) {
    ui.setStatus("ask_user", "Ожидание ответа пользователя");
    ui.setWidget("ask_user", ["Вопрос ожидает ответа — /ask-user open"]);
  } else {
    ui.setStatus("ask_user", undefined);
    ui.setWidget("ask_user", undefined);
  }
}

/** Проекция исхода при активном `execute()`: custom entry, решение и снятие blocked. */
function completeActiveResolution(
  pi: ExtensionAPI,
  herdr: HerdrBlockedController,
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
  herdr.onQuestionResolved(question.question_id, route.mode, true, () => {});
}

/** Проекция исхода без активного `execute()`: запись, решение, доставка и снятие blocked. */
function completeResolutionWithoutActive(
  pi: ExtensionAPI,
  herdr: HerdrBlockedController,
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
  herdr.onQuestionResolved(question.question_id, route.mode, false, deliver);
}

/** Принимает ответ из восстановленного TUI-overlay (без активного `execute()`). */
function acceptWithoutActive(
  pi: ExtensionAPI,
  herdr: HerdrBlockedController,
  controller: InteractiveController,
  ctx: ExtensionContext,
  route: Route,
  question: QuestionRecord,
  payload: AcceptPayload,
): void {
  const outcome = acceptAnswer(
    route.stateDir,
    question.question_id,
    route.workspace,
    route.task,
    "tui",
    payload,
  );
  if (outcome.kind === "error") {
    ctx.ui.notify(`ask-user: error — ${outcome.message}`, "error");
    return;
  }
  if (outcome.kind === "answered") {
    completeResolutionWithoutActive(pi, herdr, controller, route, outcome.question, outcome.resolution);
  }
}

export function createInteractiveController(
  pi: ExtensionAPI,
  herdr: HerdrBlockedController,
): InteractiveController {
  const waiters = new Map<string, ActiveWaiter>();
  const projected = new Set<string>();
  let currentTui: TuiSession | null = null;
  let lastUi: ExtensionContext["ui"] | null = null;

  return {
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
    markProjected(resolution) {
      if (projected.has(resolution.resolution_id)) return false;
      projected.add(resolution.resolution_id);
      return true;
    },
    rememberUi(ui) {
      lastUi = ui;
    },
    setWaitingVisible(visible) {
      if (lastUi) applyWaiting(lastUi, visible);
    },
    restoreQuestion(ctx, route, question) {
      lastUi = ctx.ui;
      applyWaiting(ctx.ui, true);
      const session = openTuiQuestion(ctx, question);
      currentTui = session;
      session.outcome.then((outcome) => {
        if (outcome.kind === "answer") {
          acceptWithoutActive(pi, herdr, this, ctx, route, question, outcome.payload);
        } else if (outcome.kind === "error") {
          ctx.ui.notify(`ask-user: error — ${outcome.message}`, "error");
        }
      });
    },
    setCurrentTui(session) {
      currentTui = session;
    },
    openCurrentQuestion(ctx) {
      lastUi = ctx.ui;
      if (!currentTui) {
        ctx.ui.notify("ask-user: нет открытого вопроса", "info");
        return;
      }
      currentTui.setVisible(true);
    },
    closeCurrentQuestion() {
      if (!currentTui) return;
      currentTui.close({ kind: "aborted" });
      currentTui = null;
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

  if (route.mode === "rpc") {
    const duplicate = checkRpcOptionStringsUnique(question.question);
    if (duplicate) {
      return buildToolResult({ status: "error", route, question, reason: duplicate });
    }
  }

  controller.rememberUi(ctx.ui);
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

  const uiPromise: Promise<WaitOutcome> = (() => {
    if (route.mode === "tui") {
      tuiSession = openTuiQuestion(ctx, question);
      controller.setCurrentTui(tuiSession);
      return tuiSession.outcome;
    }
    return runRpcQuestion(ctx, question, signal);
  })();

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
  } else {
    resolution = outcome.resolution;
  }

  completeActiveResolution(pi, herdr, controller, route, resultQuestion, resolution);

  const status: ResultStatus = resolution.kind === "answer" ? "answered" : "withdrawn";
  return buildToolResult({ status, route, question: resultQuestion, resolution });
}
