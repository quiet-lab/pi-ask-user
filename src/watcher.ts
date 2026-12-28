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
): ResolutionWatcher {
  const dir = join(stateDir, "resolutions");
  ensureDir(dir);

  const watcher: FSWatcher = watch(dir, (eventType, filename) => {
    if (eventType === "rename" || eventType === "change") {
      if (filename === `${questionId}.json`) onResolved();
    }
  });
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
