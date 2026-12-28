import { watch, type FSWatcher } from "node:fs";
import { join } from "node:path";
import { ensureDir } from "./store.js";

/**
 * Один `fs.watch` на каталоге `resolutions/` для активного интерактивного
 * ожидающего вопроса (решение 25).
 *
 * Наблюдение без polling/таймеров: событие появления файла конкретного
 * `<question_id>.json` вызывает переданный колбэк; события чужих вопросов
 * игнорируются. Читатель один раз проверяет существующий исход после
 * подписки, чтобы закрыть гонку между чтением и подпиской.
 */

export interface ResolutionWatcher {
  /** Идемпотентно закрывает наблюдатель. */
  close(): void;
}

export function watchResolutions(
  stateDir: string,
  questionId: string,
  onResolved: () => void,
  onError: (error: Error) => void,
): ResolutionWatcher {
  const dir = join(stateDir, "resolutions");

  // Ошибка подготовки каталога/наблюдателя нормализуется тем же колбэком, что
  // и событие `error` самого FSWatcher (решение 25): ответ не выбирается.
  let watcher: FSWatcher;
  try {
    ensureDir(dir);
  } catch (error) {
    onError(error as Error);
    return { close() {} };
  }
  try {
    watcher = watch(dir, (eventType, filename) => {
      if (eventType === "rename" || eventType === "change") {
        if (filename === `${questionId}.json`) onResolved();
      }
    });
  } catch (error) {
    onError(error as Error);
    return { close() {} };
  }
  watcher.on("error", (error) => onError(error as Error));
  // Наблюдатель не должен сам по себе держать процесс: событие доставляется,
  // пока процесс жив по другим причинам (сессия Pi или выполняющийся тест).
  watcher.unref();

  let closed = false;
  return {
    close() {
      if (closed) return;
      closed = true;
      watcher.close();
    },
  };
}
