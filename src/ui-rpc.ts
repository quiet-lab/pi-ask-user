import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AcceptPayload } from "./accept.js";
import type { AskUserQuestion } from "./schema.js";
import type { QuestionRecord } from "./store.js";

/**
 * RPC-режим вопроса (M-04, M-05): только штатные `select` и `input` с
 * `signal` и `blockedKind: "question"`, без `timeout`, `custom()` и `editor()`.
 *
 * Строка варианта — `"<n>. <label> — <consequence>"`, пункт свободного ответа —
 * собственная уникальная строка. Возвращённая строка сопоставляется точным
 * совпадением; уникальность строк проверяет `execute()` до показа диалога.
 */

export type RpcOutcome =
  | { kind: "answer"; payload: AcceptPayload }
  | { kind: "aborted" }
  | { kind: "error"; message: string };

/** Уникальная строка пункта свободного ответа в RPC. */
export const FREE_ANSWER_OPTION = "Свободный ответ";

/** Строки вариантов с порядковым номером (решение 23). */
export function buildRpcOptionStrings(question: AskUserQuestion): string[] {
  return question.options.map(
    (option, index) => `${index + 1}. ${option.label} — ${option.consequence}`,
  );
}

/** Проверяет уникальность строк вариантов и пункта свободного ответа. */
export function checkRpcOptionStringsUnique(question: AskUserQuestion): string | null {
  const seen = new Set<string>();
  for (const value of [...buildRpcOptionStrings(question), FREE_ANSWER_OPTION]) {
    if (seen.has(value)) {
      return `строка варианта «${value}» не уникальна`;
    }
    seen.add(value);
  }
  return null;
}

/** Показывает штатные RPC-диалоги и возвращает ответ/abort/ошибку. */
export async function runRpcQuestion(
  ctx: ExtensionContext,
  question: QuestionRecord,
  signal: AbortSignal | undefined,
): Promise<RpcOutcome> {
  const optionStrings = buildRpcOptionStrings(question.question);
  const title = question.full_notification_text;

  const chosen = await ctx.ui.select(title, [...optionStrings, FREE_ANSWER_OPTION], {
    signal,
    blockedKind: "question",
  });
  if (chosen === undefined) {
    return { kind: "aborted" };
  }

  if (chosen === FREE_ANSWER_OPTION) {
    for (;;) {
      const text = await ctx.ui.input("Свободный ответ", "Введите непустой текст ответа", {
        signal,
        blockedKind: "question",
      });
      if (text === undefined) {
        return { kind: "aborted" };
      }
      if (text.trim().length > 0) {
        return { kind: "answer", payload: { kind: "free", text } };
      }
      // Пустой свободный ввод не принимается (M-04-2): повторяем запрос.
    }
  }

  const index = optionStrings.indexOf(chosen);
  if (index === -1) {
    return { kind: "error", message: "выбранная строка не соответствует варианту вопроса" };
  }
  return {
    kind: "answer",
    payload: { kind: "option", optionId: question.question.options[index].id },
  };
}
