import { createHash, randomUUID } from "node:crypto";
import net from "node:net";
import path from "node:path";

/** Единственные RPC Herdr, которые разрешено вызывать пакету. */
export const INPUT_GUARD_METHODS: ReadonlySet<string> = new Set([
  "pane.input_guard.acquire",
  "pane.input_guard.adopt",
  "pane.input_guard.release",
  "pane.input_guard.detach",
  "pane.input_guard.status",
]);

const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_SCOPE_HEX = 32;
const MAX_GUARD_HEX = 48;

export class InputGuardError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "InputGuardError";
    this.code = code;
  }
}

export interface GuardMutationParams {
  pane_id: string;
  scope_key: string;
  question_id: string;
  guard_id: string;
  owner_pid: number;
  question_token?: string;
}

export interface GuardAcquireResult {
  guard_id: string;
  epoch: number;
  state: "active" | "released";
  already_released: boolean;
  adopted?: boolean;
  barrier_confirmed: boolean;
  question_token?: string;
}

export interface GuardAdoptResult extends GuardAcquireResult {
  already_released: false;
  adopted: boolean;
}

export interface GuardReleaseParams {
  pane_id: string;
  question_id?: string | null;
  guard_id?: string;
  owner_pid: number;
  reconcile_stale?: boolean;
  question_token?: string;
}

export interface GuardReleaseResult {
  released: boolean;
  guard_still_active?: boolean;
  state: "active" | "suspended_dead_owner" | "released";
  guard_id?: string;
  already_released?: boolean;
}

export interface GuardDetachParams {
  pane_id: string;
  guard_id?: string;
  reason: "session_teardown" | "process_exit";
  owner_pid?: number;
}

export interface GuardDetachResult {
  state: string;
  closed_gate: boolean;
}

export interface GuardSummary {
  active_questions: string[];
  scope_key: string;
  guard_id: string;
  epoch: number;
  state: "active" | "suspended_dead_owner";
  owner_pid: number;
  owner_start_time: number;
}

export interface GuardStatusResult {
  supported: boolean;
  state_version: number;
  guard: GuardSummary | null;
  outbox_queued_count: number;
  structured_consumer: boolean;
}

export interface InputGuardClient {
  readonly available: boolean;
  readonly paneId: string | null;
  acquire(params: GuardMutationParams): Promise<GuardAcquireResult>;
  adopt(params: GuardMutationParams): Promise<GuardAdoptResult>;
  release(params: GuardReleaseParams): Promise<GuardReleaseResult>;
  detach(params: GuardDetachParams): Promise<GuardDetachResult>;
  status(params: { pane_id: string }): Promise<GuardStatusResult>;
}

/** Проверяет условие включения без создания сетевого соединения. */
export function isInputGuardAvailable(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.HERDR_ENV === "1" && !!env.HERDR_SOCKET_PATH && !!env.HERDR_PANE_ID;
}

/** Формирует endpoint Unix socket или Windows named pipe. */
export function computeInputGuardSocketEndpoint(
  socketPath: string | undefined,
  platform: NodeJS.Platform | string = process.platform,
): string | undefined {
  return platform === "win32" && socketPath ? `\\\\.\\pipe\\${socketPath}` : socketPath;
}

/** Общий детерминированный идентификатор guard для панели и области. */
export function computeGuardId(paneId: string, scopeKey: string): string {
  return "g-" + createHash("sha256").update(`${paneId}\0${scopeKey}`).digest("hex").slice(0, MAX_GUARD_HEX);
}

/** Стабильная область guard, вычисленная из маршрутного stateDir. */
export function computeScopeKey(stateDir: string): string {
  return "s-" + createHash("sha256").update(path.resolve(stateDir)).digest("hex").slice(0, MAX_SCOPE_HEX);
}

function rpcTimeout(method: string): number {
  return method === "pane.input_guard.acquire" || method === "pane.input_guard.adopt" ? 350 : 250;
}

/**
 * Выполняет один RPC на отдельном соединении. Все завершения проходят через
 * `settle`, поэтому ответ, ошибка, EOF и socket timeout разрешают Promise один раз.
 */
function callInputGuard(
  method: string,
  params: Record<string, unknown>,
  socketEndpoint: string,
): Promise<unknown> {
  if (!INPUT_GUARD_METHODS.has(method)) {
    return Promise.reject(new InputGuardError("input_guard_method_not_allowed", `RPC запрещён: ${method}`));
  }

  // Публичный release не имеет force: даже нетипизированный вызов не сможет
  // случайно отправить этот ключ на сервер.
  const wireParams =
    method === "pane.input_guard.release"
      ? Object.fromEntries(Object.entries(params).filter(([key]) => key !== "force"))
      : params;
  const requestId = randomUUID();
  const request = JSON.stringify({ id: requestId, method, params: wireParams }) + "\n";

  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ path: socketEndpoint });
    let settled = false;
    let received = Buffer.alloc(0);

    const settle = (error?: Error, result?: unknown): void => {
      if (settled) return;
      settled = true;
      socket.destroy();
      if (error) reject(error);
      else resolve(result);
    };

    socket.setTimeout(rpcTimeout(method));
    socket.on("connect", () => {
      if (settled) return;
      try {
        socket.write(request);
      } catch (error) {
        settle(error as Error);
      }
    });
    socket.on("data", (chunk: Buffer) => {
      if (settled) return;
      received = Buffer.concat([received, chunk]);
      if (received.length > MAX_RESPONSE_BYTES) {
        settle(new InputGuardError("input_guard_response_too_large", "Ответ Herdr превышает 4 МиБ"));
        return;
      }

      while (!settled) {
        const newline = received.indexOf(0x0a);
        if (newline < 0) return;
        const line = received.subarray(0, newline).toString("utf8");
        received = received.subarray(newline + 1);

        let response: unknown;
        try {
          response = JSON.parse(line);
        } catch (error) {
          settle(new InputGuardError("input_guard_invalid_response", `Некорректный JSON Herdr: ${(error as Error).message}`));
          return;
        }
        if (response === null || typeof response !== "object") {
          settle(new InputGuardError("input_guard_invalid_response", "Ответ Herdr не является объектом"));
          return;
        }
        const record = response as Record<string, unknown>;
        // Чужой кадр не завершает вызов: в том же chunk может быть наш ответ.
        if (record.id !== requestId) continue;

        if (record.error !== undefined && record.error !== null) {
          const remote = record.error as { code?: unknown; message?: unknown };
          settle(
            new InputGuardError(
              typeof remote.code === "string" ? remote.code : "input_guard_remote_error",
              typeof remote.message === "string" ? remote.message : "Herdr вернул ошибку",
            ),
          );
          return;
        }
        if (Object.hasOwn(record, "result")) {
          settle(undefined, record.result);
          return;
        }
        settle(new InputGuardError("input_guard_invalid_response", "Ответ Herdr не содержит result/error"));
      }
    });
    socket.on("end", () => {
      settle(new InputGuardError("input_guard_connection_closed", "Herdr закрыл соединение до полного ответа"));
    });
    socket.on("timeout", () => {
      settle(new InputGuardError("input_guard_rpc_timeout", `Таймаут RPC ${method}`));
    });
    socket.on("error", (error: NodeJS.ErrnoException) => {
      settle(
        new InputGuardError(
          typeof error.code === "string" ? error.code : "input_guard_connection_error",
          error.message,
        ),
      );
    });
  });
}

/** Создаёт stateless-клиент; при недоступном окружении сокет не открывается. */
export function createInputGuardClient(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform | string = process.platform,
): InputGuardClient {
  const available = isInputGuardAvailable(env);
  const paneId = env.HERDR_PANE_ID || null;
  const socketPath = env.HERDR_SOCKET_PATH;
  const socketEndpoint = computeInputGuardSocketEndpoint(socketPath, platform);

  const call = <T>(method: string, params: object): Promise<T> => {
    if (!available || !socketEndpoint) {
      return Promise.reject(new InputGuardError("input_guard_unavailable", "Herdr input guard недоступен"));
    }
    return callInputGuard(method, params as Record<string, unknown>, socketEndpoint) as Promise<T>;
  };

  return {
    available,
    paneId,
    acquire: (params) => call("pane.input_guard.acquire", params),
    adopt: (params) => call("pane.input_guard.adopt", params),
    release: (params) => call("pane.input_guard.release", params),
    detach: (params) => call("pane.input_guard.detach", params),
    status: (params) => call("pane.input_guard.status", params),
  };
}
