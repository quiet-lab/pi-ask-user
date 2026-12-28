import { createHash } from "node:crypto";

/**
 * Канонический JSON: рекурсивная сортировка ключей объектов и стабильное
 * представление массивов. Порядок массива `options` сохраняется.
 */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortValue(value));
}

function sortValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortValue);
  }
  if (value !== null && typeof value === "object") {
    const source = value as Record<string, unknown>;
    const result: Record<string, unknown> = {};
    for (const key of Object.keys(source).sort()) {
      result[key] = sortValue(source[key]);
    }
    return result;
  }
  return value;
}

/** SHA-256 от UTF-8 строки, нижний регистр hex. */
export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}
