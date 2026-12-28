/**
 * Машиночитаемая карта соответствия сценариев спецификации внешним
 * интерфейсам проверки.
 *
 * Читает `spec.md` дельты, извлекает требования и сценарии (157) и
 * сопоставляет каждое требование внешним интерфейсам по таблице из
 * `design.md`. Сценарии с пометкой «Живая приёмка» помечаются и исключаются
 * из набора внешних проверок.
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

/**
 * Интерфейс внешней проверки:
 * - tool      — вызов инструмента через двойник Extension API;
 * - cli       — запуск собранного CLI/команд;
 * - files     — файлы состояния как внешний контракт;
 * - tui       — двойник TUI с буфером и клавиатурой;
 * - rpc       — двойник RPC extension_ui_request/response;
 * - session   — двойник сессии (ветви, JSONL, lifecycle, context);
 * - herdr     — двойники сокета Herdr, HookAuthority, уведомлений и буфера;
 * - manifest  — проверка манифеста/документации без pi и settings.json;
 * - parallel  — параллельные процессы одной области маршрутизации;
 * - clock     — двойники часов (отсутствие ожидания по таймерам);
 * - live      — живая приёмка (не входит в фальшивый набор).
 */
export const INTERFACES = [
  "tool",
  "cli",
  "files",
  "tui",
  "rpc",
  "session",
  "herdr",
  "manifest",
  "parallel",
  "clock",
  "live",
];

/** Соответствие требования → внешние интерфейсы проверки (из design.md). */
export const REQUIREMENT_INTERFACES = {
  "Q-01": ["tool"],
  "Q-02": ["tool"],
  "R-01": ["tool", "cli"],
  "R-02": ["tool", "cli", "files"],
  "R-03": ["tool", "cli", "files"],
  "R-04": ["tool", "cli", "files"],
  "R-05": ["cli", "parallel", "files"],
  "R-06": ["tool", "cli", "tui", "files"],
  "R-07": ["tool", "session"],
  "A-01": ["tool", "tui", "cli", "files"],
  "A-02": ["session", "tool"],
  "A-03": ["tool", "cli", "files"],
  "A-04": ["cli", "files", "herdr"],
  "A-05": ["tool", "cli"],
  "A-06": ["tool", "cli", "files"],
  "A-07": ["tool", "tui", "cli", "files"],
  "A-08": ["tool", "cli", "files"],
  "M-01": ["tui"],
  "M-02": ["tui", "tool"],
  "M-03": ["tui", "session"],
  "M-04": ["rpc", "tool"],
  "M-05": ["rpc", "tool"],
  "M-06": ["tool"],
  "M-07": ["tool"],
  "S-01": ["session", "tool", "files"],
  "S-02": ["session", "tool", "tui"],
  "S-03": ["session", "herdr", "tui"],
  "S-04": ["session", "tui", "herdr"],
  "S-05": ["session", "tool"],
  "S-06": ["session", "tool"],
  "S-07": ["session"],
  "S-08": ["session", "files"],
  "S-09": ["session"],
  "S-10": ["session", "files"],
  "S-11": ["session", "files"],
  "H-01": ["herdr", "tool", "tui"],
  "H-02": ["herdr", "tool"],
  "H-03": ["herdr", "tool", "session"],
  "H-04": ["herdr", "session"],
  "H-05": ["herdr", "tool"],
  "H-06": ["herdr"],
  "H-07": ["herdr"],
  "H-08": ["herdr"],
  "H-09": ["herdr"],
  "I-01": ["manifest"],
  "I-02": ["manifest"],
  "I-03": ["live"],
  "I-04": ["manifest"],
  "I-05": ["manifest"],
  "I-06": ["live"],
  "X-01": ["tool"],
  "X-02": ["tool"],
  "X-03": ["tool", "session"],
  "X-04": ["tool", "session", "clock"],
  "X-05": ["tool", "tui", "rpc", "session", "herdr", "manifest", "cli", "files", "clock"],
};

/** Переопределения интерфейсов для отдельных сценариев. */
export const SCENARIO_INTERFACE_OVERRIDES = {
  "I-05-1": ["live"],
  "I-05-2": ["manifest"],
  "X-05-7": ["tool", "tui", "rpc", "session", "herdr", "manifest", "cli", "files", "clock"],
};

const REQUIREMENT_RE = /^### Requirement:\s+\[([^\]]+)\]\s*(.*)$/;
const SCENARIO_RE = /^#### Scenario:\s+\[([^\]]+)\]\s*(.*)$/;
const LIVE_MARK = "Живая приёмка";

/**
 * Строит карту сценариев из текста спецификации.
 *
 * @param {string} specText Текст `spec.md`.
 * @returns {object} Карта с требованиями и сценариями.
 */
export function buildScenarioMap(specText) {
  const requirements = [];
  const scenarios = [];
  let currentRequirement = null;

  for (const line of specText.split("\n")) {
    const requirementMatch = line.match(REQUIREMENT_RE);
    if (requirementMatch) {
      currentRequirement = {
        id: requirementMatch[1],
        title: requirementMatch[2].trim(),
        interfaces: REQUIREMENT_INTERFACES[requirementMatch[1]] ?? [],
      };
      requirements.push(currentRequirement);
      continue;
    }
    const scenarioMatch = line.match(SCENARIO_RE);
    if (scenarioMatch) {
      const id = scenarioMatch[1];
      const title = scenarioMatch[2].trim();
      const live = title.includes(LIVE_MARK);
      const requirementId = id.replace(/-\d+$/, "");
      const interfaces =
        SCENARIO_INTERFACE_OVERRIDES[id] ??
        REQUIREMENT_INTERFACES[requirementId] ??
        [];
      scenarios.push({
        id,
        requirementId,
        title,
        live,
        interfaces,
      });
    }
  }
  return { requirements, scenarios };
}

/** Считает сводку по карте. */
export function summarize(map) {
  const byInterface = {};
  for (const name of INTERFACES) byInterface[name] = 0;
  let liveCount = 0;
  for (const scenario of map.scenarios) {
    if (scenario.live) liveCount += 1;
    for (const name of scenario.interfaces) {
      byInterface[name] = (byInterface[name] ?? 0) + 1;
    }
  }
  return {
    total: map.scenarios.length,
    live: liveCount,
    nonLive: map.scenarios.length - liveCount,
    byInterface,
  };
}

/** Проверяет карту на полноту и согласованность. Возвращает список ошибок. */
export function validateMap(map) {
  const errors = [];
  if (map.scenarios.length !== 157) {
    errors.push(`ожидалось 157 сценариев, получено ${map.scenarios.length}`);
  }
  const ids = new Set();
  for (const scenario of map.scenarios) {
    if (ids.has(scenario.id)) errors.push(`дубликат сценария ${scenario.id}`);
    ids.add(scenario.id);
    if (!scenario.requirementId) errors.push(`сценарий ${scenario.id} без требования`);
    for (const name of scenario.interfaces) {
      if (!INTERFACES.includes(name)) {
        errors.push(`сценарий ${scenario.id}: неизвестный интерфейс ${name}`);
      }
    }
  }
  for (const requirement of map.requirements) {
    if (!requirement.interfaces || requirement.interfaces.length === 0) {
      errors.push(`требование ${requirement.id} без интерфейсов проверки`);
    }
  }
  return errors;
}

/** Читает спецификацию дельты с диска. */
export function readSpec(root) {
  return readFileSync(
    resolve(root, "openspec/changes/pi-ask-user-dialog/specs/pi-ask-user/spec.md"),
    "utf8",
  );
}

/** Текстовый отчёт о соответствии сценариев внешним проверкам. */
export function renderReport(map) {
  const summary = summarize(map);
  const lines = [];
  lines.push(`Всего сценариев: ${summary.total}`);
  lines.push(`Живая приёмка (исключены): ${summary.live}`);
  lines.push(`Внешние проверки (фальшивый набор + манифест): ${summary.nonLive}`);
  lines.push("");
  lines.push("Интерфейсы внешних проверок:");
  for (const name of INTERFACES) {
    lines.push(`  ${name}: ${summary.byInterface[name]}`);
  }
  return lines.join("\n");
}

/**
 * CLI: `node scenario-map.mjs <корень> <выходной-json>`.
 */
export function main() {
  const root = process.argv[2] ?? process.cwd();
  const outPath = process.argv[3];
  const map = buildScenarioMap(readSpec(root));
  const errors = validateMap(map);
  if (errors.length > 0) {
    console.error("Ошибки карты сценариев:");
    for (const error of errors) console.error(`- ${error}`);
    process.exitCode = 1;
    return;
  }
  const output = {
    generatedFrom: "openspec/changes/pi-ask-user-dialog/specs/pi-ask-user/spec.md",
    summary: summarize(map),
    requirements: map.requirements,
    scenarios: map.scenarios,
  };
  if (outPath) {
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, JSON.stringify(output, null, 2), "utf8");
    console.log(`Карта сценариев записана в ${outPath}`);
  } else {
    console.log(renderReport(map));
  }
}

if (process.argv[1] && import.meta.url === new URL(`file://${resolve(process.argv[1])}`).href) {
  await main();
}
