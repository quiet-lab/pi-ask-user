/**
 * Хеширование входов шагов и переиспользование результата при неизменённых
 * входах. Результаты и кеш хранятся в `.libs/` и не попадают в Git.
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/**
 * Канонический JSON: рекурсивная сортировка ключей объектов, стабильное
 * представление массивов. Используется для детерминированного хеша входов.
 */
export function canonicalJson(value) {
  return JSON.stringify(sortValue(value));
}

function sortValue(value) {
  if (Array.isArray(value)) {
    return value.map(sortValue);
  }
  if (value !== null && typeof value === "object") {
    const result = {};
    for (const key of Object.keys(value).sort()) {
      result[key] = sortValue(value[key]);
    }
    return result;
  }
  return value;
}

/** SHA-256 от строки в нижнем регистре hex. */
export function sha256Hex(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** Хеш входов шага: `sha256(canonicalJson(inputs))`. */
export function hashInputs(inputs) {
  return sha256Hex(canonicalJson(inputs));
}

/** Читает закешированный результат шага. */
export function readCache(cacheDir, key) {
  const file = join(cacheDir, `${key}.json`);
  if (!existsSync(file)) {
    return { hit: false };
  }
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    return { hit: true, result: parsed.result, meta: parsed.meta ?? {} };
  } catch {
    return { hit: false };
  }
}

/** Пишет результат шага в кеш. */
export function writeCache(cacheDir, key, result, meta = {}) {
  mkdirSync(cacheDir, { recursive: true });
  const file = join(cacheDir, `${key}.json`);
  writeFileSync(
    file,
    JSON.stringify({ result, meta: { createdAt: new Date().toISOString(), ...meta } }, null, 2),
    "utf8",
  );
  return file;
}

/**
 * Выполняет шаг с кешированием: при неизменённых входах возвращает
 * сохранённый результат, иначе запускает `run()` и сохраняет его результат.
 *
 * @param {object} options
 * @param {string} options.cacheDir Каталог кеша (под `.libs/`).
 * @param {string} options.name Имя шага.
 * @param {unknown} options.inputs Входы шага (любая JSON-совместимая структура).
 * @param {() => Promise<unknown>|unknown} options.run Выполнение шага.
 * @returns {Promise<{reused: boolean, key: string, result: unknown}>}
 */
export async function runStep({ cacheDir, name, inputs, run }) {
  const key = hashInputs({ name, inputs });
  const cached = readCache(cacheDir, key);
  if (cached.hit) {
    return { reused: true, key, result: cached.result };
  }
  const result = await run();
  writeCache(cacheDir, key, result, { name, inputsHash: key });
  return { reused: false, key, result };
}
