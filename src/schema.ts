import { Type, type TSchema } from "typebox";

/**
 * Схемы и содержательная валидация аргументов инструментов пакета.
 *
 * Схема объявляет контракт для Pi (включая `additionalProperties: false`),
 * а `validateAskUser` повторяет содержательные проверки в `execute()`, потому
 * что TypeBox-рефайнменты и coercion не заменяют понятную диагностику и не
 * выполняются двойником Extension API напрямую.
 */

/** Ограничение идентификаторов вопроса и варианта: непусто, ≤128, `[A-Za-z0-9._:-]`. */
const ID_PATTERN = /^[A-Za-z0-9._:-]+$/;
const MAX_ID_LENGTH = 128;

/** Допустимые ключи запроса `ask_user`. */
export const ASK_USER_KEYS = [
  "question_id",
  "topic",
  "step",
  "context",
  "docs",
  "question",
  "options",
] as const;

/** Маршрутные поля, которые модель не имеет права передавать. */
const ROUTE_KEYS = [
  "workspace",
  "task",
  "statePath",
  "rulesPath",
  "owner",
  "tab_id",
  "pane_id",
  "session_id",
  "session_file",
] as const;

export interface AskUserOption {
  id: string;
  label: string;
  consequence: string;
  recommended: boolean;
}

export interface AskUserQuestion {
  topic: string;
  step: string;
  context: string;
  docs: string;
  question: string;
  options: AskUserOption[];
  freeAnswer: true;
}

export interface ValidatedAskUser {
  question_id: string;
  question: AskUserQuestion;
}

/** Схема аргументов `ask_user_withdraw`. */
export const AskUserWithdrawParamsSchema = Type.Object(
  {
    question_id: Type.String(),
    reason: Type.String(),
  },
  { additionalProperties: false },
);

export interface ValidatedWithdraw {
  question_id: string;
  reason: string;
}

/** Содержательная валидация аргументов `ask_user_withdraw`. */
export function validateWithdraw(
  params: unknown,
): { ok: true; value: ValidatedWithdraw } | { ok: false; error: string } {
  if (params === null || typeof params !== "object" || Array.isArray(params)) {
    return { ok: false, error: "аргументы должны быть объектом" };
  }
  const record = params as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (key !== "question_id" && key !== "reason") {
      return { ok: false, error: `неизвестный ключ «${key}»` };
    }
  }
  const idError = validateQuestionId(record.question_id, "question_id");
  if (idError) return { ok: false, error: idError };
  if (typeof record.reason !== "string" || record.reason.trim().length === 0) {
    return { ok: false, error: "reason должен быть непустой строкой" };
  }
  return {
    ok: true,
    value: { question_id: record.question_id as string, reason: record.reason as string },
  };
}

/** Схема аргументов `ask_user`. */
export const AskUserParamsSchema = Type.Object(
  {
    question_id: Type.String(),
    topic: Type.String(),
    step: Type.String(),
    context: Type.String(),
    docs: Type.String(),
    question: Type.String(),
    options: Type.Array(
      Type.Object({
        id: Type.String(),
        label: Type.String(),
        consequence: Type.String(),
        recommended: Type.Optional(Type.Boolean()),
      }),
      { minItems: 2, maxItems: 4 },
    ),
  },
  { additionalProperties: false },
);

/** Проверка `question_id`/`option.id` (общая для ask_user и ask_user_withdraw). */
export function validateQuestionId(id: unknown, field: string): string | null {
  if (typeof id !== "string" || id.length === 0) {
    return `${field} должен быть непустой строкой`;
  }
  if (id.length > MAX_ID_LENGTH) {
    return `${field} длиннее ${MAX_ID_LENGTH} символов`;
  }
  if (!ID_PATTERN.test(id)) {
    return `${field} содержит символы вне [A-Za-z0-9._:-]`;
  }
  return null;
}

/** Проверка непустой содержательной строки. */
function requireNonEmpty(value: unknown, field: string): string | null {
  if (typeof value !== "string" || value.length === 0) {
    return `${field} должен быть непустой строкой`;
  }
  return null;
}

/** Содержательная валидация аргументов `ask_user` до создания вопроса. */
export function validateAskUser(params: unknown): { ok: true; value: ValidatedAskUser } | { ok: false; error: string } {
  if (params === null || typeof params !== "object" || Array.isArray(params)) {
    return { ok: false, error: "аргументы должны быть объектом" };
  }
  const record = params as Record<string, unknown>;

  for (const key of Object.keys(record)) {
    if (!(ASK_USER_KEYS as readonly string[]).includes(key)) {
      if ((ROUTE_KEYS as readonly string[]).includes(key)) {
        return { ok: false, error: `маршрутное поле «${key}» не принимается аргументом` };
      }
      return { ok: false, error: `неизвестный ключ «${key}»` };
    }
  }

  const idError = validateQuestionId(record.question_id, "question_id");
  if (idError) return { ok: false, error: idError };

  for (const field of ["topic", "step", "context", "docs", "question"] as const) {
    const fieldError = requireNonEmpty(record[field], field);
    if (fieldError) return { ok: false, error: fieldError };
  }

  const docs = record.docs as string;
  if (!docs.includes("По документам")) {
    return { ok: false, error: "поле docs должно содержать строку «По документам»" };
  }

  const options = record.options;
  if (!Array.isArray(options) || options.length < 2 || options.length > 4) {
    return { ok: false, error: "нужно от двух до четырёх вариантов" };
  }

  const normalized: AskUserOption[] = [];
  const seenIds = new Set<string>();
  for (let index = 0; index < options.length; index += 1) {
    const option = options[index];
    if (option === null || typeof option !== "object" || Array.isArray(option)) {
      return { ok: false, error: `вариант ${index + 1} должен быть объектом` };
    }
    const optionRecord = option as Record<string, unknown>;
    for (const key of Object.keys(optionRecord)) {
      if (!["id", "label", "consequence", "recommended"].includes(key)) {
        return { ok: false, error: `вариант ${index + 1}: неизвестный ключ «${key}»` };
      }
    }
    const optionIdError = validateQuestionId(optionRecord.id, `option.id (вариант ${index + 1})`);
    if (optionIdError) return { ok: false, error: optionIdError };
    const id = optionRecord.id as string;
    if (seenIds.has(id)) {
      return { ok: false, error: `option.id «${id}» повторяется в вопросе` };
    }
    seenIds.add(id);

    const labelError = requireNonEmpty(optionRecord.label, `label (вариант ${index + 1})`);
    if (labelError) return { ok: false, error: labelError };
    const consequenceError = requireNonEmpty(optionRecord.consequence, `consequence (вариант ${index + 1})`);
    if (consequenceError) return { ok: false, error: consequenceError };

    const recommended = optionRecord.recommended === true;
    if (index === 0 && !recommended) {
      return { ok: false, error: "первый вариант должен быть рекомендованным" };
    }
    if (index > 0 && recommended) {
      return { ok: false, error: "рекомендованным может быть только первый вариант" };
    }

    normalized.push({
      id,
      label: optionRecord.label as string,
      consequence: optionRecord.consequence as string,
      recommended,
    });
  }

  return {
    ok: true,
    value: {
      question_id: record.question_id as string,
      question: {
        topic: record.topic as string,
        step: record.step as string,
        context: record.context as string,
        docs: record.docs as string,
        question: record.question as string,
        options: normalized,
        freeAnswer: true,
      },
    },
  };
}

/** Схема результата инструмента (структура `structuredContent`). */
export function buildOutputSchema(): TSchema {
  const mode = Type.Union([
    Type.Literal("tui"),
    Type.Literal("rpc"),
    Type.Literal("print"),
    Type.Literal("json"),
  ]);
  const status = Type.Union([
    Type.Literal("waiting_user"),
    Type.Literal("answered"),
    Type.Literal("already_answered"),
    Type.Literal("busy"),
    Type.Literal("conflict"),
    Type.Literal("aborted"),
    Type.Literal("withdrawn"),
    Type.Literal("error"),
  ]);
  return Type.Object({
    status,
    workspace: Type.String(),
    task: Type.String(),
    mode,
    question_id: Type.Optional(Type.String()),
    idempotency_key: Type.Optional(Type.String()),
    question_file: Type.Optional(Type.String()),
    resolution_file: Type.Optional(Type.String()),
    question: Type.Optional(
      Type.Object({
        topic: Type.String(),
        step: Type.String(),
        context: Type.String(),
        docs: Type.String(),
        question: Type.String(),
        options: Type.Array(
          Type.Object({
            id: Type.String(),
            label: Type.String(),
            consequence: Type.String(),
            recommended: Type.Boolean(),
          }),
        ),
        freeAnswer: Type.Boolean(),
      }),
    ),
    answer: Type.Optional(Type.Any()),
    answer_id: Type.Optional(Type.String()),
    pending_question_id: Type.Optional(Type.String()),
  });
}
