import { join } from "node:path";
import { canonicalJson, sha256Hex } from "./canonical.js";
import {
  createFileAtomic,
  readPending,
  readQuestion,
  readResolution,
  type QuestionRecord,
  type Resolution,
} from "./store.js";

/**
 * Единый приём ответа и отзыва (решение 16): чистое ядро проверяет маршрут,
 * существование вопроса и полезную нагрузку, атомарно создаёт неизменяемый
 * исход `resolutions/<question_id>.json` и не трогает сессию/ветви.
 *
 * Проекция решения (`decisions/<question_id>.json`) отделена от приёма и
 * выполняется вызывающим процессом для исхода `kind: "answer"` в task-owned
 * режиме.
 */

/** Требование координатору отразить решение (для исхода answer). */
export const REFLECT_REQUIREMENT =
  "Отразите решение в state.md и разделе «Переданные» rules.md при следующей записи этих файлов.";

/** Ответ по умолчанию при отзыве командой без указания причины. */
export const DEFAULT_WITHDRAW_REASON = "Отозван пользователем";

export type AnswerInput =
  | { kind: "option"; optionId: string }
  | { kind: "free"; text: string };

export type AcceptPayload =
  | AnswerInput
  | { kind: "withdraw"; reason: string };

/** Нормализованная полезная нагрузка ответа для файла исхода. */
export type AnswerPayload =
  | { kind: "option"; option_id: string; label: string }
  | { kind: "free"; text: string };

export type AcceptOutcome =
  | { kind: "answered"; resolution: Resolution; question: QuestionRecord }
  | { kind: "already_answered"; resolution: Resolution; question: QuestionRecord }
  | { kind: "withdrawn"; resolution: Resolution; question: QuestionRecord }
  | { kind: "error"; message: string };

export interface DecisionProjection {
  path: string;
  created: boolean;
}

/** Ищет запись вопроса: копия `questions/<id>.json` либо claim с этим id. */
export function findQuestion(stateDir: string, questionId: string): QuestionRecord | null {
  const copy = readQuestion(stateDir, questionId);
  if (copy) return copy;
  const pending = readPending(stateDir);
  if (pending.kind === "present" && pending.record.question_id === questionId) {
    return pending.record;
  }
  return null;
}

/** Проверяет payload ответа: существующий option.id либо непустой текст. */
export function validateAnswerPayload(
  question: QuestionRecord,
  payload: AnswerInput,
): { ok: true; value: AnswerPayload } | { ok: false; error: string } {
  if (payload.kind === "option") {
    const option = question.question.options.find((candidate) => candidate.id === payload.optionId);
    if (!option) {
      return { ok: false, error: `несуществующий вариант «${payload.optionId}»` };
    }
    return { ok: true, value: { kind: "option", option_id: option.id, label: option.label } };
  }
  if (typeof payload.text !== "string" || payload.text.trim().length === 0) {
    return { ok: false, error: "свободный ответ должен быть непустым" };
  }
  return { ok: true, value: { kind: "free", text: payload.text } };
}

function resolutionBase(
  question: QuestionRecord,
  answer: AnswerPayload | undefined,
  reason: string | undefined,
): Record<string, unknown> {
  return {
    schema: "ask_user/v1",
    type: "resolution",
    kind: answer ? "answer" : "withdrawn",
    question_id: question.question_id,
    workspace: question.workspace,
    task: question.task,
    idempotency_key: question.idempotency_key,
    ...(answer ? { answer } : {}),
    ...(reason !== undefined ? { reason } : {}),
  };
}

/**
 * Детерминированный идентификатор исхода: хеш ключа идемпотентности и
 * канонической полезной нагрузки без `source` и `submitted_at` (решение 13).
 */
export function computeResolutionId(
  question: QuestionRecord,
  answer: AnswerPayload | undefined,
  reason: string | undefined,
): string {
  return `res-${sha256Hex(canonicalJson(resolutionBase(question, answer, reason)))}`;
}

/** Собирает запись исхода. */
export function buildResolution(
  question: QuestionRecord,
  source: string,
  answer: AnswerPayload | undefined,
  reason: string | undefined,
  submittedAt: string,
): Resolution {
  const record: Resolution = {
    schema: "ask_user/v1",
    type: "resolution",
    kind: answer ? "answer" : "withdrawn",
    question_id: question.question_id,
    workspace: question.workspace,
    task: question.task,
    idempotency_key: question.idempotency_key,
    resolution_id: computeResolutionId(question, answer, reason),
    source,
    submitted_at: submittedAt,
  };
  if (answer) record.answer = answer;
  if (reason !== undefined) record.reason = reason;
  return record;
}

/**
 * Проверяет существующий исход против сохранённого вопроса (решение 25):
 * маршрутные поля, ключ и содержимое ответа должны совпадать. Возвращает
 * причину отклонения либо `null`, если исход допустим.
 */
export function validateResolutionMatchesQuestion(
  question: QuestionRecord,
  resolution: Resolution,
): string | null {
  if (resolution.question_id !== question.question_id) {
    return "question_id исхода не совпадает с сохранённым вопросом";
  }
  if (resolution.workspace !== question.workspace || resolution.task !== question.task) {
    return "workspace/task исхода не совпадают с сохранённым вопросом";
  }
  if (resolution.idempotency_key !== question.idempotency_key) {
    return "idempotency_key исхода не совпадает с сохранённым вопросом";
  }
  if (resolution.kind === "answer") {
    const answer = resolution.answer;
    if (!answer) {
      return "в исходе-ответе отсутствует answer";
    }
    if (answer.kind === "option") {
      const option = question.question.options.find(
        (candidate) => candidate.id === answer.option_id,
      );
      if (!option) {
        return `несуществующий вариант «${answer.option_id}» в исходе`;
      }
      if (answer.label !== option.label) {
        return "label варианта в исходе не совпадает с сохранённым вопросом";
      }
    } else if (answer.kind === "free") {
      if (typeof answer.text !== "string" || answer.text.trim().length === 0) {
        return "свободный ответ в исходе должен быть непустым";
      }
    } else {
      return "неизвестный вид answer в исходе";
    }
  }
  return null;
}

function existingOutcome(resolution: Resolution, question: QuestionRecord): AcceptOutcome {
  if (resolution.kind === "answer") {
    return { kind: "already_answered", resolution, question };
  }
  return { kind: "withdrawn", resolution, question };
}

/**
 * Атомарно принимает ответ или отзыв.
 *
 * `answered` означает, что файл исхода создан этой операцией; у существующего
 * файла возвращается `already_answered` (ответ) либо `withdrawn` (отзыв).
 */
export function acceptAnswer(
  stateDir: string,
  questionId: string,
  workspace: string,
  task: string,
  source: string,
  payload: AcceptPayload,
): AcceptOutcome {
  const question = findQuestion(stateDir, questionId);
  if (!question) {
    return { kind: "error", message: `вопрос «${questionId}» не найден в outbox` };
  }
  if (question.workspace !== workspace || question.task !== task) {
    return { kind: "error", message: "workspace/task не совпадают с сохранённым вопросом" };
  }

  let answer: AnswerPayload | undefined;
  let reason: string | undefined;
  if (payload.kind === "withdraw") {
    reason = payload.reason;
  } else {
    const validation = validateAnswerPayload(question, payload);
    if (!validation.ok) {
      return { kind: "error", message: validation.error };
    }
    answer = validation.value;
  }

  const existing = readResolution(stateDir, questionId);
  if (existing) {
    return existingOutcome(existing, question);
  }

  const resolution = buildResolution(question, source, answer, reason, new Date().toISOString());
  const created = createFileAtomic(
    join(stateDir, "resolutions"),
    `${questionId}.json`,
    canonicalJson(resolution),
  );
  if (created.created) {
    return { kind: "answered", resolution, question };
  }

  const winner = readResolution(stateDir, questionId);
  if (winner) {
    return existingOutcome(winner, question);
  }
  return { kind: "error", message: "не удалось прочитать исход после гонки" };
}

/**
 * Проецирует ответ в task-owned режиме одним неизменяемым файлом
 * `<task_dir>/decisions/<question_id>.json`. Для отзыва и tool-managed режима
 * файл решения не создаётся (возвращается `null`).
 */
export function projectDecision(
  taskDir: string | undefined,
  resolution: Resolution,
): DecisionProjection | null {
  if (!taskDir || resolution.kind !== "answer" || !resolution.answer) {
    return null;
  }
  const decision = {
    schema: "ask_user/decision/v1",
    question_id: resolution.question_id,
    workspace: resolution.workspace,
    task: resolution.task,
    idempotency_key: resolution.idempotency_key,
    answer_id: resolution.resolution_id,
    answer: resolution.answer,
    source: resolution.source,
    decided_at: new Date().toISOString(),
  };
  const dir = join(taskDir, "decisions");
  const created = createFileAtomic(dir, `${resolution.question_id}.json`, canonicalJson(decision));
  return { path: join(dir, `${resolution.question_id}.json`), created: created.created };
}

/** Краткий текст принятого ответа для вывода. */
export function answerLabel(resolution: Resolution): string {
  if (resolution.kind !== "answer" || !resolution.answer) return "";
  return resolution.answer.kind === "option" ? resolution.answer.label : resolution.answer.text;
}
