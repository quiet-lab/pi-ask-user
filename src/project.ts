import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { answerLabel } from "./accept.js";
import type { Route } from "./route.js";
import type { QuestionRecord, Resolution } from "./store.js";

/**
 * Custom entries сессии и сообщение доставки ответа (решения 15, 28).
 *
 * Записи `ask_user.question`/`ask_user.answer`/`ask_user.withdrawn` пишет
 * только живой процесс Pi этой задачи и только в ветвь с вопросом.
 */

/** Данные custom entry `ask_user.question`. */
export function questionEntryData(route: Route, record: QuestionRecord): Record<string, unknown> {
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

/** Данные custom entry `ask_user.answer`. */
export function answerEntryData(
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

/** Данные custom entry `ask_user.withdrawn`. */
export function withdrawnEntryData(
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

/** Сообщение доставки ответа без активного `execute()` (решение 28). */
export function deliverAnswerMessage(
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
