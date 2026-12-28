import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/**
 * Минимальная точка входа расширения Pi.
 *
 * Реализация инструмента ask_user и остальное поведение пакета появятся
 * в следующих рабочих пакетах.
 */
export default function registerAskUserExtension(_pi: ExtensionAPI): void {
  // Поведение расширения будет добавлено в пакетах CORE, ANSWER и MODES.
}
