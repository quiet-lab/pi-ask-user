/**
 * Фальшивый набор оснастки: машиночитаемая карта соответствия 157 сценариев
 * спецификации внешним интерфейсам проверки.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import {
  attachChecks,
  buildScenarioMap,
  collectTestNames,
  readSpec,
  summarize,
  validateChecks,
  validateMap,
} from "../drivers/scenario-map.mjs";
import { ROOT } from "../drivers/paths.mjs";

test("карта сценариев извлекает 157 сценариев и 8 живых приёмок", () => {
  const map = buildScenarioMap(readSpec(ROOT));
  const errors = validateMap(map);
  assert.deepEqual(errors, [], errors.join("; "));

  const summary = summarize(map);
  assert.equal(summary.total, 157);
  assert.equal(summary.live, 8);
  assert.equal(summary.nonLive, 149);
});

test("каждый неживой сценарий имеет внешний интерфейс проверки", () => {
  const map = buildScenarioMap(readSpec(ROOT));
  const missing = map.scenarios.filter((s) => !s.live && s.interfaces.length === 0);
  assert.deepEqual(missing.map((s) => s.id), []);
});

test("зафиксированный tests/scenarios.json согласован со спецификацией", () => {
  const map = buildScenarioMap(readSpec(ROOT));
  const stored = JSON.parse(readFileSync(resolve(ROOT, "tests/scenarios.json"), "utf8"));

  assert.equal(stored.scenarios.length, map.scenarios.length);
  const storedIds = new Map(stored.scenarios.map((s) => [s.id, s]));
  for (const scenario of map.scenarios) {
    const storedScenario = storedIds.get(scenario.id);
    assert.ok(storedScenario, `нет записи для ${scenario.id} в tests/scenarios.json`);
    assert.deepEqual(storedScenario.interfaces, scenario.interfaces, scenario.id);
    assert.equal(storedScenario.live, scenario.live, scenario.id);
  }
});

test("сценарии живой приёмки помечены и исключены из внешних проверок", () => {
  const map = buildScenarioMap(readSpec(ROOT));
  const liveIds = map.scenarios.filter((s) => s.live).map((s) => s.id);
  assert.deepEqual(liveIds, [
    "I-03-1",
    "I-03-2",
    "I-03-3",
    "I-03-4",
    "I-03-5",
    "I-05-1",
    "I-06-1",
    "I-06-2",
  ]);
});

test("каждый неживой сценарий имеет реальную проверку (тест/имя)", () => {
  const map = attachChecks(buildScenarioMap(readSpec(ROOT)));
  const errors = validateChecks(map, collectTestNames(ROOT));
  assert.deepEqual(errors, [], errors.join("; "));
});
