/**
 * Сбор покрытия по исходникам `src/` с отображением на `dist/`.
 *
 * Используется штатный инструмент покрытия тестов Node.js с включёнными
 * source maps: V8 собирает покрытие по собранному `dist/index.js`, а source
 * map относит его к `src/index.ts`. Сгенерированный код `dist/` не
 * учитывается отдельно, поэтому двойного учёта нет.
 */

import { spawnSync } from "node:child_process";

/**
 * Полный набор поведенческих прогонов для сбора покрытия: package-проверки
 * манифеста и все фальшивые наборы (`tui`, `rpc`, `print`, `json`, восстановление,
 * Herdr, CLI, файлы состояния). Покрытие объединяется по всем режимам в одном
 * прогоне раннера и относится к `src/` через source maps.
 */
export const DEFAULT_COVERAGE_PATTERNS = ["tests/package.test.mjs", "tests/harness/fake/"];

/**
 * Исключения покрытия: тесты и зависимости не входят в отчёт; собранный `dist/`
 * отображается на `src/` через source maps и отдельно не учитывается.
 */
export const COVERAGE_EXCLUDES = ["tests/**", "node_modules/**"];

/** Разбирает текстовую таблицу покрытия Node.js в структуру. */
export function parseCoverageTable(text) {
  const report = { files: [], totals: null };
  let currentDir = null;
  for (const rawLine of text.split("\n")) {
    const line = rawLine.trim();
    if (!line.startsWith("ℹ")) continue;
    if (line.includes("---")) continue;
    const body = line.slice(1).trim();
    const cells = body.split("|").map((cell) => cell.trim());
    if (cells.length < 4) continue;
    const [name, lineCell, branchCell, funcsCell, uncoveredCell] = cells;
    if (name === "all files") {
      report.totals = {
        line: Number(lineCell),
        branch: Number(branchCell),
        funcs: Number(funcsCell),
      };
      continue;
    }
    if (name === "file") continue; // строка-заголовок таблицы
    if (!lineCell.includes(".")) {
      // Строка каталога (числовых значений нет).
      currentDir = name;
      continue;
    }
    report.files.push({
      dir: currentDir ?? "",
      file: name,
      line: Number(lineCell),
      branch: Number(branchCell),
      funcs: Number(funcsCell),
      uncovered: (uncoveredCell ?? "").trim(),
    });
  }
  return report;
}

/**
 * Запускает тесты с покрытием и возвращает отчёт.
 *
 * @param {object} options
 * @param {string[]} options.testPatterns Файлы/каталоги тестов.
 * @param {string} [options.cwd] Рабочий каталог (корень пакета).
 * @returns {{ok: boolean, status: number|null, stdout: string, stderr: string, report: object}}
 */
export function runCoverage({ testPatterns, cwd } = {}) {
  // Дочерний процесс не должен наследовать контекст тестового раннера
  // (`NODE_TEST_CONTEXT`), иначе его вывод покрытия уходит в служебный канал,
  // а не в stdout.
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  // Помечаем дочерний прогон, чтобы тест сбора покрытия не запускал рекурсивно
  // сам себя (он сам входит в `tests/harness/fake/`).
  env.PI_COVERAGE_CHILD = "1";
  const patterns = testPatterns ?? DEFAULT_COVERAGE_PATTERNS;
  const args = [
    "--enable-source-maps",
    "--experimental-test-coverage",
  ];
  for (const exclude of COVERAGE_EXCLUDES) {
    args.push(`--test-coverage-exclude=${exclude}`);
  }
  args.push("--test", ...patterns);
  const result = spawnSync(
    process.execPath,
    args,
    {
      cwd,
      env,
      encoding: "utf8",
      timeout: 120_000,
      maxBuffer: 16 * 1024 * 1024,
    },
  );
  const stdout = result.stdout ?? "";
  const report = parseCoverageTable(stdout);
  return {
    ok: result.status === 0,
    status: result.status,
    stdout,
    stderr: result.stderr ?? "",
    report,
  };
}

/**
 * Проверяет, что отчёт покрытия относит собранный код к `src/`, не учитывает
 * `dist/` отдельно (нет двойного учёта) и не включает служебные файлы тестов.
 */
export function assertNoDoubleCounting(report) {
  const srcFiles = report.files.filter((f) => f.dir === "src");
  const distFiles = report.files.filter((f) => f.dir === "dist");
  const testFiles = report.files.filter((f) => f.dir.startsWith("tests"));
  return {
    ok: srcFiles.length > 0 && distFiles.length === 0 && testFiles.length === 0,
    srcFiles: srcFiles.map((f) => f.file),
    distFiles: distFiles.map((f) => f.file),
    testFiles: testFiles.map((f) => `${f.dir}/${f.file}`),
  };
}
