/**
 * Запуск собранного CLI и команд Pi с файлами состояния как внешним
 * контрактом, плюс разбор напечатанной shell-команды.
 *
 * Проверки запускают `node <dist-файл> ...` как отдельный процесс и читают
 * только файлы состояния и stdout/stderr; внутренние модули пакета не
 * импортируются.
 */

import { spawnSync } from "node:child_process";

/**
 * Запускает Node-скрипт с аргументами и возвращает код/вывод.
 *
 * @param {string} scriptPath Путь к собранному JS.
 * @param {string[]} args Аргументы CLI.
 * @param {object} [options] `{ cwd, env, input }`.
 */
export function runNodeCli(scriptPath, args = [], options = {}) {
  const result = spawnSync(process.execPath, [scriptPath, ...args], {
    cwd: options.cwd,
    env: { ...process.env, ...(options.env ?? {}) },
    input: options.input,
    encoding: "utf8",
    timeout: options.timeout ?? 30_000,
  });
  return {
    status: result.status,
    signal: result.signal,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    error: result.error,
  };
}

/**
 * Разбирает напечатанную shell-команду на аргументы с учётом одинарных
 * кавычек и последовательности `'\''`. Используется для проверки того, что
 * каждое значение команды адресного ответа доходит целиком (A-05).
 *
 * @param {string} command Строка команды.
 * @returns {string[]} Разобранные аргументы без самой программы.
 */
export function parseShellCommand(command) {
  const tokens = [];
  let current = "";
  let inSingle = false;
  let i = 0;
  while (i < command.length) {
    const char = command[i];
    if (inSingle) {
      if (char === "'") {
        // Проверяем экранирование `'\''` (закрыть, экранированная кавычка, открыть).
        if (command.startsWith("'\\''", i)) {
          current += "'";
          i += 4;
          continue;
        }
        inSingle = false;
        i += 1;
        continue;
      }
      current += char;
      i += 1;
      continue;
    }
    if (char === "'") {
      inSingle = true;
      i += 1;
      continue;
    }
    if (char === " " || char === "\t" || char === "\n") {
      if (current !== "") {
        tokens.push(current);
        current = "";
      }
      i += 1;
      continue;
    }
    current += char;
    i += 1;
  }
  if (current !== "") tokens.push(current);
  return tokens;
}
