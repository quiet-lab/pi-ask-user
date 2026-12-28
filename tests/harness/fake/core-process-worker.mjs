/**
 * Процессный воркер для проверок гонок claim (R-05): запускается как
 * отдельный `node`-процесс с наследуемым окружением, загружает собранный
 * пакет через публичную точку входа и вызывает `ask_user`. Результат печатает
 * в stdout одним JSON. Используется только продуктовыми тестами ядра.
 */

import { createExtensionApiDouble } from "../drivers/extension-api.mjs";
import { loadBuiltExtension } from "../drivers/loader.mjs";
import { ROOT } from "../drivers/paths.mjs";

const input = JSON.parse(process.argv[2]);

const { defaultExport } = await loadBuiltExtension(ROOT);
const api = createExtensionApiDouble({
  mode: input.mode ?? "print",
  cwd: input.cwd ?? "/tmp/pi-ask-user-work",
  hasUI: false,
});
defaultExport(api);

const { result } = await api.invokeTool("ask_user", input.params);
process.stdout.write(
  JSON.stringify({
    structured: result.structuredContent,
    content: result.content,
    isError: result.isError,
    terminate: result.terminate,
    appended: api.appendedEntries.map((entry) => entry.customType),
  }),
);
