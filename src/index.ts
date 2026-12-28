import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  AgentToolResult,
  ExtensionAPI,
  ExtensionContext,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { canonicalJson, sha256Hex } from "./canonical.js";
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
import {
  buildFullNotificationText,
  buildRespondCommandLines,
  buildToolResult,
  type ResultStatus,
} from "./format.js";
import { computeRoute, type Route } from "./route.js";
import { createHerdrBlockedController } from "./herdr.js";
import {
  AskUserParamsSchema,
  AskUserWithdrawParamsSchema,
  buildOutputSchema,
  validateAskUser,
  validateQuestionId,
  validateWithdraw,
  type AskUserQuestion,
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

/** Ключ идемпотентности по решению 7. */
function computeIdempotencyKey(route: Route, questionId: string, question: AskUserQuestion): string {
  const canonical = canonicalJson({
    schema: "ask_user/v1",
    workspace: route.workspace,
    task: route.task,
    question_id: questionId,
    question: {
      topic: question.topic,
      step: question.step,
      context: question.context,
      docs: question.docs,
      question: question.question,
      options: question.options,
      freeAnswer: true,
    },
  });
  return `sha256:${sha256Hex(canonical)}`;
}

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

function questionEntryData(route: Route, record: QuestionRecord): Record<string, unknown> {
  return {
    question_id: record.question_id,
    idempotency_key: record.idempotency_key,
    workspace: record.workspace,
    task: record.task,
    mode: record.mode,
    question_file: join(route.stateDir, "questions", `${record.question_id}.json`),
    resolution_file: join(route.stateDir, "resolutions", `${record.question_id}.json`),
    session_file: record.session_file,
    question: record.question,
    full_notification_text: record.full_notification_text,
  };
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

/** Данные custom entry `ask_user.answer` (пишет только живой процесс Pi). */
function answerEntryData(
  route: Route,
  question: QuestionRecord,
  resolution: Resolution,
): Record<string, unknown> {
  return {
    question_id: question.question_id,
    idempotency_key: question.idempotency_key,
    workspace: question.workspace,
    task: question.task,
    resolution_id: resolution.resolution_id,
    answer: resolution.answer,
    resolution_file: join(route.stateDir, "resolutions", `${question.question_id}.json`),
    source: resolution.source,
    submitted_at: resolution.submitted_at,
  };
}

/** Данные custom entry `ask_user.withdrawn` (пишет только живой процесс Pi). */
function withdrawnEntryData(
  route: Route,
  question: QuestionRecord,
  resolution: Resolution,
): Record<string, unknown> {
  return {
    question_id: question.question_id,
    idempotency_key: question.idempotency_key,
    workspace: question.workspace,
    task: question.task,
    resolution_id: resolution.resolution_id,
    reason: resolution.reason,
    resolution_file: join(route.stateDir, "resolutions", `${question.question_id}.json`),
    source: resolution.source,
    submitted_at: resolution.submitted_at,
  };
}

type CommandParse =
  | { ok: true; sub: "answer"; questionId: string; optionId?: string; text?: string }
  | { ok: true; sub: "withdraw"; questionId: string; reason: string }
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

/** Сообщение доставки ответа без активного `execute()` (решение 28). */
function deliverAnswerMessage(
  pi: ExtensionAPI,
  question: QuestionRecord,
  resolution: Resolution,
): void {
  pi.sendMessage(
    {
      customType: "ask_user.answer",
      content: `Принятый ответ: ${answerLabel(resolution)}`,
      display: true,
      details: {
        question_id: question.question_id,
        idempotency_key: question.idempotency_key,
        workspace: question.workspace,
        task: question.task,
        resolution_id: resolution.resolution_id,
        answer: resolution.answer,
        source: resolution.source,
      },
    },
    { triggerTurn: true },
  );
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

  const tool: ToolDefinition<typeof AskUserParamsSchema> = {
    name: "ask_user",
    label: "Спросить пользователя",
    description:
      "Задать пользователю вопрос с вариантами и свободным ответом, сохранить его и получить решение.",
    parameters: AskUserParamsSchema,
    executionMode: "sequential",
    outputSchema: buildOutputSchema(),
    async execute(toolCallId, params, _signal, _onUpdate, ctx) {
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
      const idempotencyKey = computeIdempotencyKey(route, questionId, question);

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
          // В tui/rpc вызов ожидает тот же ответ (пакет MODES); в print/json —
          // немедленный повторный waiting_user (M-06-2).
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

      // CORE-6: print/json немедленно возвращают waiting_user с terminate.
      // Интерактивное ожидание tui/rpc достроит пакет MODES.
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
      if (outcome.kind === "answered") {
        pi.appendEntry("ask_user.withdrawn", withdrawnEntryData(route, outcome.question, outcome.resolution));
      }
      // Отзыв разрешает вопрос: в tui снятие blocked по H-04 (без активного execute — отложено).
      herdr.onQuestionResolved(questionId, route.mode, false, () => {});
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
      "Ответ и отзыв вопроса: /ask-user answer <question_id> --option <id>|--text <текст>, /ask-user withdraw <question_id> [причина]",
    handler: async (args, ctx) => {
      const route = routeFromContext(ctx);
      const parsed = parseCommandArgs(args);
      if (!parsed.ok) {
        ctx.ui.notify(`ask-user: error — ${parsed.error}`, "error");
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
      if (outcome.kind === "answered") {
        if (outcome.resolution.kind === "answer") {
          pi.appendEntry("ask_user.answer", answerEntryData(route, outcome.question, outcome.resolution));
          decision = projectDecision(route.taskDir, outcome.resolution);
        } else {
          pi.appendEntry("ask_user.withdrawn", withdrawnEntryData(route, outcome.question, outcome.resolution));
        }
      }

      // Ответ/отзыв разрешают вопрос: в tui снятие blocked по H-04. Без активного
      // `execute()` ответ доставляется одним `pi.sendMessage(..., {triggerTurn:true})`.
      if (outcome.kind !== "error") {
        const deliver =
          outcome.kind === "answered" && outcome.resolution.kind === "answer"
            ? () => deliverAnswerMessage(pi, outcome.question, outcome.resolution)
            : () => {};
        herdr.onQuestionResolved(parsed.questionId, route.mode, false, deliver);
      }

      ctx.ui.notify(commandNotifyText(outcome, decision), outcome.kind === "error" ? "error" : "info");
    },
  });
}
