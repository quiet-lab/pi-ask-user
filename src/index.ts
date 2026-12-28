import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  AgentToolResult,
  ExtensionAPI,
  ExtensionToolContext,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { canonicalJson, sha256Hex } from "./canonical.js";
import {
  buildFullNotificationText,
  buildRespondCommandLines,
  buildToolResult,
  type ResultStatus,
} from "./format.js";
import { computeRoute, type Route } from "./route.js";
import {
  AskUserParamsSchema,
  buildOutputSchema,
  validateAskUser,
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

/**
 * Точка входа расширения: регистрирует инструмент `ask_user`.
 *
 * Пакеты ANSWER/MODES/RECOVERY/HERDR-PKG достроят приём ответа, UI, watcher и
 * события Herdr; CORE реализует контур: валидацию, маршрут, outbox, claim под
 * `flock` и пакетный `waiting_user`.
 */
export default function registerAskUserExtension(pi: ExtensionAPI): void {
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
}
