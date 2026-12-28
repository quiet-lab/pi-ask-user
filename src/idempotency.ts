import { canonicalJson, sha256Hex } from "./canonical.js";
import type { AskUserQuestion } from "./schema.js";

/**
 * Ключ идемпотентности вопроса (решение 7): хеш канонического запроса и
 * доверенного маршрута. Используется и при создании вопроса, и при
 * сопоставлении оборванного вызова в `context`-хуке.
 */
export function computeIdempotencyKey(
  workspace: string,
  task: string,
  questionId: string,
  question: AskUserQuestion,
): string {
  const canonical = canonicalJson({
    schema: "ask_user/v1",
    workspace,
    task,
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
