/**
 * Фальшивый набор оснастки: хеширование входов и переиспользование
 * результата, а также сбор покрытия по `src/` с отображением на `dist/`.
 */

import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import { hashInputs, runStep } from "../drivers/cache.mjs";
import { assertNoDoubleCounting, runCoverage } from "../drivers/coverage.mjs";
import { ROOT } from "../drivers/paths.mjs";

const TEST_CACHE = resolve(ROOT, ".libs/tasks/harness/test-cache");

test("хеширование входов детерминированно и чувствительно к изменениям", () => {
  const a = hashInputs({ name: "step", inputs: { x: 1, y: [2, 3] } });
  const b = hashInputs({ name: "step", inputs: { y: [2, 3], x: 1 } });
  const c = hashInputs({ name: "step", inputs: { x: 2, y: [2, 3] } });
  assert.equal(a, b, "порядок ключей не влияет на хеш");
  assert.notEqual(a, c, "другое значение даёт другой хеш");
});

test("шаг переиспользует результат при неизменённых входах", async () => {
  rmSync(TEST_CACHE, { recursive: true, force: true });
  let runs = 0;
  const inputs = { fixture: "a", value: 42 };

  const first = await runStep({
    cacheDir: TEST_CACHE,
    name: "probe",
    inputs,
    run: async () => {
      runs += 1;
      return { produced: "result-1" };
    },
  });
  assert.equal(first.reused, false);
  assert.equal(runs, 1);

  const second = await runStep({
    cacheDir: TEST_CACHE,
    name: "probe",
    inputs,
    run: async () => {
      runs += 1;
      return { produced: "result-2" };
    },
  });
  assert.equal(second.reused, true);
  assert.equal(runs, 1, "повторный запуск не выполняется");
  assert.deepEqual(second.result, { produced: "result-1" });
});

test("шаг перезапускается при изменённых входах", async () => {
  rmSync(TEST_CACHE, { recursive: true, force: true });
  let runs = 0;
  const run = () => {
    runs += 1;
    return { n: runs };
  };

  await runStep({ cacheDir: TEST_CACHE, name: "p", inputs: { v: 1 }, run });
  const second = await runStep({ cacheDir: TEST_CACHE, name: "p", inputs: { v: 2 }, run });
  assert.equal(second.reused, false);
  assert.equal(runs, 2);
});

test("покрытие собирается по src/ без двойного учёта dist/ и тестов", { skip: process.env.PI_COVERAGE_CHILD === "1" }, () => {
  const { ok, status, stderr, report } = runCoverage({
    cwd: ROOT,
  });
  assert.equal(ok, true, `покрытие не прошло (status=${status}): ${stderr}`);
  const check = assertNoDoubleCounting(report);
  assert.equal(check.ok, true, JSON.stringify(report.files));
  assert.ok(check.srcFiles.includes("index.ts"), `ожидался src/index.ts: ${JSON.stringify(check.srcFiles)}`);
  assert.ok(report.totals && report.totals.line > 0, `ожидались числовые итоги покрытия: ${JSON.stringify(report.totals)}`);
});
