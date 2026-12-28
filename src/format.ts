import { join } from "node:path";
import type { AgentToolResult } from "@earendil-works/pi-coding-agent";
import type { JsonObject, JsonValue } from "@earendil-works/pi-ai";
import type { Route } from "./route.js";
import type { Resolution, QuestionRecord } from "./store.js";
import type { AskUserQuestion } from "./schema.js";
import { REFLECT_REQUIREMENT } from "./accept.js";

/**
 * Полный текст уведомления, безопасная команда адресного ответа и
 * структурированный результат инструмента.
 */

export type ResultStatus =
  | "waiting_user"
  | "answered"
  | "already_answered"
  | "busy"
  | "conflict"
  | "aborted"
  | "withdrawn"
  | "error";

export type RespondPayload =
  | { kind: "option"; optionId: string }
  | { kind: "free"; text: string }
  | { kind: "withdraw"; reason: string };

/** Подсказка свободного ответа (демонстрирует пробел и одинарную кавычку). */
const FREE_TEXT_HINT = "Свободный ответ (например: 'да' или 'нет')";
const WITHDRAW_HINT = "причина отзыва";

/** Заключает значение в одинарные кавычки с заменой `'` на `'\\''`. */
export function shellQuote(value: string): string {
  return `'${value.split("'").join(`'\\''`)}'`;
}

/** Собирает команду адресного ответа (`<package>/dist/respond.js`). */
export function buildRespondCommand(
  route: Route,
  questionId: string,
  payload: RespondPayload,
  packageDir: string,
): string {
  const respondPath = join(packageDir, "dist", "respond.js");
  const args = ["node", shellQuote(respondPath)];
  if (route.taskDir) {
    args.push("--task-dir", shellQuote(route.taskDir));
  } else {
    args.push("--state-dir", shellQuote(route.stateDir));
  }
  args.push("--workspace", shellQuote(route.workspace));
  args.push("--task", shellQuote(route.task));
  args.push("--question-id", shellQuote(questionId));
  if (payload.kind === "option") {
    args.push("--option", shellQuote(payload.optionId));
  } else if (payload.kind === "free") {
    args.push("--text", shellQuote(payload.text));
  } else {
    args.push("--withdraw", shellQuote(payload.reason));
  }
  return args.join(" ");
}

/** Строки команд адресного ответа для всех способов ответа. */
export function buildRespondCommandLines(
  route: Route,
  question: AskUserQuestion,
  questionId: string,
  packageDir: string,
): string[] {
  const lines = question.options.map((option) =>
    buildRespondCommand(route, questionId, { kind: "option", optionId: option.id }, packageDir),
  );
  lines.push(buildRespondCommand(route, questionId, { kind: "free", text: FREE_TEXT_HINT }, packageDir));
  lines.push(buildRespondCommand(route, questionId, { kind: "withdraw", reason: WITHDRAW_HINT }, packageDir));
  return lines;
}

/** Полный текст уведомления (решение 6): все поля + команды адресного ответа. */
export function buildFullNotificationText(
  route: Route,
  question: AskUserQuestion,
  questionId: string,
  commandLines: string[],
): string {
  const lines: string[] = [];
  lines.push("Вопрос к пользователю");
  lines.push(`workspace: ${route.workspace}`);
  lines.push(`task: ${route.taskName ?? route.task}`);
  if (route.tabId) lines.push(`tab_id: ${route.tabId}`);
  if (route.paneId) lines.push(`pane_id: ${route.paneId}`);
  lines.push(`question_id: ${questionId}`);
  lines.push("");
  lines.push(`Тема: ${question.topic}`);
  lines.push(`Шаг: ${question.step}`);
  lines.push(`Контекст:\n${question.context}`);
  lines.push("");
  lines.push(`По документам:\n${question.docs}`);
  lines.push("");
  lines.push(`Вопрос: ${question.question}`);
  lines.push("");
  lines.push("Варианты:");
  question.options.forEach((option, index) => {
    lines.push(
      `${index + 1}. ${option.label} — ${option.consequence}${option.recommended ? " (рекомендуется)" : ""}`,
    );
  });
  lines.push("");
  lines.push("Свободный ответ доступен.");
  lines.push("");
  lines.push("Команда адресного ответа:");
  for (const command of commandLines) lines.push(command);
  return lines.join("\n");
}

function questionFile(route: Route, questionId: string): string {
  return join(route.stateDir, "questions", `${questionId}.json`);
}

function resolutionFile(route: Route, questionId: string): string {
  return join(route.stateDir, "resolutions", `${questionId}.json`);
}

function answerText(resolution: Resolution | null | undefined): string {
  if (!resolution || resolution.kind !== "answer" || !resolution.answer) return "";
  if (resolution.answer.kind === "option") return resolution.answer.label;
  return resolution.answer.text;
}

export interface BuildResultInput {
  status: ResultStatus;
  route: Route;
  question?: QuestionRecord | null;
  resolution?: Resolution | null;
  pendingQuestionId?: string;
  reason?: string;
  terminate?: boolean;
  /** Для waiting_user — полный текст уведомления из сохранённого вопроса. */
  fullText?: string;
}

/** Структура `structuredContent`/`details` по контракту решений 9 и X-01…X-03. */
export function buildStructuredContent(input: BuildResultInput): JsonObject {
  const { status, route, question, resolution, pendingQuestionId } = input;

  const structured: JsonObject = {
    status,
    workspace: route.workspace,
    task: route.task,
    mode: route.mode,
  };

  if (question) {
    structured.question_id = question.question_id;
    structured.idempotency_key = question.idempotency_key;
    structured.question_file = questionFile(route, question.question_id);
    structured.resolution_file = resolutionFile(route, question.question_id);
    structured.question = question.question as unknown as JsonValue;
  }

  if ((status === "answered" || status === "already_answered") && resolution?.kind === "answer") {
    structured.answer = resolution.answer as unknown as JsonValue;
    structured.answer_id = resolution.resolution_id;
  }

  if (status === "busy" && pendingQuestionId) {
    structured.pending_question_id = pendingQuestionId;
  }

  return structured;
}

/** Строит структурированный результат по контракту решений 9 и X-01…X-03. */
export function buildToolResult(input: BuildResultInput): AgentToolResult {
  const { status, terminate } = input;

  const structured = buildStructuredContent(input);
  const isError = !(status === "waiting_user" || status === "answered");
  const content = buildContentText(input);
  const details: JsonObject = { ...structured };

  return {
    content: [{ type: "text", text: content }],
    details,
    structuredContent: structured,
    isError,
    ...(terminate ? { terminate: true } : {}),
  };
}

function buildContentText(input: BuildResultInput): string {
  const { status, route, question, resolution, pendingQuestionId, reason, fullText } = input;
  switch (status) {
    case "waiting_user": {
      const questionPath = question ? questionFile(route, question.question_id) : "";
      const text = fullText ?? question?.full_notification_text ?? "";
      return questionPath ? `${text}\n\nФайл вопроса: ${questionPath}` : text;
    }
    case "answered":
    case "already_answered":
      return `Принятый ответ: ${answerText(resolution)}\n\n${REFLECT_REQUIREMENT}`;
    case "busy":
      return `В области маршрутизации уже ожидает вопрос ${pendingQuestionId ?? ""}`;
    case "conflict":
      return reason ?? "question_id уже связан с другим содержимым";
    case "aborted":
      return "Вызов прерван без ответа";
    case "withdrawn":
      return resolution?.reason ? `Вопрос отозван: ${resolution.reason}` : "Вопрос отозван";
    case "error":
      return reason ?? "Ошибка выполнения";
  }
}
