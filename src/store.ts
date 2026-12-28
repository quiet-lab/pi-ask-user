import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { canonicalJson } from "./canonical.js";
import type { Mode } from "./route.js";
import type { AskUserQuestion } from "./schema.js";

/**
 * Хранилище outbox: атомарные файлы claim/вопроса/исхода и переход claim под
 * системным `flock` (util-linux). Файлы никогда не перезаписываются: создание
 * идёт через `link(tmp, target)`, устаревший claim — через `rename`.
 */

export interface QuestionRecord {
  schema: "ask_user/v1";
  type: "waiting_user";
  status: "waiting_user";
  question_id: string;
  workspace: string;
  task: string;
  tab_id?: string;
  pane_id?: string;
  session_id?: string;
  session_file?: string;
  created_by_tool_call_id: string;
  idempotency_key: string;
  created_at: string;
  mode: Mode;
  question: AskUserQuestion;
  full_notification_text: string;
}

export interface Resolution {
  schema: "ask_user/v1";
  type: "resolution";
  kind: "answer" | "withdrawn";
  question_id: string;
  workspace: string;
  task: string;
  idempotency_key: string;
  resolution_id: string;
  answer?: { kind: "option"; option_id: string; label: string } | { kind: "free"; text: string };
  reason?: string;
  source: string;
  submitted_at: string;
}

export type PendingRead =
  | { kind: "absent" }
  | { kind: "unreadable"; message: string }
  | { kind: "present"; record: QuestionRecord };

export type ClaimOutcome =
  | { outcome: "claimed"; record: QuestionRecord; questionFile: string }
  | { outcome: "busy"; pendingQuestionId: string }
  | { outcome: "same_id"; pending: QuestionRecord; questionFile: string }
  | { outcome: "error"; message: string };

export function ensureDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
}

function pendingPath(stateDir: string): string {
  return join(stateDir, "pending.json");
}

function questionPath(stateDir: string, questionId: string): string {
  return join(stateDir, "questions", `${questionId}.json`);
}

function resolutionPath(stateDir: string, questionId: string): string {
  return join(stateDir, "resolutions", `${questionId}.json`);
}

function isQuestionRecord(value: unknown): value is QuestionRecord {
  if (value === null || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return (
    record.schema === "ask_user/v1" &&
    typeof record.question_id === "string" &&
    record.question_id.length > 0 &&
    typeof record.workspace === "string" &&
    typeof record.task === "string" &&
    typeof record.idempotency_key === "string"
  );
}

/** Читает `pending.json`: отсутствует / нечитаем / запись. */
export function readPending(stateDir: string): PendingRead {
  const path = pendingPath(stateDir);
  if (!existsSync(path)) return { kind: "absent" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    return { kind: "unreadable", message: `pending.json не читается: ${(error as Error).message}` };
  }
  if (!isQuestionRecord(parsed)) {
    return { kind: "unreadable", message: "pending.json неполон: нет question_id/workspace/task/idempotency_key" };
  }
  return { kind: "present", record: parsed };
}

/** Читает копию вопроса. */
export function readQuestion(stateDir: string, questionId: string): QuestionRecord | null {
  const path = questionPath(stateDir, questionId);
  if (!existsSync(path)) return null;
  const parsed = JSON.parse(readFileSync(path, "utf8"));
  return isQuestionRecord(parsed) ? parsed : null;
}

/** Читает исход. */
export function readResolution(stateDir: string, questionId: string): Resolution | null {
  const path = resolutionPath(stateDir, questionId);
  if (!existsSync(path)) return null;
  const parsed = JSON.parse(readFileSync(path, "utf8"));
  if (parsed === null || typeof parsed !== "object") return null;
  const record = parsed as Record<string, unknown>;
  if (record.type !== "resolution" || (record.kind !== "answer" && record.kind !== "withdrawn")) {
    return null;
  }
  return parsed as Resolution;
}

/** Атомарно создаёт файл из временного файла того же каталога (без перезаписи). */
export function createFileAtomic(dir: string, name: string, content: string): { created: boolean } {
  ensureDir(dir);
  const tmp = writeTmpFile(dir, content);
  try {
    linkSync(tmp, join(dir, name));
    return { created: true };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      return { created: false };
    }
    throw error;
  } finally {
    tryUnlink(tmp);
  }
}

function writeTmpFile(dir: string, content: string): string {
  ensureDir(dir);
  const tmp = join(dir, `.tmp-${randomBytes(8).toString("hex")}`);
  const fd = openSync(tmp, "wx", 0o600);
  try {
    writeFileSync(fd, content, "utf8");
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  return tmp;
}

function tryUnlink(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    // файл уже отсутствует — не ошибка
  }
}

/** Создаёт копию вопроса жёсткой ссылкой на источник (с откатом на копию). */
function ensureQuestionCopy(stateDir: string, record: QuestionRecord, sourcePath: string): string {
  ensureDir(join(stateDir, "questions"));
  const target = questionPath(stateDir, record.question_id);
  if (existsSync(target)) return target;
  try {
    linkSync(sourcePath, target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
      createFileAtomic(join(stateDir, "questions"), `${record.question_id}.json`, canonicalJson(record));
    }
  }
  return target;
}

/**
 * Переход claim (выполняется под `flock` в отдельном процессе).
 *
 * Решение 10: чтение `pending.json`, сравнение id и содержимого, материализация
 * копии устаревшего вопроса, вынос именно прочитанного claim и `link` нового
 * claim выполняются под замком области маршрутизации.
 */
export function performClaim(stateDir: string, record: QuestionRecord): ClaimOutcome {
  ensureDir(join(stateDir, "questions"));
  ensureDir(join(stateDir, "resolutions"));

  for (let attempt = 0; attempt < 100; attempt += 1) {
    const pending = readPending(stateDir);
    if (pending.kind === "unreadable") {
      return { outcome: "error", message: pending.message };
    }

    if (pending.kind === "absent") {
      const tmp = writeTmpFile(stateDir, canonicalJson(record));
      try {
        linkSync(tmp, pendingPath(stateDir));
      } catch (error) {
        tryUnlink(tmp);
        if ((error as NodeJS.ErrnoException).code === "EEXIST") {
          continue; // проиграна гонка: перечитываем claim под замком
        }
        return { outcome: "error", message: `не удалось занять слот: ${(error as Error).message}` };
      }
      tryUnlink(tmp);
      const questionFile = ensureQuestionCopy(stateDir, record, pendingPath(stateDir));
      return { outcome: "claimed", record, questionFile };
    }

    const current = pending.record;
    if (current.question_id === record.question_id) {
      const questionFile = ensureQuestionCopy(stateDir, current, pendingPath(stateDir));
      return { outcome: "same_id", pending: current, questionFile };
    }

    // Другой id. Если у прежнего вопроса есть исход — claim устарел.
    if (existsSync(resolutionPath(stateDir, current.question_id))) {
      const stale = join(stateDir, `stale-${randomBytes(8).toString("hex")}.json`);
      try {
        renameSync(pendingPath(stateDir), stale);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          continue; // claim уже вынесен другим процессом
        }
        return { outcome: "error", message: `не удалось вынести устаревший claim: ${(error as Error).message}` };
      }
      ensureQuestionCopy(stateDir, current, stale);
      tryUnlink(stale);
      continue; // повторяем захват
    }

    return { outcome: "busy", pendingQuestionId: current.question_id };
  }

  return { outcome: "error", message: "не удалось занять слот: слишком много попыток" };
}

/** Путь к claim-воркеру, собранному рядом с этим модулем. */
function claimWorkerPath(): string {
  return fileURLToPath(new URL("./claim-worker.js", import.meta.url));
}

/**
 * Захват слота под системным `flock` (util-linux).
 *
 * Ожидание освобождения блокирующее (без polling и таймеров): `flock` держит
 * замок до завершения воркера. Ошибка запуска `flock` возвращается до
 * изменения claim-файлов.
 */
export function claimUnderLock(stateDir: string, record: QuestionRecord): ClaimOutcome {
  ensureDir(stateDir);
  const lockPath = join(stateDir, "claim.lock");
  const result = spawnSync("flock", [lockPath, process.execPath, claimWorkerPath(), stateDir], {
    input: JSON.stringify({ record }),
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });

  if (result.error) {
    return { outcome: "error", message: `flock недоступен: ${result.error.message}` };
  }
  if (result.status !== 0) {
    return {
      outcome: "error",
      message: `flock завершился с кодом ${result.status}: ${(result.stderr ?? "").trim()}`,
    };
  }
  try {
    return JSON.parse(result.stdout) as ClaimOutcome;
  } catch {
    return { outcome: "error", message: "claim-воркер вернул нечитаемый результат" };
  }
}
