import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { sha256Hex } from "./canonical.js";

/**
 * Доверенная маршрутизация: workspace/task/pane/session вычисляются только из
 * окружения и контекста Pi, а не из аргументов модели.
 */

export type Mode = "tui" | "rpc" | "print" | "json";

export interface Route {
  workspace: string;
  task: string;
  /** Канонический `PI_COORDINATOR_TASK_DIR`, если задан. */
  taskDir: string | undefined;
  /** Имя задачи для показа (`PI_COORDINATOR_TASK`), если задано. */
  taskName: string | undefined;
  tabId: string | undefined;
  paneId: string | undefined;
  sessionId: string | undefined;
  sessionFile: string | undefined;
  mode: Mode;
  /** Каталог состояния области маршрутизации. */
  stateDir: string;
}

export interface RouteInputs {
  cwd: string;
  mode: Mode;
  /** Явный workspace нагрузки (для `herdr:blocked:restore`) вместо env. */
  workspace?: string;
  sessionId?: string;
  sessionFile?: string;
}

export interface RouteEnv {
  PI_ASK_USER_STATE_DIR?: string;
  PI_COORDINATOR_TASK_DIR?: string;
  PI_COORDINATOR_TASK?: string;
  HERDR_WORKSPACE_ID?: string;
  HERDR_TAB_ID?: string;
  HERDR_PANE_ID?: string;
}

/** Канонический путь: realpath, с откатом на resolve для ещё не созданных путей. */
export function canonicalPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/** Вычисляет каталог состояния по приоритету (решение 11). */
export function computeStateDir(
  env: RouteEnv,
  workspace: string,
  cwd: string,
  taskDir: string | undefined,
): string {
  if (env.PI_ASK_USER_STATE_DIR) {
    return canonicalPath(env.PI_ASK_USER_STATE_DIR);
  }
  if (taskDir) {
    return join(taskDir, "ask-user");
  }
  const hash = sha256Hex(`${workspace}\n${cwd}`);
  return join(homedir(), ".local", "state", "pi-ask-user", hash);
}

/** Вычисляет маршрут из доверенного окружения и контекста Pi. */
export function computeRoute(env: RouteEnv, inputs: RouteInputs): Route {
  const cwd = canonicalPath(inputs.cwd);
  const workspace = inputs.workspace ?? env.HERDR_WORKSPACE_ID ?? cwd;
  const taskDir = env.PI_COORDINATOR_TASK_DIR ? canonicalPath(env.PI_COORDINATOR_TASK_DIR) : undefined;
  const task = taskDir ?? `tool-managed:${cwd}`;
  const stateDir = computeStateDir(env, workspace, cwd, taskDir);
  return {
    workspace,
    task,
    taskDir,
    taskName: env.PI_COORDINATOR_TASK,
    tabId: env.HERDR_TAB_ID,
    paneId: env.HERDR_PANE_ID,
    sessionId: inputs.sessionId,
    sessionFile: inputs.sessionFile,
    mode: inputs.mode,
    stateDir,
  };
}
