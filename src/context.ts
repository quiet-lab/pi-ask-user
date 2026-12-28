import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ToolCall, ToolResultMessage } from "@earendil-works/pi-ai";
import { answerLabel, findQuestion } from "./accept.js";
import { buildStructuredContent, type ResultStatus } from "./format.js";
import { computeIdempotencyKey } from "./idempotency.js";
import { computeRoute, type Route } from "./route.js";
import { validateAskUser } from "./schema.js";
import { readResolution, type QuestionRecord, type Resolution } from "./store.js";

/**
 * Обязательный `context`-хук для оборванных вызовов инструментов пакета
 * (решение 29, S-07…S-11).
 *
 * Ищет в сообщениях ассистента блок `type:"toolCall"` с `name:"ask_user"` или
 * `name:"ask_user_withdraw"` без парного `toolResult` и вставляет синтетический
 * `ToolResultMessage` сразу после сообщения ассистента с этим вызовом.
 * Штатно сохранённый результат не дублируется.
 */

interface SyntheticInput {
  status: ResultStatus;
  question?: QuestionRecord | null;
  resolution?: Resolution | null;
  reason?: string;
}

function questionIdOf(block: ToolCall): string | null {
  const args = block.arguments as { question_id?: unknown };
  return typeof args.question_id === "string" && args.question_id.length > 0
    ? args.question_id
    : null;
}

function syntheticContentText(status: ResultStatus, input: SyntheticInput): string {
  switch (status) {
    case "answered":
    case "already_answered":
      return `Принятый ответ: ${input.resolution ? answerLabel(input.resolution) : ""}`;
    case "withdrawn":
      return input.resolution?.reason
        ? `Вопрос отозван: ${input.resolution.reason}`
        : "Вопрос отозван";
    case "conflict":
      return input.reason ?? "содержимое вызова не совпадает с сохранённым вопросом";
    case "waiting_user":
      return input.reason ?? "Вопрос ожидает ответа";
    case "error":
      return input.reason ?? "Ошибка восстановления вызова";
    default:
      return input.reason ?? "Ошибка восстановления вызова";
  }
}

function syntheticMessage(block: ToolCall, route: Route, input: SyntheticInput): ToolResultMessage {
  const details = buildStructuredContent({
    status: input.status,
    route,
    question: input.question ?? null,
    resolution: input.resolution ?? null,
  });
  return {
    role: "toolResult",
    toolCallId: block.id,
    toolName: block.name,
    content: [{ type: "text", text: syntheticContentText(input.status, input) }],
    details,
    isError: input.status !== "answered",
    timestamp: Date.now(),
  };
}

function buildAskUserSynthetic(block: ToolCall, route: Route): ToolResultMessage {
  const questionId = questionIdOf(block);
  if (!questionId) {
    return syntheticMessage(block, route, {
      status: "error",
      reason: "вопрос не сохранён; повторите вызов с тем же question_id",
    });
  }
  const stored = findQuestion(route.stateDir, questionId);
  if (!stored) {
    return syntheticMessage(block, route, {
      status: "error",
      reason: "вопрос не сохранён; повторите вызов с тем же question_id",
    });
  }

  const validation = validateAskUser(block.arguments);
  if (!validation.ok) {
    return syntheticMessage(block, route, {
      status: "conflict",
      question: stored,
      reason: "содержимое вызова не совпадает с сохранённым вопросом",
    });
  }
  const key = computeIdempotencyKey(route.workspace, route.task, questionId, validation.value.question);
  if (key !== stored.idempotency_key) {
    return syntheticMessage(block, route, {
      status: "conflict",
      question: stored,
      reason: "содержимое вызова не совпадает с сохранённым вопросом",
    });
  }

  const resolution = readResolution(route.stateDir, questionId);
  if (resolution) {
    if (resolution.kind === "answer") {
      return syntheticMessage(block, route, { status: "answered", question: stored, resolution });
    }
    return syntheticMessage(block, route, { status: "withdrawn", question: stored, resolution });
  }

  return syntheticMessage(block, route, {
    status: "waiting_user",
    question: stored,
    reason: stored.full_notification_text,
  });
}

function buildWithdrawSynthetic(block: ToolCall, route: Route): ToolResultMessage {
  const questionId = questionIdOf(block);
  if (!questionId) {
    return syntheticMessage(block, route, {
      status: "error",
      reason: "отзыв не сохранён; повторите вызов с тем же question_id",
    });
  }
  const resolution = readResolution(route.stateDir, questionId);
  if (!resolution) {
    return syntheticMessage(block, route, {
      status: "error",
      reason: "отзыв не сохранён; повторите вызов с тем же question_id",
    });
  }
  const question = findQuestion(route.stateDir, questionId);
  if (resolution.kind === "answer") {
    return syntheticMessage(block, route, { status: "already_answered", question, resolution });
  }
  return syntheticMessage(block, route, { status: "withdrawn", question, resolution });
}

/** Регистрирует обязательный `context`-хук. */
export function registerContextHook(pi: ExtensionAPI): void {
  pi.on("context", (event, ctx: ExtensionContext) => {
    const route = computeRoute(process.env as Record<string, string | undefined>, {
      cwd: ctx.cwd,
      mode: ctx.mode,
      sessionId: ctx.sessionManager?.getSessionId?.(),
      sessionFile: ctx.sessionManager?.getSessionFile?.(),
    });

    const messages = event.messages;
    const existingResultIds = new Set(
      messages.filter((message) => message.role === "toolResult").map((message) => message.toolCallId),
    );

    const result: AgentMessage[] = [];
    for (const message of messages) {
      result.push(message);
      if (message.role !== "assistant") continue;
      const content = message.content;
      if (!Array.isArray(content)) continue;
      for (const block of content) {
        if (block === null || typeof block !== "object") continue;
        const call = block as ToolCall;
        if (call.type !== "toolCall") continue;
        if (call.name !== "ask_user" && call.name !== "ask_user_withdraw") continue;
        if (existingResultIds.has(call.id)) continue;
        result.push(call.name === "ask_user" ? buildAskUserSynthetic(call, route) : buildWithdrawSynthetic(call, route));
      }
    }

    return { messages: result };
  });
}
