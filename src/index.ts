import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  AgentToolResult,
  ExtensionAPI,
  ExtensionContext,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import {
  acceptAnswer,
  answerLabel,
  DEFAULT_WITHDRAW_REASON,
  projectDecision,
  REFLECT_REQUIREMENT,
  type AcceptOutcome,
  type AcceptPayload,
  type DecisionProjection,
} from "./accept.js";
import { registerContextHook } from "./context.js";
import {
  buildFullNotificationText,
  buildRespondCommandLines,
  buildToolResult,
  type ResultStatus,
} from "./format.js";
import { createHerdrBlockedController } from "./herdr.js";
import { computeIdempotencyKey } from "./idempotency.js";
import { createInteractiveController, runInteractiveQuestion } from "./interactive.js";
import {
  answerEntryData,
  deliverAnswerMessage,
  questionEntryData,
  withdrawnEntryData,
} from "./project.js";
import { createRecoveryController } from "./recovery.js";
import { computeRoute, type Route } from "./route.js";
import {
  AskUserParamsSchema,
  AskUserWithdrawParamsSchema,
  buildOutputSchema,
  validateAskUser,
  validateQuestionId,
  validateWithdraw,
} from "./schema.js";
import {
  claimUnderLock,
  readPending,
  readQuestion,
  readResolution,
  type QuestionRecord,
  type Resolution,
} from "./store.js";

/** Корень пакета (два уровня выше собранного `dist/index.js`). */
const PACKAGE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");

type IncomingResolution =
  | { kind: "proceed" }
  | { kind: "repeat_waiting"; question: QuestionRecord }
  | { kind: "repeat_resolved"; question: QuestionRecord; resolution: Resolution }
  | { kind: "resolution_without_question"; resolution: Resolution }
  | { kind: "conflict"; question: QuestionRecord }
  | { kind: "error"; reason: string };

/** Проверка повтора/конфликта до захвата слота (решение 10). */
function resolveIncoming(route: Route, questionId: string, idempotencyKey: string): IncomingResolution {
  const pending = readPending(route.stateDir);
  if (pending.kind === "unreadable") {
    return { kind: "error", reason: pending.message };
  }
  const copy = readQuestion(route.stateDir, questionId);
  const pendingNamesThis =
    pending.kind === "present" && pending.record.question_id === questionId;
  const stored = copy ?? (pendingNamesThis ? pending.record : null);
  const resolution = readResolution(route.stateDir, questionId);

  if (stored) {
    if (stored.idempotency_key !== idempotencyKey) {
      return { kind: "conflict", question: stored };
    }
    if (resolution) {
      return { kind: "repeat_resolved", question: stored, resolution };
    }
    return { kind: "repeat_waiting", question: stored };
  }

  if (resolution) {
    return { kind: "resolution_without_question", resolution };
  }

  return { kind: "proceed" };
}

/** Результат повторного вызова с уже сохранённым исходом. */
function resolvedRepeatResult(
  route: Route,
  question: QuestionRecord | null,
  resolution: Resolution,
): AgentToolResult {
  const status: ResultStatus = resolution.kind === "answer" ? "already_answered" : "withdrawn";
  return buildToolResult({ status, route, question, resolution });
}

type CommandParse =
  | { ok: true; sub: "answer"; questionId: string; optionId?: string; text?: string }
  | { ok: true; sub: "withdraw"; questionId: string; reason: string }
  | { ok: true; sub: "open" }
  | { ok: false; error: string };

/** Безопасный разбор аргументов команды `/ask-user ...`. */
function parseCommandArgs(args: string): CommandParse {
  const trimmed = args.trim();
  const firstSpace = trimmed.search(/\s/);
  const sub = firstSpace === -1 ? trimmed : trimmed.slice(0, firstSpace);
  const rest = firstSpace === -1 ? "" : trimmed.slice(firstSpace + 1).trim();

  if (sub === "answer") {
    const space = rest.search(/\s/);
    if (space === -1) return { ok: false, error: "нужен question_id" };
    const questionId = rest.slice(0, space);
    const optionsPart = rest.slice(space + 1).trim();
    if (optionsPart === "") return { ok: false, error: "нужен --option <id> или --text <текст>" };
    const optionMatch = optionsPart.match(/^--option\s+(\S+)$/);
    if (optionMatch) return { ok: true, sub: "answer", questionId, optionId: optionMatch[1] };
    const textMatch = optionsPart.match(/^--text(?:\s+([\s\S]*))?$/);
    if (textMatch) return { ok: true, sub: "answer", questionId, text: textMatch[1] ?? "" };
    return { ok: false, error: "ровно один из --option <id> или --text <текст>" };
  }
  if (sub === "withdraw") {
    const space = rest.search(/\s/);
    if (rest === "") return { ok: false, error: "нужен question_id" };
    const questionId = space === -1 ? rest : rest.slice(0, space);
    const reason = space === -1 ? "" : rest.slice(space + 1).trim();
    return { ok: true, sub: "withdraw", questionId, reason: reason.length > 0 ? reason : DEFAULT_WITHDRAW_REASON };
  }
  if (sub === "open") {
    return { ok: true, sub: "open" };
  }
  return { ok: false, error: `неизвестная подкоманда «${sub}»` };
}

/** Текст уведомления команды по исходу приёма. */
function commandNotifyText(outcome: AcceptOutcome, decision: DecisionProjection | null): string {
  switch (outcome.kind) {
    case "error":
      return `ask-user: error — ${outcome.message}`;
    case "answered":
      if (outcome.resolution.kind === "answer") {
        const decisionLine = decision ? `Файл решения: ${decision.path}\n` : "";
        return `ask-user: answered — Принятый ответ: ${answerLabel(outcome.resolution)}\n${decisionLine}${REFLECT_REQUIREMENT}`;
      }
      return `ask-user: withdrawn — Вопрос отозван: ${outcome.resolution.reason ?? ""}`;
    case "already_answered":
      return `ask-user: already_answered — Принятый ответ: ${answerLabel(outcome.resolution)}\n${REFLECT_REQUIREMENT}`;
    case "withdrawn":
      return `ask-user: withdrawn — Вопрос отозван: ${outcome.resolution.reason ?? ""}`;
  }
}

/** Вычисляет маршрут из доверенного окружения и контекста. */
function routeFromContext(ctx: ExtensionContext): Route {
  return computeRoute(process.env as Record<string, string | undefined>, {
    cwd: ctx.cwd,
    mode: ctx.mode,
    sessionId: ctx.sessionManager?.getSessionId?.(),
    sessionFile: ctx.sessionManager?.getSessionFile?.(),
  });
}

/**
 * Точка входа расширения: регистрирует инструмент `ask_user`.
 *
 * Пакеты ANSWER/MODES/RECOVERY/HERDR-PKG достроят приём ответа, UI, watcher и
 * события Herdr; CORE реализует контур: валидацию, маршрут, outbox, claim под
 * `flock` и пакетный `waiting_user`.
 */
export default function registerAskUserExtension(pi: ExtensionAPI): void {
  const herdr = createHerdrBlockedController(pi, PACKAGE_DIR);
  const interactive = createInteractiveController(pi, herdr);
  const recovery = createRecoveryController(pi, herdr, interactive);
  registerContextHook(pi);

  const tool: ToolDefinition<typeof AskUserParamsSchema> = {
    name: "ask_user",
    label: "Спросить пользователя",
    description:
      "Задать пользователю вопрос с вариантами и свободным ответом, сохранить его и получить решение.",
    parameters: AskUserParamsSchema,
    executionMode: "sequential",
    outputSchema: buildOutputSchema(),
    async execute(toolCallId, params, signal, _onUpdate, ctx) {
      const route = computeRoute(process.env as Record<string, string | undefined>, {
        cwd: ctx.cwd,
        mode: ctx.mode,
        sessionId: ctx.sessionManager?.getSessionId?.(),
        sessionFile: ctx.sessionManager?.getSessionFile?.(),
      });

      const validation = validateAskUser(params);
      if (!validation.ok) {
        return buildToolResult({ status: "error", route, reason: validation.error });
      }

      const { question_id: questionId, question } = validation.value;
      const idempotencyKey = computeIdempotencyKey(route.workspace, route.task, questionId, question);

      const incoming = resolveIncoming(route, questionId, idempotencyKey);
      switch (incoming.kind) {
        case "error":
          return buildToolResult({ status: "error", route, reason: incoming.reason });
        case "conflict":
          return buildToolResult({
            status: "conflict",
            route,
            question: incoming.question,
            reason: "question_id уже связан с другим содержимым",
          });
        case "resolution_without_question":
          return resolvedRepeatResult(route, null, incoming.resolution);
        case "repeat_resolved":
          return resolvedRepeatResult(route, incoming.question, incoming.resolution);
        case "repeat_waiting": {
          // В tui/rpc вызов ожидает тот же ответ и при необходимости импортирует
          // вопрос в текущую ветвь (S-03); в print/json — немедленный повторный
          // waiting_user (M-06-2).
          if (ctx.mode === "tui" || ctx.mode === "rpc") {
            recovery.onInteractiveQuestion(ctx, route, incoming.question);
            return runInteractiveQuestion(pi, herdr, interactive, ctx, route, incoming.question, signal);
          }
          const terminate = ctx.mode === "print" || ctx.mode === "json";
          return buildToolResult({
            status: "waiting_user",
            route,
            question: incoming.question,
            terminate,
          });
        }
        case "proceed":
          break;
      }

      const commandLines = buildRespondCommandLines(route, question, questionId, PACKAGE_DIR);
      const fullText = buildFullNotificationText(route, question, questionId, commandLines);
      const record: QuestionRecord = {
        schema: "ask_user/v1",
        type: "waiting_user",
        status: "waiting_user",
        question_id: questionId,
        workspace: route.workspace,
        task: route.task,
        tab_id: route.tabId,
        pane_id: route.paneId,
        session_id: route.sessionId,
        session_file: route.sessionFile,
        created_by_tool_call_id: toolCallId,
        idempotency_key: idempotencyKey,
        created_at: new Date().toISOString(),
        mode: route.mode,
        question,
        full_notification_text: fullText,
      };

      const claim = claimUnderLock(route.stateDir, record);
      if (claim.outcome === "error") {
        return buildToolResult({ status: "error", route, reason: claim.message });
      }
      if (claim.outcome === "busy") {
        return buildToolResult({ status: "busy", route, pendingQuestionId: claim.pendingQuestionId });
      }
      if (claim.outcome === "same_id") {
        const stored = claim.pending;
        if (stored.idempotency_key !== idempotencyKey) {
          return buildToolResult({
            status: "conflict",
            route,
            question: stored,
            reason: "question_id уже связан с другим содержимым",
          });
        }
        const resolution = readResolution(route.stateDir, questionId);
        if (resolution) {
          return resolvedRepeatResult(route, stored, resolution);
        }
        if (ctx.mode === "tui" || ctx.mode === "rpc") {
          recovery.onInteractiveQuestion(ctx, route, stored);
          return runInteractiveQuestion(pi, herdr, interactive, ctx, route, stored, signal);
        }
        const terminate = ctx.mode === "print" || ctx.mode === "json";
        return buildToolResult({ status: "waiting_user", route, question: stored, terminate });
      }

      // Слот занят; владелец claim публикует запись вопроса (решение 15).
      // Herdr blocked публикуется при создании ожидающего вопроса (H-01-1).
      herdr.onQuestionCreated(route, questionId, fullText);
      try {
        pi.appendEntry("ask_user.question", questionEntryData(route, record));
      } catch (error) {
        return buildToolResult({
          status: "error",
          route,
          question: record,
          reason: `вопрос сохранён, но custom entry не записан: ${(error as Error).message}`,
        });
      }

      // Интерактивное ожидание tui/rpc: watcher каталога `resolutions/` и
      // диалог через `ctx.ui` (MODES).
      if (ctx.mode === "tui" || ctx.mode === "rpc") {
        recovery.onInteractiveQuestion(ctx, route, record, { importIfMissing: false });
        return runInteractiveQuestion(pi, herdr, interactive, ctx, route, record, signal);
      }

      // CORE-6: print/json немедленно возвращают waiting_user с terminate.
      const terminate = ctx.mode === "print" || ctx.mode === "json";
      return buildToolResult({
        status: "waiting_user",
        route,
        question: record,
        terminate,
        fullText: fullText,
      });
    },
    renderCall(args) {
      return {
        render() {
          return [`ask_user: ${String((args as { question_id?: unknown }).question_id ?? "")}`];
        },
        handleInput() {},
        invalidate() {},
      };
    },
    renderResult(result) {
      const structured = result.structuredContent;
      const status =
        structured && typeof structured === "object" && !Array.isArray(structured) && "status" in structured
          ? String(structured.status)
          : "…";
      return {
        render() {
          return [`ask_user: ${status}`];
        },
        handleInput() {},
        invalidate() {},
      };
    },
  };

  pi.registerTool(tool);

  const withdrawTool: ToolDefinition<typeof AskUserWithdrawParamsSchema> = {
    name: "ask_user_withdraw",
    label: "Отозвать вопрос пользователю",
    description:
      "Отозвать ожидающий вопрос: освободить слот без ответа и без файла решения.",
    parameters: AskUserWithdrawParamsSchema,
    executionMode: "sequential",
    outputSchema: buildOutputSchema(),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const route = routeFromContext(ctx);
      const validation = validateWithdraw(params);
      if (!validation.ok) {
        return buildToolResult({ status: "error", route, reason: validation.error });
      }
      const { question_id: questionId, reason } = validation.value;
      const outcome = acceptAnswer(
        route.stateDir,
        questionId,
        route.workspace,
        route.task,
        "command",
        { kind: "withdraw", reason },
      );
      if (outcome.kind === "error") {
        return buildToolResult({ status: "error", route, reason: outcome.message });
      }
      // При активном `execute()` исход доставляет его продолжение; иначе отзыв
      // проектируется здесь, а blocked снимается по H-04 без активного execute.
      if (interactive.hasActiveWait(questionId, route.stateDir)) {
        interactive.tryResolveExternal(questionId, route.stateDir, outcome.resolution);
      } else if (outcome.kind === "answered") {
        pi.appendEntry("ask_user.withdrawn", withdrawnEntryData(route, outcome.question, outcome.resolution));
        interactive.setWaitingVisible(false);
        herdr.onQuestionResolved(questionId, route.mode, false, () => {});
      }
      const status: ResultStatus = outcome.kind === "already_answered" ? "already_answered" : "withdrawn";
      return buildToolResult({ status, route, question: outcome.question, resolution: outcome.resolution });
    },
    renderCall(args) {
      return {
        render() {
          return [`ask_user_withdraw: ${String((args as { question_id?: unknown }).question_id ?? "")}`];
        },
        handleInput() {},
        invalidate() {},
      };
    },
    renderResult(result) {
      const structured = result.structuredContent;
      const status =
        structured && typeof structured === "object" && !Array.isArray(structured) && "status" in structured
          ? String(structured.status)
          : "…";
      return {
        render() {
          return [`ask_user_withdraw: ${status}`];
        },
        handleInput() {},
        invalidate() {},
      };
    },
  };

  pi.registerTool(withdrawTool);

  pi.registerCommand("ask-user", {
    description:
      "Ответ, отзыв и повторное открытие вопроса: /ask-user open | answer <question_id> --option <id>|--text <текст> | withdraw <question_id> [причина]",
    handler: async (args, ctx) => {
      const route = routeFromContext(ctx);
      const parsed = parseCommandArgs(args);
      if (!parsed.ok) {
        ctx.ui.notify(`ask-user: error — ${parsed.error}`, "error");
        return;
      }
      if (parsed.sub === "open") {
        interactive.openCurrentQuestion(ctx);
        return;
      }
      const idError = validateQuestionId(parsed.questionId, "question_id");
      if (idError) {
        ctx.ui.notify(`ask-user: error — ${idError}`, "error");
        return;
      }

      const payload: AcceptPayload =
        parsed.sub === "answer"
          ? parsed.optionId !== undefined
            ? { kind: "option", optionId: parsed.optionId }
            : { kind: "free", text: parsed.text ?? "" }
          : { kind: "withdraw", reason: parsed.reason };

      const outcome = acceptAnswer(
        route.stateDir,
        parsed.questionId,
        route.workspace,
        route.task,
        "command",
        payload,
      );

      let decision: DecisionProjection | null = null;

      // Ответ/отзыв разрешают вопрос. При активном `execute()` его продолжение
      // выполняет проекцию и немедленно снимает blocked (H-04); иначе проекция
      // выполняется здесь, а без активного execute ответ доставляется одним
      // `pi.sendMessage(..., {triggerTurn:true})`.
      if (outcome.kind !== "error") {
        if (interactive.hasActiveWait(parsed.questionId, route.stateDir)) {
          interactive.tryResolveExternal(parsed.questionId, route.stateDir, outcome.resolution);
        } else {
          if (outcome.kind === "answered") {
            if (outcome.resolution.kind === "answer") {
              pi.appendEntry("ask_user.answer", answerEntryData(route, outcome.question, outcome.resolution));
              decision = projectDecision(route.taskDir, outcome.resolution);
            } else {
              pi.appendEntry("ask_user.withdrawn", withdrawnEntryData(route, outcome.question, outcome.resolution));
            }
          }
          interactive.setWaitingVisible(false);
          const deliver =
            outcome.kind === "answered" && outcome.resolution.kind === "answer"
              ? () => deliverAnswerMessage(pi, outcome.question, outcome.resolution)
              : () => {};
          herdr.onQuestionResolved(parsed.questionId, route.mode, false, deliver);
        }
      }

      ctx.ui.notify(commandNotifyText(outcome, decision), outcome.kind === "error" ? "error" : "info");
    },
  });

  pi.registerShortcut("ctrl+g", {
    description: "Открыть ожидающий вопрос ask_user",
    handler: (ctx) => {
      interactive.openCurrentQuestion(ctx);
    },
  });
}
