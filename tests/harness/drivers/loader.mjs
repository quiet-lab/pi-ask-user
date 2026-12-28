/**
 * Загрузка собранного пакета через публичную точку входа.
 *
 * Читает `pi.extensions` из манифеста и импортирует собранный файл. Это
 * единственный способ, которым продуктовые тесты получают код пакета: они
 * не импортируют внутренние модули `src/`.
 */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

/** Читает манифест и возвращает список путей `pi.extensions`. */
export function readExtensionEntries(root) {
  const manifest = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8"));
  return (manifest.pi?.extensions ?? []).map((entry) => resolve(root, entry));
}

/**
 * Импортирует собранную точку входа пакета.
 *
 * @returns {Promise<{module: object, defaultExport: Function}>}
 */
export async function loadBuiltExtension(root, index = 0) {
  const entries = readExtensionEntries(root);
  const entry = entries[index];
  if (!entry) throw new Error("pi.extensions пуст");
  const module = await import(pathToFileURL(entry).href);
  if (typeof module.default !== "function") {
    throw new Error(`точка входа ${entry} не экспортирует default-функцию`);
  }
  return { module, defaultExport: module.default, entry };
}
