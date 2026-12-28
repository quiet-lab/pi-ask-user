/**
 * Пути к корню пакета и каталогу артефактов `.libs/`.
 */

import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

/** Корень пакета `pi-ask-user` (два уровня выше `tests/harness/drivers`). */
export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

/** Каталог артефактов и кеша этой задачи (вне Git). */
export const LIBS = resolve(ROOT, ".libs/tasks/harness");

/** Каталог кеша шагов (вне Git). */
export const CACHE_DIR = resolve(LIBS, "cache");
