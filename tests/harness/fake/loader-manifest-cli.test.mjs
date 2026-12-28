/**
 * Фальшивый набор оснастки: загрузка публичной точки входа, манифест без
 * `pi`/`settings.json`, разбор shell-команды и двойники часов.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import { parseShellCommand } from "../drivers/cli.mjs";
import { installClockDoubles } from "../drivers/clocks.mjs";
import { loadBuiltExtension } from "../drivers/loader.mjs";
import {
  checkInstallInstructions,
  checkManifest,
  createSettingsDouble,
  readManifest,
  settingsEqual,
} from "../drivers/manifest.mjs";
import { ROOT } from "../drivers/paths.mjs";

test("публичная точка входа загружается через pi.extensions манифеста", async () => {
  const { defaultExport } = await loadBuiltExtension(ROOT);
  assert.equal(typeof defaultExport, "function");
});

test("манифест корректен без запуска pi", () => {
  const manifest = readManifest(ROOT);
  const errors = checkManifest(manifest, ROOT);
  assert.deepEqual(errors, [], errors.join("; "));
});

test("инструкция установки не предлагает собственный установщик", () => {
  const readme = readFileSync(resolve(ROOT, "README.md"), "utf8");
  const errors = checkInstallInstructions(readme);
  assert.deepEqual(errors, [], errors.join("; "));
});

test("проверки не изменяют settings.json", () => {
  const settings = createSettingsDouble({ extensions: { other: true } });
  const before = settings.mark();
  const manifest = readManifest(ROOT);
  checkManifest(manifest, ROOT);
  const after = settings.read();
  assert.equal(settings.writeCount(), 0);
  assert.ok(settingsEqual(before, after));
});

test("разбор shell-команды сохраняет значения с пробелами и кавычками", () => {
  const command = "node 'dist/respond.js' --text 'значение с '\\'' кавычкой' --state-dir '/path с пробелом'";
  const tokens = parseShellCommand(command);
  assert.deepEqual(tokens, [
    "node",
    "dist/respond.js",
    "--text",
    "значение с ' кавычкой",
    "--state-dir",
    "/path с пробелом",
  ]);
});

test("двойники часов наблюдаемы и не исполняют отложенный вызов сами", () => {
  const clocks = installClockDoubles();
  try {
    let fired = false;
    globalThis.setTimeout(() => {
      fired = true;
    }, 1000);
    assert.equal(clocks.count(), 1);
    assert.equal(fired, false, "таймер не исполняется без явного вызова fire");
    assert.equal(clocks.pendingCount(), 1);
  } finally {
    clocks.restore();
  }
});

test("двойники часов очищают отложенный вызов по clearTimeout", () => {
  const clocks = installClockDoubles();
  try {
    const handle = globalThis.setTimeout(() => {}, 1000);
    globalThis.clearTimeout(handle);
    assert.equal(clocks.pendingCount(), 0);
  } finally {
    clocks.restore();
  }
});
