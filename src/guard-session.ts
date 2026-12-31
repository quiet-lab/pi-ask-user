import { randomUUID } from "node:crypto";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { HerdrBlockedController } from "./herdr.js";
import {
  computeGuardId,
  computeScopeKey,
  createInputGuardClient,
  InputGuardError,
  type GuardReleaseResult,
  type GuardStatusResult,
  type InputGuardClient,
} from "./input-guard.js";
import type { InteractiveController } from "./interactive.js";
import { computeRoute, type Route } from "./route.js";
import { readPending, readResolution, type QuestionRecord, type Resolution } from "./store.js";

export type ProtectionMode = "protected" | "unprotected" | "unconfirmed";

interface PendingRelease {
  route: Route;
  guardId: string;
  questionToken: string | null;
  reconcileTried: boolean;
  staleChecked: boolean;
}

/**
 * Исход попытки снятия guard:
 * - `released` — гейт действительно открыт/запись снята (успех сервера или S1);
 * - `pending` — запись сохранена до следующей волны `turn_start`/`agent_end`;
 * - `rejected` — терминальный отказ без повтора (S2/S4-нерешён/S5, отклонённый
 *   сервером `release`, неповторяемая ошибка);
 * - `invalidated` — попытка прошлого поколения сессии, RPC не отправлялся.
 */
type ReleaseOutcome = "released" | "pending" | "rejected" | "invalidated";

interface FinalizeArgs {
  herdr: HerdrBlockedController;
  controller: InteractiveController;
  route: Route;
  question: QuestionRecord;
  resolution: Resolution;
  hadActiveExecute: boolean;
  sendContinuation: () => void;
}

export interface GuardSessionController {
  readonly inputGuard: InputGuardClient;
  readonly sessionEpoch: number;
  newQuestionToken(questionId: string): string;
  isCurrentQuestionToken(questionId: string, questionToken: string): boolean;
  confirmAcquire(questionId: string): void;
  setProtectionMode(questionId: string, mode: ProtectionMode): void;
  /**
   * Актуальный режим защиты вопроса по состоянию guard-сессии (единственный
   * источник истины для индикации): `undefined` — режим ещё не подтверждён
   * сервером либо снят вместе с поколением сессии.
   */
  getProtectionMode(questionId: string): ProtectionMode | undefined;
  onProtectionModeChange(
    listener: (questionId: string, mode: ProtectionMode | undefined) => void,
  ): void;
  finalizeResolvedQuestion(args: FinalizeArgs): boolean;
  releaseQuestionGuardBestEffort(route: Route, questionId: string, questionToken?: string | null): Promise<void>;
  releaseFailOpen(route: Route, questionId: string, questionToken: string): Promise<boolean>;
}

function routeFromContext(ctx: ExtensionContext): Route {
  return computeRoute(process.env as Record<string, string | undefined>, {
    cwd: ctx.cwd,
    mode: ctx.mode,
    sessionId: ctx.sessionManager?.getSessionId?.(),
    sessionFile: ctx.sessionManager?.getSessionFile?.(),
  });
}

function errorCode(error: unknown): string {
  return error instanceof InputGuardError
    ? error.code
    : typeof (error as { code?: unknown })?.code === "string"
      ? String((error as { code: string }).code)
      : "";
}

function isRetryableReleaseError(error: unknown): boolean {
  const code = errorCode(error);
  return (
    code === "input_guard_rpc_timeout" ||
    code === "input_guard_connection_closed" ||
    code === "input_guard_connection_error" ||
    code === "input_guard_persistence_error" ||
    code === "ECONNREFUSED" ||
    code === "ECONNRESET" ||
    code === "ENOENT" ||
    code === "EPIPE" ||
    code === "ETIMEDOUT"
  );
}

function releaseSucceeded(result: GuardReleaseResult): boolean {
  return result.released === true || result.already_released === true || result.state === "released";
}

/**
 * Общее состояние guard одного экземпляра расширения. Все RPC остаются
 * best-effort и никогда не блокируют durable-проекцию или возврат tool result.
 */
export function createGuardSessionController(pi: ExtensionAPI): GuardSessionController {
  const inputGuard = createInputGuardClient();
  const pendingReleases = new Map<string, PendingRelease>();
  const questionTokens = new Map<string, string>();
  const finalizedResolutions = new Set<string>();
  const protectionModes = new Map<string, ProtectionMode>();
  const protectionListeners = new Set<
    (questionId: string, mode: ProtectionMode | undefined) => void
  >();
  // Фоновые fail-open попытки: `question_id → токен попытки`. Нужны, чтобы
  // индикация «изоляция не подтверждена» перешла в «без изоляции Herdr» и после
  // успешного повтора волной `turn_start`/`agent_end` (§6.3.3 п. 2, шаг 3).
  const failOpenAttempts = new Map<string, string>();
  let sessionEpoch = 0;
  // Поколение отложенных release: инвалидируется на `session_shutdown` и на
  // `session_start`, чтобы поздний отказ RPC прошлого поколения не вернул
  // запись в `pendingReleases` после инвалидации.
  let releaseGeneration = 0;

  function guardIdFor(route: Route): string {
    return computeGuardId(route.paneId ?? inputGuard.paneId ?? "", computeScopeKey(route.stateDir));
  }

  function notifyProtectionMode(questionId: string, mode: ProtectionMode | undefined): void {
    for (const listener of protectionListeners) listener(questionId, mode);
  }

  function setProtectionMode(questionId: string, mode: ProtectionMode): void {
    protectionModes.set(questionId, mode);
    notifyProtectionMode(questionId, mode);
  }

  /**
   * Снятие режимов защиты вместе с поколением сессии: устаревшее «защищено
   * Herdr» прошлого поколения не должно дожить до нового `session_start` —
   * индикация перерисовывается без суффикса до подтверждения новым acquire.
   */
  function clearProtectionModes(): void {
    const questionIds = [...protectionModes.keys()];
    protectionModes.clear();
    for (const questionId of questionIds) notifyProtectionMode(questionId, undefined);
  }

  function removePending(questionId: string, questionToken: string | null | undefined): void {
    const pending = pendingReleases.get(questionId);
    if (!pending) return;
    if (questionToken === undefined || pending.questionToken === questionToken) {
      pendingReleases.delete(questionId);
    }
  }

  function savePending(
    route: Route,
    questionId: string,
    guardId: string,
    questionToken: string | null,
    previous?: PendingRelease,
    epoch = sessionEpoch,
    generation = releaseGeneration,
  ): PendingRelease {
    const existing = pendingReleases.get(questionId);
    // Поздний отказ старого RPC не перезаписывает запись новой попытки.
    if (existing && existing.questionToken !== questionToken) return existing;
    const entry: PendingRelease = {
      route,
      guardId,
      questionToken,
      reconcileTried: previous?.reconcileTried ?? existing?.reconcileTried ?? false,
      staleChecked: previous?.staleChecked ?? existing?.staleChecked ?? false,
    };
    // Отказ RPC, начатого в прошлом поколении сессии, не сохраняется:
    // `session_start` уже инвалидировал отложенные release этого поколения.
    if (epoch !== sessionEpoch || generation !== releaseGeneration) return entry;
    // Поздний отказ уже отправленного `release` устаревшей попытки не создаёт
    // запись после того, как выдан токен новой попытки (B3): повтор всё равно
    // был бы отвергнут сервером по per-attempt токену.
    const currentToken = questionTokens.get(questionId);
    if (questionToken !== null && currentToken !== undefined && currentToken !== questionToken) {
      return entry;
    }
    pendingReleases.set(questionId, entry);
    return entry;
  }

  function isPendingAttempt(questionId: string, questionToken: string | null): boolean {
    return pendingReleases.get(questionId)?.questionToken === questionToken;
  }

  /**
   * Успешное снятие guard: если это была фоновая fail-open попытка с ещё
   * актуальным токеном, индикация переходит в «без изоляции Herdr».
   */
  function noteReleased(questionId: string, questionToken: string | null): void {
    const token = failOpenAttempts.get(questionId);
    if (token === undefined || questionToken === null || token !== questionToken) return;
    if (questionTokens.get(questionId) !== token) return;
    failOpenAttempts.delete(questionId);
    setProtectionMode(questionId, "unprotected");
  }

  async function readStatus(paneId: string): Promise<GuardStatusResult | null> {
    try {
      return await inputGuard.status({ pane_id: paneId });
    } catch {
      return null;
    }
  }

  async function releaseAfterStatus(
    route: Route,
    questionId: string,
    releaseGuardId: string,
    releaseToken: string | null,
    prior?: PendingRelease,
    epoch = sessionEpoch,
    generation = releaseGeneration,
  ): Promise<ReleaseOutcome> {
    const paneId = route.paneId ?? inputGuard.paneId;
    if (!paneId) return "invalidated";
    const status = await readStatus(paneId);
    if (!status) {
      // S6: следующая lifecycle-волна повторит и release, и сверку.
      const entry = savePending(route, questionId, releaseGuardId, releaseToken, prior, epoch, generation);
      entry.staleChecked = true;
      return "pending";
    }
    const guard = status.guard;
    if (!guard || !guard.active_questions.includes(questionId)) {
      // S1: цель уже достигнута.
      removePending(questionId, releaseToken);
      return "released";
    }
    const ownScope = computeScopeKey(route.stateDir);
    if (guard.scope_key !== ownScope || guard.guard_id !== releaseGuardId) {
      // S2: запись принадлежит другой области.
      removePending(questionId, releaseToken);
      return "rejected";
    }
    if (guard.state === "suspended_dead_owner") {
      // S3: единственный reconcile_stale на волну, без question_token.
      const entry = savePending(route, questionId, guard.guard_id, releaseToken, prior, epoch, generation);
      if (entry.reconcileTried) return "pending";
      entry.reconcileTried = true;
      try {
        const result = await inputGuard.release({
          pane_id: paneId,
          question_id: questionId,
          guard_id: guard.guard_id,
          owner_pid: process.pid,
          reconcile_stale: true,
        });
        if (releaseSucceeded(result)) {
          removePending(questionId, releaseToken);
          noteReleased(questionId, releaseToken);
          return "released";
        }
        return "pending";
      } catch (error) {
        if (!isRetryableReleaseError(error)) {
          removePending(questionId, releaseToken);
          return "rejected";
        }
        return "pending";
      }
    }
    if (guard.owner_pid !== process.pid) {
      // S5: живой чужой владелец не трогается.
      removePending(questionId, releaseToken);
      return "rejected";
    }

    // S4: владелец текущий. Tokenless-release допустим только после durable
    // resolution; fail-open неразрешённого вопроса завершается терминально.
    if (readResolution(route.stateDir, questionId) === null) {
      removePending(questionId, releaseToken);
      return "rejected";
    }
    const entry = savePending(route, questionId, guard.guard_id, null, prior, epoch, generation);
    entry.staleChecked = true;
    try {
      const result = await inputGuard.release({
        pane_id: paneId,
        question_id: questionId,
        guard_id: guard.guard_id,
        owner_pid: process.pid,
      });
      if (releaseSucceeded(result)) {
        removePending(questionId, null);
        removePending(questionId, releaseToken);
        noteReleased(questionId, releaseToken);
        return "released";
      }
      return "pending";
    } catch (error) {
      if (errorCode(error) === "input_guard_stale") {
        removePending(questionId, null);
        removePending(questionId, releaseToken);
        pi.events.emit("ask_user:guard_release_stale", { question_id: questionId });
        return "rejected";
      }
      if (!isRetryableReleaseError(error)) {
        removePending(questionId, null);
        return "rejected";
      }
      return "pending";
    }
  }

  async function executeRelease(
    route: Route,
    questionId: string,
    questionToken: string | null,
    guardId = guardIdFor(route),
  ): Promise<ReleaseOutcome> {
    const paneId = route.paneId ?? inputGuard.paneId;
    // Guard существует только в режиме `tui`: в rpc/print/json пакет не
    // открывает ни одного сетевого подключения ([M-09-7], §12.1 п. 8).
    if (route.mode !== "tui" || !paneId || !inputGuard.available) return "invalidated";
    const epoch = sessionEpoch;
    const generation = releaseGeneration;
    let immediateRetries = 0;
    while (true) {
      // Попытка прошлого поколения сессии не отправляет новых release.
      if (epoch !== sessionEpoch || generation !== releaseGeneration) return "invalidated";
      try {
        const result = await inputGuard.release({
          pane_id: paneId,
          question_id: questionId,
          guard_id: guardId,
          owner_pid: process.pid,
          ...(questionToken !== null ? { question_token: questionToken } : {}),
        });
        if (releaseSucceeded(result)) {
          removePending(questionId, questionToken);
          noteReleased(questionId, questionToken);
          return "released";
        }
        savePending(route, questionId, guardId, questionToken, undefined, epoch, generation);
        return "pending";
      } catch (error) {
        const code = errorCode(error);
        if (code === "input_guard_stale" || code === "input_guard_owner_alive") {
          const previous = pendingReleases.get(questionId);
          if (previous?.staleChecked) return "pending";
          return await releaseAfterStatus(route, questionId, guardId, questionToken, previous, epoch, generation);
        }
        if (!isRetryableReleaseError(error)) {
          removePending(questionId, questionToken);
          return "rejected";
        }
        savePending(route, questionId, guardId, questionToken, undefined, epoch, generation);
        if (immediateRetries >= 2 || !isPendingAttempt(questionId, questionToken)) return "pending";
        immediateRetries += 1;
        // Перед каждым повтором проверяем, что B3 не удалил запись.
      }
    }
  }

  function flushPendingReleases(): void {
    for (const [questionId, entry] of [...pendingReleases]) {
      if (pendingReleases.get(questionId) !== entry) continue;
      entry.reconcileTried = false;
      entry.staleChecked = false;
      void executeRelease(entry.route, questionId, entry.questionToken, entry.guardId).catch(() => {});
    }
  }

  async function releaseForReconcile(
    route: Route,
    questionId: string,
    statusGuard: NonNullable<GuardStatusResult["guard"]>,
    epoch = sessionEpoch,
    generation = releaseGeneration,
  ): Promise<void> {
    const paneId = route.paneId ?? inputGuard.paneId;
    if (!paneId) return;
    // R3: живой чужой владелец не трогается, запись не создаётся.
    if (statusGuard.state === "active" && statusGuard.owner_pid !== process.pid) return;
    const reconcileStale = statusGuard.state === "suspended_dead_owner";
    const token = reconcileStale ? null : (questionTokens.get(questionId) ?? null);
    const ownScope = computeScopeKey(route.stateDir);
    const keepForNextWave = (guardId: string): void => {
      // §6.3.3 п. 8: неотменённые разрешённые вопросы снимаются фоновым остатком
      // и следующей волной `turn_start`/`agent_end` (правила S1–S6).
      savePending(route, questionId, guardId, token, undefined, epoch, generation);
    };
    try {
      const result = await inputGuard.release({
        pane_id: paneId,
        question_id: questionId,
        guard_id: statusGuard.guard_id,
        owner_pid: process.pid,
        ...(reconcileStale ? { reconcile_stale: true } : {}),
        ...(token !== null ? { question_token: token } : {}),
      });
      if (releaseSucceeded(result)) removePending(questionId, token);
      else keepForNextWave(statusGuard.guard_id);
      return;
    } catch (error) {
      const code = errorCode(error);
      if (code !== "input_guard_owner_alive" && code !== "input_guard_stale") {
        // Сетевая/таймаут/`input_guard_persistence_error` ошибка — запись
        // сохраняется до следующей волны; неповторяемая — терминальна.
        if (isRetryableReleaseError(error)) keepForNextWave(statusGuard.guard_id);
        else removePending(questionId, token);
        return;
      }
    }
    // C-B3: после первой ошибки делается ровно одна новая сверка владельца.
    const fresh = await readStatus(paneId);
    if (!fresh) {
      // S6: `status` недоступен — запись сохраняется до следующей волны.
      keepForNextWave(statusGuard.guard_id);
      return;
    }
    const guard = fresh.guard;
    // S1 (вопроса уже нет) и S2 (чужая область) — терминально, без повторов.
    if (!guard || guard.scope_key !== ownScope) return;
    if (!guard.active_questions.includes(questionId)) return;
    // S5: живой чужой владелец не трогается.
    if (guard.state === "active" && guard.owner_pid !== process.pid) return;
    try {
      const result = await inputGuard.release({
        pane_id: paneId,
        question_id: questionId,
        guard_id: guard.guard_id,
        owner_pid: process.pid,
        ...(guard.state === "suspended_dead_owner" ? { reconcile_stale: true } : {}),
      });
      if (releaseSucceeded(result)) removePending(questionId, token);
      else keepForNextWave(guard.guard_id);
    } catch (error) {
      if (isRetryableReleaseError(error)) keepForNextWave(guard.guard_id);
      else removePending(questionId, token);
    }
  }

  async function reconcileOnSessionStart(route: Route): Promise<void> {
    const unresolvedQuestionIds = new Set<string>();
    const pending = readPending(route.stateDir);
    if (pending.kind === "present" && readResolution(route.stateDir, pending.record.question_id) === null) {
      unresolvedQuestionIds.add(pending.record.question_id);
    }
    let protectedCount = 0;
    try {
      const paneId = route.paneId ?? inputGuard.paneId;
      if (route.mode === "tui" && inputGuard.available && paneId) {
        // Бюджет ≤ 2 с (§6.3.3 п. 8) включает и сам `status`.
        const startedAt = Date.now();
        const epoch = sessionEpoch;
        const generation = releaseGeneration;
        const status = await readStatus(paneId);
        const guard = status?.guard;
        const ownGuard = guard?.scope_key === computeScopeKey(route.stateDir) ? guard : null;
        // Чужую область не трогаем. При отсутствии guard release-проход пуст,
        // но acquire нерешённых всё равно обязателен.
        if (!guard || ownGuard) {
          const releaseQueue = ownGuard
            ? ownGuard.active_questions.filter((qid) => !unresolvedQuestionIds.has(qid))
            : [];
          const acquireQueue = [...unresolvedQuestionIds];
          let releaseIndex = 0;
          let acquireIndex = 0;
          let delegated = false;

          // Фоновый остаток защищён поколением: после `session_shutdown`/
          // `session_start` он не отправляет ни одного RPC прошлого поколения
          // (§6.3.3 п. 7–8).
          const staleGeneration = (): boolean =>
            epoch !== sessionEpoch || generation !== releaseGeneration;

          const runRest = async (): Promise<void> => {
            while (ownGuard && releaseIndex < releaseQueue.length) {
              if (staleGeneration()) return;
              await releaseForReconcile(
                route,
                releaseQueue[releaseIndex++],
                ownGuard,
                epoch,
                generation,
              );
            }
            while (acquireIndex < acquireQueue.length) {
              if (staleGeneration()) return;
              const questionId = acquireQueue[acquireIndex++];
              const questionToken = randomUUID();
              questionTokens.set(questionId, questionToken);
              try {
                const result = await inputGuard.acquire({
                  pane_id: paneId,
                  scope_key: computeScopeKey(route.stateDir),
                  question_id: questionId,
                  guard_id: guardIdFor(route),
                  owner_pid: process.pid,
                  question_token: questionToken,
                });
                if (staleGeneration()) return;
                if (result.state === "active" && !result.already_released) {
                  pendingReleases.delete(questionId);
                  if (result.barrier_confirmed) setProtectionMode(questionId, "protected");
                }
              } catch {
                // Фасад восстановления повторит acquire перед монтированием.
              }
            }
          };

          while (ownGuard && releaseIndex < releaseQueue.length) {
            await releaseForReconcile(route, releaseQueue[releaseIndex++], ownGuard, epoch, generation);
            if (Date.now() - startedAt > 2000) {
              delegated = true;
              break;
            }
          }
          while (!delegated && acquireIndex < acquireQueue.length) {
            const questionId = acquireQueue[acquireIndex++];
            const questionToken = randomUUID();
            questionTokens.set(questionId, questionToken);
            try {
              const result = await inputGuard.acquire({
                pane_id: paneId,
                scope_key: computeScopeKey(route.stateDir),
                question_id: questionId,
                guard_id: guardIdFor(route),
                owner_pid: process.pid,
                question_token: questionToken,
              });
              if (result.state === "active" && !result.already_released) {
                pendingReleases.delete(questionId);
                if (result.barrier_confirmed) {
                  protectedCount += 1;
                  setProtectionMode(questionId, "protected");
                }
              }
            } catch {
              // Старый/недоступный Herdr оставляет обычный fail-open путь.
            }
            if (Date.now() - startedAt > 2000) {
              delegated = true;
            }
          }
          if (delegated) void runRest().catch(() => {});
        }
      }
    } finally {
      pi.events.emit("herdr:ask_user_protection_ready", {
        active: unresolvedQuestionIds.size > 0,
        protected: protectedCount > 0,
      });
    }
  }

  // Регистрация выполняется до recovery: Pi ожидает async session_start, поэтому
  // восстановление overlay начинается только после двух проходов reconcile.
  pi.on("session_start", async (_event, ctx) => {
    releaseGeneration += 1;
    pendingReleases.clear();
    questionTokens.clear();
    failOpenAttempts.clear();
    clearProtectionModes();
    await reconcileOnSessionStart(routeFromContext(ctx));
  });

  pi.on("session_shutdown", (event, ctx) => {
    sessionEpoch += 1;
    releaseGeneration += 1;
    pendingReleases.clear();
    questionTokens.clear();
    failOpenAttempts.clear();
    clearProtectionModes();
    const route = routeFromContext(ctx);
    const paneId = route.paneId ?? inputGuard.paneId;
    if (route.mode !== "tui" || !inputGuard.available || !paneId) return;
    void inputGuard.detach({
      pane_id: paneId,
      guard_id: guardIdFor(route),
      reason: event.reason === "quit" ? "process_exit" : "session_teardown",
      owner_pid: process.pid,
    }).catch(() => {});
  });

  pi.on("turn_start", flushPendingReleases);
  pi.on("agent_end", flushPendingReleases);

  return {
    inputGuard,
    get sessionEpoch() {
      return sessionEpoch;
    },
    newQuestionToken(questionId) {
      const questionToken = randomUUID();
      questionTokens.set(questionId, questionToken);
      return questionToken;
    },
    isCurrentQuestionToken(questionId, questionToken) {
      return questionTokens.get(questionId) === questionToken;
    },
    confirmAcquire(questionId) {
      pendingReleases.delete(questionId);
    },
    setProtectionMode,
    getProtectionMode(questionId) {
      return protectionModes.get(questionId);
    },
    onProtectionModeChange(listener) {
      protectionListeners.add(listener);
    },
    finalizeResolvedQuestion({
      herdr,
      controller,
      route,
      question,
      resolution,
      hadActiveExecute,
      sendContinuation,
    }) {
      if (finalizedResolutions.has(resolution.resolution_id)) return false;
      finalizedResolutions.add(resolution.resolution_id);
      // Разрешённый вопрос больше не защищён: устаревший режим не должен
      // попасть в индикацию при повторном показе того же `question_id`.
      protectionModes.delete(question.question_id);
      failOpenAttempts.delete(question.question_id);
      controller.closeQuestion(question.question_id);
      herdr.onQuestionResolved(question.question_id, route.mode, hadActiveExecute, sendContinuation);
      void executeRelease(
        route,
        question.question_id,
        questionTokens.get(question.question_id) ?? null,
      ).catch(() => {});
      return true;
    },
    releaseQuestionGuardBestEffort(route, questionId, questionToken) {
      return executeRelease(route, questionId, questionToken === undefined ? (questionTokens.get(questionId) ?? null) : questionToken).then(() => {});
    },
    async releaseFailOpen(route, questionId, questionToken) {
      const paneId = route.paneId ?? inputGuard.paneId;
      if (!paneId || !inputGuard.available) return false;
      // Успех означает «гейт действительно открыт / запись снята»: отклонённый
      // сервером `release` (в том числе терминальные S2/S4-нерешён/S5) успехом
      // не считается. Повтор волной `turn_start`/`agent_end` переведёт индикацию
      // через `noteReleased`.
      failOpenAttempts.set(questionId, questionToken);
      const outcome = await executeRelease(route, questionId, questionToken);
      return outcome === "released";
    },
  };
}
