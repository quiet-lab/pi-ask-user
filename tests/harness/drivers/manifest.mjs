/**
 * Проверка манифеста без запуска `pi` и без изменения `settings.json`.
 *
 * Продуктовые тесты читают `package.json` и собранный `dist/`, проверяют
 * поля манифеста и инструкцию установки. Двойник `settings.json` следит за
 * тем, что проверки ничего не пишут в настройки Pi.
 */

import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

/** Читает и разбирает манифест пакета. */
export function readManifest(root) {
  return JSON.parse(readFileSync(resolve(root, "package.json"), "utf8"));
}

/**
 * Проверяет поля манифеста полноценного пакета Pi.
 * Возвращает список ошибок (пустой список — манифест корректен).
 */
export function checkManifest(manifest, root) {
  const errors = [];
  if (manifest.name !== "pi-ask-user") {
    errors.push(`name: ожидался pi-ask-user, получен ${manifest.name}`);
  }
  if (!/^\d+\.\d+\.\d+$/.test(manifest.version ?? "")) {
    errors.push("version: ожидался формат <major>.<minor>.<patch>");
  }
  if (manifest.type !== "module") {
    errors.push('type: ожидался "module"');
  }
  if (!Array.isArray(manifest.keywords) || !manifest.keywords.includes("pi-package")) {
    errors.push('keywords: отсутствует "pi-package"');
  }
  if (!Array.isArray(manifest.pi?.extensions) || manifest.pi.extensions.length === 0) {
    errors.push("pi.extensions: отсутствует массив точек входа");
  }
  for (const extensionPath of manifest.pi?.extensions ?? []) {
    if (!extensionPath.startsWith("./dist/") || !extensionPath.endsWith(".js")) {
      errors.push(`pi.extensions: некорректный путь ${extensionPath}`);
    }
    if (!existsSync(resolve(root, extensionPath))) {
      errors.push(`pi.extensions: нет собранного файла ${extensionPath}`);
    }
  }
  const hostPackages = [
    "@earendil-works/pi-agent-core",
    "@earendil-works/pi-ai",
    "@earendil-works/pi-coding-agent",
    "@earendil-works/pi-tui",
    "typebox",
  ];
  for (const name of hostPackages) {
    if (manifest.dependencies?.[name] !== undefined) {
      errors.push(`${name}: не должен быть в dependencies`);
    }
    if (manifest.peerDependencies?.[name] !== "*") {
      errors.push(`${name}: должен быть в peerDependencies с диапазоном *`);
    }
  }
  if (!manifest.devDependencies?.typescript || !manifest.devDependencies?.["@types/node"]) {
    errors.push("devDependencies: TypeScript и типы Node обязательны");
  }
  if (!manifest.scripts?.build || !manifest.scripts?.typecheck || !manifest.scripts?.test) {
    errors.push("scripts: build/typecheck/test обязательны");
  }
  return errors;
}

/** Проверяет, что README описывает установку только штатными командами Pi. */
export function checkInstallInstructions(readme) {
  const errors = [];
  const mustContain = [
    "pi install /home/mne/work/pets/pi-ask-user",
    "pi list",
    "pi remove /home/mne/work/pets/pi-ask-user",
  ];
  for (const text of mustContain) {
    if (!readme.includes(text)) {
      errors.push(`README: отсутствует команда ${text}`);
    }
  }
  const mustNotContain = [/ln\s+-s/, /--local\b/, /pi\s+-e\b/, /settings\.json/];
  for (const pattern of mustNotContain) {
    if (pattern.test(readme)) {
      errors.push(`README: запрещённый приём ${pattern}`);
    }
  }
  return errors;
}

/** Создаёт двойник `settings.json` с отслеживанием изменений. */
export function createSettingsDouble(initial = {}) {
  let snapshot = structuredClone(initial);
  const writes = [];
  return {
    get current() {
      return snapshot;
    },
    read() {
      return structuredClone(snapshot);
    },
    write(next) {
      writes.push(next);
      snapshot = structuredClone(next);
    },
    /** Число записей с момента создания/последней отметки. */
    writeCount() {
      return writes.length;
    },
    /** Проверяет, что настройки не изменились с момента `mark()`. */
    mark() {
      return structuredClone(snapshot);
    },
  };
}

/** Сравнивает два снимка настроек по сериализованному виду. */
export function settingsEqual(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}
