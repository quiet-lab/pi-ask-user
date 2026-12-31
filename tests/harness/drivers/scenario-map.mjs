/**
 * Машиночитаемая карта соответствия сценариев спецификации внешним
 * интерфейсам проверки.
 *
 * Читает основную спецификацию `openspec/specs/pi-ask-user/spec.md`,
 * извлекает требования и сценарии (181) и
 * сопоставляет каждое требование внешним интерфейсам по таблице из
 * `design.md`. Сценарии с пометкой «Живая приёмка» помечаются и исключаются
 * из набора внешних проверок.
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

/**
 * Интерфейс внешней проверки:
 * - tool      — вызов инструмента через двойник Extension API;
 * - cli       — запуск собранного CLI/команд;
 * - files     — файлы состояния как внешний контракт;
 * - tui       — двойник TUI с буфером и клавиатурой;
 * - rpc       — двойник RPC extension_ui_request/response;
 * - session   — двойник сессии (ветви, JSONL, lifecycle, context);
 * - herdr     — двойники сокета Herdr, HookAuthority, уведомлений и буфера;
 * - manifest  — проверка манифеста/документации без pi и settings.json;
 * - parallel  — параллельные процессы одной области маршрутизации;
 * - clock     — двойники часов (отсутствие ожидания по таймерам);
 * - live      — живая приёмка (не входит в фальшивый набор).
 */
export const INTERFACES = [
  "tool",
  "cli",
  "files",
  "tui",
  "rpc",
  "session",
  "herdr",
  "manifest",
  "parallel",
  "clock",
  "live",
];

/** Соответствие требования → внешние интерфейсы проверки (из design.md). */
export const REQUIREMENT_INTERFACES = {
  "Q-01": ["tool"],
  "Q-02": ["tool"],
  "R-01": ["tool", "cli"],
  "R-02": ["tool", "cli", "files"],
  "R-03": ["tool", "cli", "files"],
  "R-04": ["tool", "cli", "files"],
  "R-05": ["cli", "parallel", "files"],
  "R-06": ["tool", "cli", "tui", "files"],
  "R-07": ["tool", "session"],
  "A-01": ["tool", "tui", "cli", "files"],
  "A-02": ["session", "tool"],
  "A-03": ["tool", "cli", "files"],
  "A-04": ["cli", "files", "herdr"],
  "A-05": ["tool", "cli"],
  "A-06": ["tool", "cli", "files"],
  "A-07": ["tool", "tui", "cli", "files"],
  "A-08": ["tool", "cli", "files"],
  "M-01": ["tui"],
  "M-02": ["tui", "tool"],
  "M-03": ["tui", "session"],
  "M-04": ["rpc", "tool"],
  "M-05": ["rpc", "tool"],
  "M-06": ["tool"],
  "M-07": ["tool"],
  "M-08": ["tui"],
  "M-09": ["tui", "herdr"],
  "M-10": ["tui", "herdr"],
  "S-01": ["session", "tool", "files"],
  "S-02": ["session", "tool", "tui"],
  "S-03": ["session", "herdr", "tui"],
  "S-04": ["session", "tui", "herdr"],
  "S-05": ["session", "tool"],
  "S-06": ["session", "tool"],
  "S-07": ["session"],
  "S-08": ["session", "files"],
  "S-09": ["session"],
  "S-10": ["session", "files"],
  "S-11": ["session", "files"],
  "H-01": ["herdr", "tool", "tui"],
  "H-02": ["herdr", "tool"],
  "H-03": ["herdr", "tool", "session"],
  "H-04": ["herdr", "session"],
  "H-05": ["herdr", "tool"],
  "H-06": ["herdr"],
  "H-07": ["herdr"],
  "H-08": ["herdr"],
  "H-09": ["herdr"],
  "I-01": ["manifest"],
  "I-02": ["manifest"],
  "I-03": ["live"],
  "I-04": ["manifest"],
  "I-05": ["manifest"],
  "I-06": ["live"],
  "X-01": ["tool"],
  "X-02": ["tool"],
  "X-03": ["tool", "session"],
  "X-04": ["tool", "session", "clock"],
  "X-05": ["tool", "tui", "rpc", "session", "herdr", "manifest", "cli", "files", "clock"],
};

/** Переопределения интерфейсов для отдельных сценариев. */
export const SCENARIO_INTERFACE_OVERRIDES = {
  "I-05-1": ["live"],
  "I-05-2": ["manifest"],
  "X-05-7": ["tool", "tui", "rpc", "session", "herdr", "manifest", "cli", "files", "clock"],
};

const REQUIREMENT_RE = /^### Requirement:\s+\[([^\]]+)\]\s*(.*)$/;
const SCENARIO_RE = /^#### Scenario:\s+\[([^\]]+)\]\s*(.*)$/;
const LIVE_MARK = "Живая приёмка";

/**
 * Файлы фальшивого набора, по которым строится карта проверок. Ключ — базовое
 * имя, значение — путь относительно корня пакета.
 */
export const TEST_FILES = {
  "package.test.mjs": "tests/package.test.mjs",
  "core.test.mjs": "tests/harness/fake/core.test.mjs",
  "answer.test.mjs": "tests/harness/fake/answer.test.mjs",
  "recovery.test.mjs": "tests/harness/fake/recovery.test.mjs",
  "modes.test.mjs": "tests/harness/fake/modes.test.mjs",
  "herdr-pkg.test.mjs": "tests/harness/fake/herdr-pkg.test.mjs",
  "loader-manifest-cli.test.mjs": "tests/harness/fake/loader-manifest-cli.test.mjs",
  "scenarios.test.mjs": "tests/harness/fake/scenarios.test.mjs",
  "cache-coverage.test.mjs": "tests/harness/fake/cache-coverage.test.mjs",
  "session-herdr.test.mjs": "tests/harness/fake/session-herdr.test.mjs",
  "tui-frame.test.mjs": "tests/harness/fake/tui-frame.test.mjs",
  "tui-input.test.mjs": "tests/harness/fake/tui-input.test.mjs",
  "input-guard.test.mjs": "tests/harness/fake/input-guard.test.mjs",
  "guard-order.test.mjs": "tests/harness/fake/guard-order.test.mjs",
  "guard-timeout.test.mjs": "tests/harness/fake/guard-timeout.test.mjs",
  "guard-wire.test.mjs": "tests/harness/fake/guard-wire.test.mjs",
  "guard-tokens.test.mjs": "tests/harness/fake/guard-tokens.test.mjs",
  "guard-finalize.test.mjs": "tests/harness/fake/guard-finalize.test.mjs",
  "guard-already-released.test.mjs": "tests/harness/fake/guard-already-released.test.mjs",
  "guard-deferred-projection.test.mjs": "tests/harness/fake/guard-deferred-projection.test.mjs",
  "guard-fencing.test.mjs": "tests/harness/fake/guard-fencing.test.mjs",
  "guard-finalizer-branches.test.mjs": "tests/harness/fake/guard-finalizer-branches.test.mjs",
  "guard-indication-restore.test.mjs": "tests/harness/fake/guard-indication-restore.test.mjs",
  "guard-lifecycle.test.mjs": "tests/harness/fake/guard-lifecycle.test.mjs",
  "guard-reconcile-retry.test.mjs": "tests/harness/fake/guard-reconcile-retry.test.mjs",
};

/**
 * Машиночитаемое соответствие сценария → проверка (тест/имя).
 *
 * Каждая запись — массив дескрипторов проверок:
 * - `{ file, test }` — проверка внутри фальшивого набора; `test` — подстрока
 *   имени `test(...)` в файле `TEST_FILES[file]`;
 * - `{ file }` — покрытие целым файлом набора (мета-сценарии X-05);
 * - `{ repo, file, test }` — проверка в другом репозитории (Herdr-сторона в
 *   duty-herdr), не валидируется локально.
 *
 * Сценарии с пометкой «Живая приёмка» (I-03-1…I-03-5, I-05-1, I-06-1,
 * I-06-2) сюда не входят.
 */
export const SCENARIO_CHECKS = {
  "Q-01-1": [{ file: "core.test.mjs", test: "Q-01-1" }],
  "Q-01-2": [{ file: "core.test.mjs", test: "Q-01-2" }],
  "Q-01-3": [{ file: "core.test.mjs", test: "Q-01-3" }],
  "Q-01-4": [{ file: "core.test.mjs", test: "Q-01-4" }],
  "Q-01-5": [{ file: "core.test.mjs", test: "Q-01-5" }],
  "Q-02-1": [{ file: "core.test.mjs", test: "Q-02-1" }],
  "R-01-1": [{ file: "core.test.mjs", test: "R-01-1" }],
  "R-01-2": [{ file: "core.test.mjs", test: "R-01-2" }],
  "R-02-1": [{ file: "core.test.mjs", test: "R-02-1" }],
  "R-02-2": [{ file: "core.test.mjs", test: "R-02-2" }],
  "R-02-3": [{ file: "core.test.mjs", test: "R-02-3" }],
  "R-03-1": [{ file: "core.test.mjs", test: "R-03-1" }],
  "R-03-2": [{ file: "core.test.mjs", test: "R-03-2" }],
  "R-03-3": [{ file: "core.test.mjs", test: "R-03-3" }],
  "R-03-4": [{ file: "core.test.mjs", test: "R-03-4" }],
  "R-03-5": [{ file: "core.test.mjs", test: "R-03-5" }],
  "R-04-1": [{ file: "core.test.mjs", test: "R-04-1" }],
  "R-04-2": [{ file: "core.test.mjs", test: "R-04-2" }],
  "R-05-1": [{ file: "core.test.mjs", test: "R-05-1" }],
  "R-05-2": [{ file: "core.test.mjs", test: "R-05-2" }],
  "R-05-3": [{ file: "core.test.mjs", test: "R-05-3" }],
  "R-05-4": [{ file: "core.test.mjs", test: "R-05-4" }],
  "R-05-5": [{ file: "core.test.mjs", test: "R-05-5" }],
  "R-06-1": [
    { file: "core.test.mjs", test: "R-04-1" },
    { file: "herdr-pkg.test.mjs", test: "H-03" },
  ],
  "R-06-2": [{ file: "core.test.mjs", test: "R-06-2" }],
  "R-07-1": [{ file: "modes.test.mjs", test: "M-03-3" }],
  "R-07-2": [{ file: "core.test.mjs", test: "M-06-1" }],
  "A-01-1": [{ file: "modes.test.mjs", test: "рекомендация выбирается первой" }],
  "A-01-2": [
    { file: "answer.test.mjs", test: "ответ командой в task-owned" },
    { file: "herdr-pkg.test.mjs", test: "ответ командой снимает blocked" },
  ],
  "A-01-3": [{ file: "answer.test.mjs", test: "A-01-3" }],
  "A-01-4": [{ file: "answer.test.mjs", test: "A-01-4" }],
  "A-01-5": [{ file: "answer.test.mjs", test: "A-01-5" }],
  "A-01-6": [{ file: "answer.test.mjs", test: "A-01-6" }],
  "A-02-1": [{ file: "recovery.test.mjs", test: "A-02-1" }],
  "A-03-1": [{ file: "answer.test.mjs", test: "A-03-1" }],
  "A-03-2": [{ file: "answer.test.mjs", test: "A-03-2" }],
  "A-03-3": [{ file: "answer.test.mjs", test: "A-03-3" }],
  "A-04-1": [{ file: "answer.test.mjs", test: "A-04-1" }],
  "A-04-2": [{ file: "answer.test.mjs", test: "A-04-2" }],
  "A-04-3": [{ file: "answer.test.mjs", test: "A-04 / I-02" }],
  "A-05-1": [{ file: "core.test.mjs", test: "A-05-1" }],
  "A-06-1": [{ file: "answer.test.mjs", test: "A-06-1" }],
  "A-06-2": [
    { file: "answer.test.mjs", test: "A-06-2" },
    { file: "answer.test.mjs", test: "повторный respond.js восстанавливает" },
  ],
  "A-06-3": [{ file: "answer.test.mjs", test: "A-06-3" }],
  "A-06-4": [{ file: "answer.test.mjs", test: "A-06-4" }],
  "A-06-5": [{ file: "answer.test.mjs", test: "A-06-5" }],
  "A-07-1": [{ file: "answer.test.mjs", test: "A-07-1" }],
  "A-07-2": [{ file: "answer.test.mjs", test: "A-07-2" }],
  "A-07-3": [{ file: "answer.test.mjs", test: "A-07-3" }],
  "A-07-4": [{ file: "answer.test.mjs", test: "A-07-4" }],
  "A-07-5": [{ file: "answer.test.mjs", test: "A-07-5" }],
  "A-08-1": [{ file: "answer.test.mjs", test: "A-08-1" }],
  "M-01-1": [{ file: "modes.test.mjs", test: "прокрутка длинного контекста" }],
  "M-01-2": [{ file: "modes.test.mjs", test: "рендер помещается в видимую ширину" }],
  "M-01-3": [
    { file: "modes.test.mjs", test: "рекомендация выбирается первой" },
    { file: "modes.test.mjs", test: "клавиши выбора" },
  ],
  "M-01-4": [{ file: "modes.test.mjs", test: "непустой — принимается" }],
  "M-01-5": [{ file: "modes.test.mjs", test: "пустой свободный ответ" }],
  "M-01-6": [
    { file: "tui-input.test.mjs", test: "нормализация paste сохраняет Unicode/пробелы" },
    { file: "tui-input.test.mjs", test: "реальный StdinBuffer: многострочный paste и один Enter" },
  ],
  "M-02-1": [{ file: "modes.test.mjs", test: "M-02-1" }],
  "M-02-2": [{ file: "modes.test.mjs", test: "M-02-2" }],
  "M-02-3": [{ file: "modes.test.mjs", test: "M-02-3" }],
  "M-03-1": [{ file: "modes.test.mjs", test: "M-03-1" }],
  "M-03-2": [
    { file: "modes.test.mjs", test: "M-03-1" },
    { file: "recovery.test.mjs", test: "S-01-3" },
  ],
  "M-03-3": [{ file: "modes.test.mjs", test: "M-03-3" }],
  "M-04-1": [{ file: "modes.test.mjs", test: "M-04 (rpc)" }],
  "M-04-2": [{ file: "modes.test.mjs", test: "свободный ответ через select+input" }],
  "M-04-3": [{ file: "modes.test.mjs", test: "M-04-3" }],
  "M-04-4": [{ file: "herdr-pkg.test.mjs", test: "H-01-5" }],
  "M-05-1": [{ file: "modes.test.mjs", test: "M-05-1" }],
  "M-06-1": [{ file: "core.test.mjs", test: "M-06-1" }],
  "M-06-2": [{ file: "core.test.mjs", test: "M-06-2" }],
  "M-06-3": [{ file: "core.test.mjs", test: "M-06-3" }],
  "M-07-1": [{ file: "core.test.mjs", test: "M-07-1" }],
  "M-08-1": [{ file: "tui-frame.test.mjs", test: "M-08-1 (tui)" }],
  "M-08-2": [{ file: "tui-frame.test.mjs", test: "M-08-2 (tui)" }],
  "M-08-3": [{ file: "tui-frame.test.mjs", test: "M-08-3 (tui)" }],
  "M-09-1": [
    { file: "guard-order.test.mjs", test: "M-09-1 (п.3): acquire строго до ctx.ui.custom" },
    {
      repo: "duty-herdr",
      file: "tests/input_guard.rs",
      test: "pane_process_guard_rpc_fencing_gate_and_wire_validation",
    },
    {
      repo: "duty-herdr",
      file: "tests/input_guard.rs",
      test: "cli_force_flag_after_positionals_bypasses_guard_and_audits",
    },
    {
      repo: "duty-herdr",
      file: "tests/prompt_outbox.rs",
      test: "cli_queue_delivery_id_and_force_bypass_raw_guard",
    },
    {
      repo: "duty-herdr",
      file: "src/pty/input_guard.rs",
      test: "origin_matrix_matches_enqueue_and_post_enqueue_rules",
    },
    {
      repo: "duty-herdr",
      file: "src/pty/input_guard.rs",
      test: "production_write_inventory_has_explicit_origins",
    },
  ],
  "M-09-2": [
    { file: "tui-input.test.mjs", test: "нормализация paste сохраняет Unicode/пробелы" },
    { file: "tui-input.test.mjs", test: "реальный StdinBuffer: многострочный paste и один Enter" },
    { file: "tui-input.test.mjs", test: "реальный StdinBuffer: байтовые разрывы маркеров" },
    { file: "tui-input.test.mjs", test: "split paste и хвост после закрывающего маркера" },
    { file: "tui-input.test.mjs", test: "пустой черновик trim'ится при вставке" },
    { file: "tui-input.test.mjs", test: "paste свыше 1 МиБ немедленно вставляется" },
  ],
  "M-09-3": [
    { file: "tui-input.test.mjs", test: "baseline: посимвольный/пакетный/IME ввод" },
    { file: "tui-input.test.mjs", test: "пустой paste не отправляется; Enter/Ctrl+C/ESC" },
    { file: "modes.test.mjs", test: "M-02-1 / M-02-2 (tui): Escape в редакторе" },
    {
      repo: "duty-herdr",
      file: "src/pty/actor/unix.rs",
      test: "activate_preserves_non_synthetic_fifo_and_user_submission",
    },
  ],
  "M-09-4": [
    { file: "modes.test.mjs", test: "M-02-2 / M-05-8 (tui): /ask-user open и shortcut" },
    { file: "herdr-pkg.test.mjs", test: "H-03" },
    { file: "guard-order.test.mjs", test: "M-09-6 (п.3): видимость до монтирования буферизуется" },
    {
      file: "guard-indication-restore.test.mjs",
      test: "/ask-user open по скрытому восстановленному вопросу: индикация сохраняется",
    },
  ],
  "M-09-5": [
    { file: "guard-finalize.test.mjs", test: "M-09-5 (п.5): durable-исход до done()" },
    { file: "guard-finalize.test.mjs", test: "M-09-5 (п.5): ошибка acceptAnswer" },
    { file: "guard-finalize.test.mjs", test: "M-09-5 (п.5): финализатор идемпотентен по resolution_id" },
    {
      file: "guard-deferred-projection.test.mjs",
      test: "п.5: отложенная проекция — release и закрытие overlay сразу",
    },
  ],
  "M-09-6": [
    { file: "guard-order.test.mjs", test: "M-09-6 (п.3): закрытие фасада во время задержки acquire" },
    { file: "guard-finalize.test.mjs", test: "M-09-6 (п.5): abort execute без resolution" },
  ],
  "M-09-7": [
    { file: "guard-wire.test.mjs", test: "M-09-7 (п.1): invalid_request старого Herdr" },
    { file: "guard-wire.test.mjs", test: "п.8): HERDR_ENV" },
    { file: "guard-timeout.test.mjs", test: "X-04 (п.2): молчащий сокет — LegacyHandle по socket-timeout" },
    { file: "input-guard.test.mjs", test: "socket-timeout контракта: 350 мс" },
    { file: "tui-input.test.mjs", test: "реальный StdinBuffer: многострочный paste и один Enter" },
  ],
  "M-09-8": [
    { file: "guard-order.test.mjs", test: "M-09-8 (п.3): закрытие фасада при заранее записанном resolution" },
    { file: "guard-tokens.test.mjs", test: "M-09-8 (п.4): детерминированный guard_id" },
    { file: "input-guard.test.mjs", test: "доступность и endpoint вычисляются без сокета" },
    { file: "guard-timeout.test.mjs", test: "X-04 (п.2): молчащий сокет — LegacyHandle по socket-timeout" },
    { file: "guard-timeout.test.mjs", test: "X-04 (п.2): ошибка release ставит запись с токеном попытки" },
    { file: "guard-timeout.test.mjs", test: "X-04 (п.2): session_start инвалидирует отложенную запись" },
  ],
  "M-09-9": [
    { file: "guard-wire.test.mjs", test: "M-09-9 (п.1): белый список RPC, wire и неизменность хранилища" },
    { file: "guard-wire.test.mjs", test: "M-09-9 (п.1): белый список клиента — ровно пять методов" },
    { file: "guard-wire.test.mjs", test: "M-09-9 (п.1): ответы с чужим id и без id игнорируются" },
    { file: "guard-wire.test.mjs", test: "M-09-9 (п.1): Windows endpoint и детерминированный guard_id" },
    { file: "input-guard.test.mjs", test: "RPC игнорирует чужой id, принимает split-response и не отправляет force" },
    { file: "guard-timeout.test.mjs", test: "X-04 (п.2): молчащий сокет — LegacyHandle по socket-timeout" },
    {
      repo: "duty-herdr",
      file: "src/input_guard/mod.rs",
      test: "reject_force_and_null_question_on_wire",
    },
  ],
  "M-09-10": [
    { file: "guard-fencing.test.mjs", test: "M-09-10 (п.9): сервер отклоняет устаревший токен" },
    { file: "guard-fencing.test.mjs", test: "M-09-10 (п.9): устаревший release не ретраится бесконечно" },
    {
      repo: "duty-herdr",
      file: "src/input_guard/mod.rs",
      test: "token_fencing_and_tombstones_survive_rehydrate",
    },
  ],
  "M-09-11": [
    { file: "guard-already-released.test.mjs", test: "M-09-11 (п.10а)" },
    { file: "guard-already-released.test.mjs", test: "M-09-11 (п.10б): already_released без resolution" },
    { file: "guard-already-released.test.mjs", test: "M-09-11 (п.10б, G-B1)" },
  ],
  "M-09-12": [
    { file: "guard-finalize.test.mjs", test: "M-09-12 (п.5): внешний durable-исход побеждает ввод пользователя" },
  ],
  "M-09-13": [
    { file: "guard-fencing.test.mjs", test: "M-09-14 (п.9, регрессия R5d-B1)" },
    { file: "guard-finalizer-branches.test.mjs", test: "fail-open (п.2): отклонённый сервером release не считается успехом" },
    { file: "guard-finalizer-branches.test.mjs", test: "fail-open (п.2): успешный повтор волной переводит индикацию" },
    {
      repo: "duty-herdr",
      file: "src/pty/input_guard.rs",
      test: "missing_writer_barrier_receiver_is_not_confirmed",
    },
    {
      repo: "duty-herdr",
      file: "src/pty/input_guard.rs",
      test: "noop_barriers_complete_control_and_writer_confirmation",
    },
  ],
  "M-09-14": [
    { file: "guard-fencing.test.mjs", test: "M-09-14 (п.9, регрессия R5d-B1)" },
    { file: "guard-fencing.test.mjs", test: "M-09-14 (п.9, контрольная ветка R → A)" },
    { file: "guard-tokens.test.mjs", test: "M-09-14 (п.4): per-attempt токены перезаписываются" },
    {
      repo: "duty-herdr",
      file: "src/input_guard/mod.rs",
      test: "token_fencing_and_tombstones_survive_rehydrate",
    },
  ],
  "M-10-1": [
    { file: "guard-lifecycle.test.mjs", test: "M-10-1 (п.6): session_shutdown с любой причиной не вызывает release" },
    { file: "guard-reconcile-retry.test.mjs", test: "п.6: поля herdr:ask_user_protection_ready" },
    { file: "guard-reconcile-retry.test.mjs", test: "п.7–8: session_shutdown во время фонового остатка" },
    {
      file: "guard-indication-restore.test.mjs",
      test: "смена поколения сессии: устаревшее «защищено Herdr» не переживает session_start",
    },
    {
      repo: "duty-herdr",
      file: "src/input_guard/mod.rs",
      test: "dead_owner_is_implicitly_adopted_and_live_owner_cannot_be_displaced",
    },
    {
      repo: "duty-herdr",
      file: "src/input_guard/mod.rs",
      test: "live_handoff_rearms_closed_gate_and_recovery_block",
    },
  ],
  "M-10-2": [
    { file: "guard-lifecycle.test.mjs", test: "M-10-2 (п.6): два прохода reconcile" },
    { file: "guard-lifecycle.test.mjs", test: "M-10-2 (п.6): input_guard_owner_alive" },
    { file: "guard-deferred-projection.test.mjs", test: "п.5: отложенная проекция — release и закрытие overlay сразу" },
    { file: "guard-reconcile-retry.test.mjs", test: "B1 (п.8): сетевая ошибка release на session_start" },
    { file: "guard-reconcile-retry.test.mjs", test: "B1 (п.8): ошибка status при повторной сверке" },
    { file: "guard-finalizer-branches.test.mjs", test: "S3 (п.5): input_guard_stale → suspended_dead_owner" },
    {
      repo: "duty-herdr",
      file: "src/input_guard/mod.rs",
      test: "dead_owner_is_implicitly_adopted_and_live_owner_cannot_be_displaced",
    },
    {
      repo: "duty-herdr",
      file: "src/input_guard/mod.rs",
      test: "null_question_release_requires_dead_recorded_owner",
    },
  ],
  "M-10-3": [
    { file: "guard-lifecycle.test.mjs", test: "M-10-3 (п.6): живой чужой владелец и чужая область не трогаются" },
    { file: "guard-fencing.test.mjs", test: "M-10-3 (п.9): release-intent tombstone и поздний acquire" },
    { file: "guard-finalizer-branches.test.mjs", test: "S2 (п.5): чужой guard_id" },
    { file: "guard-finalizer-branches.test.mjs", test: "S5 (п.5): живой чужой owner_pid" },
    {
      repo: "duty-herdr",
      file: "src/input_guard/mod.rs",
      test: "live_scope_conflict_and_guard_mismatch_do_not_change_guard",
    },
    {
      repo: "duty-herdr",
      file: "src/input_guard/mod.rs",
      test: "peer_pid_mismatch_is_rejected_before_guard_changes",
    },
    {
      repo: "duty-herdr",
      file: "src/input_guard/mod.rs",
      test: "live_owner_cannot_be_displaced_after_terminal_change",
    },
    {
      repo: "duty-herdr",
      file: "tests/input_guard.rs",
      test: "pane_process_guard_rpc_fencing_gate_and_wire_validation",
    },
    {
      repo: "duty-herdr",
      file: "tests/input_guard.rs",
      test: "operator_status_release_and_clear_preserve_live_owner_safety",
    },
  ],
  "M-10-4": [
    { file: "guard-lifecycle.test.mjs", test: "M-10-4 (п.6): мёртвый владелец" },
    { file: "guard-finalizer-branches.test.mjs", test: "S3 (п.5): input_guard_stale → suspended_dead_owner" },
    {
      repo: "duty-herdr",
      file: "src/input_guard/mod.rs",
      test: "dead_owner_is_implicitly_adopted_and_live_owner_cannot_be_displaced",
    },
    {
      repo: "duty-herdr",
      file: "src/input_guard/mod.rs",
      test: "releasing_one_of_two_questions_keeps_gate_closed",
    },
  ],
  "M-10-5": [
    {
      file: "guard-indication-restore.test.mjs",
      test: "восстановление на session_start: подтверждённый guard показывает «защищено Herdr»",
    },
    {
      file: "guard-indication-restore.test.mjs",
      test: "восстановление на session_start: неподтверждённый барьер — «изоляция не подтверждена»",
    },
    {
      file: "guard-indication-restore.test.mjs",
      test: "восстановление на session_start: старый Herdr — «без изоляции Herdr»",
    },
    {
      file: "guard-indication-restore.test.mjs",
      test: "убитый владелец + новый процесс: «защищено Herdr» и новый owner_pid",
    },
    {
      file: "guard-indication-restore.test.mjs",
      test: "/ask-user open по скрытому восстановленному вопросу: индикация сохраняется",
    },
    {
      file: "guard-indication-restore.test.mjs",
      test: "ответ в восстановленном диалоге снимает индикацию ожидания и guard",
    },
    {
      file: "guard-indication-restore.test.mjs",
      test: "смена поколения сессии: устаревшее «защищено Herdr» не переживает session_start",
    },
    {
      file: "guard-indication-restore.test.mjs",
      test: "abort execute() и /ask-user open: индикация восстанавливается по актуальному guard",
    },
  ],
  "S-01-1": [
    { file: "recovery.test.mjs", test: "S-01-1" },
    { file: "recovery.test.mjs", test: "чужой resolution через session_start" },
  ],
  "S-01-2": [
    { file: "recovery.test.mjs", test: "S-01-2" },
    { file: "recovery.test.mjs", test: "ошибка watcher" },
  ],
  "S-01-3": [{ file: "recovery.test.mjs", test: "S-01-3" }],
  "S-01-4": [{ file: "recovery.test.mjs", test: "S-01-4" }],
  "S-01-5": [{ file: "recovery.test.mjs", test: "S-01-5" }],
  "S-02-1": [
    { file: "recovery.test.mjs", test: "S-03-1" },
    { file: "herdr-pkg.test.mjs", test: "H-01-6" },
    { file: "recovery.test.mjs", test: "RPC-вопрос после restart доступен" },
  ],
  "S-02-2": [{ file: "recovery.test.mjs", test: "session_tree скрывает и возвращает overlay" }],
  "S-02-3": [{ file: "recovery.test.mjs", test: "S-02-3" }],
  "S-02-4": [{ file: "core.test.mjs", test: "R-02-2" }],
  "S-03-1": [{ file: "recovery.test.mjs", test: "S-03-1" }],
  "S-03-2": [{ file: "recovery.test.mjs", test: "возобновление на ветви без вопроса не открывает overlay" }],
  "S-03-3": [
    { file: "recovery.test.mjs", test: "S-03-3" },
    { file: "herdr-pkg.test.mjs", test: "S-03-3" },
  ],
  "S-04-1": [{ file: "recovery.test.mjs", test: "S-04-1" }],
  "S-05-1": [{ file: "recovery.test.mjs", test: "/ask-user answer в rpc" }],
  "S-05-2": [{ file: "recovery.test.mjs", test: "S-05-2" }],
  "S-06-1": [{ file: "recovery.test.mjs", test: "S-06-1" }],
  "S-07-1": [{ file: "recovery.test.mjs", test: "S-07-1" }],
  "S-07-2": [{ file: "session-herdr.test.mjs", test: "context-хука возвращает" }],
  "S-08-1": [{ file: "recovery.test.mjs", test: "S-08-1" }],
  "S-08-2": [{ file: "recovery.test.mjs", test: "S-08-2" }],
  "S-08-3": [{ file: "recovery.test.mjs", test: "S-08-3" }],
  "S-09-1": [{ file: "recovery.test.mjs", test: "S-09-1" }],
  "S-09-2": [{ file: "recovery.test.mjs", test: "S-09-2" }],
  "S-10-1": [{ file: "recovery.test.mjs", test: "S-10-1" }],
  "S-10-2": [{ file: "recovery.test.mjs", test: "S-10-2" }],
  "S-10-3": [{ file: "recovery.test.mjs", test: "S-10-3" }],
  "S-11-1": [{ file: "recovery.test.mjs", test: "S-11-1" }],
  "S-11-2": [{ file: "recovery.test.mjs", test: "S-11-2" }],
  "H-01-1": [{ file: "herdr-pkg.test.mjs", test: "H-01-1" }],
  "H-01-2": [{ file: "herdr-pkg.test.mjs", test: "H-01-2" }],
  "H-01-3": [{ file: "herdr-pkg.test.mjs", test: "H-01-3" }],
  "H-01-4": [{ file: "herdr-pkg.test.mjs", test: "H-01-4" }],
  "H-01-5": [{ file: "herdr-pkg.test.mjs", test: "H-01-5" }],
  "H-01-6": [
    { file: "herdr-pkg.test.mjs", test: "H-01-6" },
    { file: "herdr-pkg.test.mjs", test: "restore читает workspace из payload" },
  ],
  "H-02-1": [
    { file: "herdr-pkg.test.mjs", test: "H-02-1" },
    { file: "herdr-pkg.test.mjs", test: "restore читает workspace из payload" },
  ],
  "H-03-1": [{ file: "herdr-pkg.test.mjs", test: "H-03" }],
  "H-03-2": [{ file: "modes.test.mjs", test: "M-03-1" }],
  "H-04-1": [{ file: "herdr-pkg.test.mjs", test: "H-01-2 / H-04" }],
  "H-04-2": [{ file: "herdr-pkg.test.mjs", test: "H-01-4" }],
  "H-05-1": [{ file: "herdr-pkg.test.mjs", test: "H-05-1" }],
  "H-05-2": [{ file: "herdr-pkg.test.mjs", test: "H-05-2" }],
  "H-06-1": [
    {
      repo: "duty-herdr",
      file: "src/app/actions.rs",
      test: "pi_blocked_message_change_replaces_toast_with_full_message",
    },
    {
      repo: "duty-herdr",
      file: "src/terminal/state.rs",
      test: "pi_blocked_message_change_is_a_new_message_only_event",
    },
  ],
  "H-06-2": [
    {
      repo: "duty-herdr",
      file: "src/app/actions.rs",
      test: "pi_blocked_repeated_message_does_not_replace_toast",
    },
  ],
  "H-06-3": [
    {
      repo: "duty-herdr",
      file: "src/terminal/state.rs",
      test: "non_pi_source_blocked_message_change_is_not_a_new_event",
    },
  ],
  "H-07-1": [
    {
      repo: "duty-herdr",
      file: "src/app/actions.rs",
      test: "pi_blocked_message_change_is_silent_but_first_block_requests_sound",
    },
    {
      repo: "duty-herdr",
      file: "src/server/headless/tests/mod.rs",
      test: "message_only_pi_transition_forwards_needs_attention_without_request_sound",
    },
  ],
  "H-07-2": [
    {
      repo: "duty-herdr",
      file: "src/app/actions.rs",
      test: "pi_blocked_message_change_is_silent_but_first_block_requests_sound",
    },
    {
      repo: "duty-herdr",
      file: "src/server/headless/tests/mod.rs",
      test: "first_pi_block_transition_forwards_request_sound",
    },
  ],
  "H-08-1": [
    { file: "herdr-pkg.test.mjs", test: "H-05-2 / H-08" },
    {
      repo: "duty-herdr",
      file: "src/client/shell/notifications.rs",
      test: "multiline_notification_body_grows_with_content_and_preserves_lines",
    },
  ],
  "H-08-2": [
    { file: "herdr-pkg.test.mjs", test: "H-05-2 / H-08" },
    {
      repo: "duty-herdr",
      file: "src/client/shell/notifications.rs",
      test: "notification_body_overflow_shows_explicit_marker_within_area",
    },
  ],
  "H-08-3": [
    {
      repo: "duty-herdr",
      file: "src/app/actions.rs",
      test: "activate_pane_in_focused_workspace_moves_focus_like_pane_focus",
    },
  ],
  "H-08-4": [
    {
      repo: "duty-herdr",
      file: "src/app/actions.rs",
      test: "pi_blocked_message_change_replaces_toast_with_full_message",
    },
  ],
  "H-09-1": [
    {
      repo: "duty-herdr",
      file: "src/server/headless/tests/mod.rs",
      test: "notification_show_api_forwards_one_semantic_client_notification",
    },
  ],
  "H-09-2": [
    {
      repo: "duty-herdr",
      file: "src/server/headless/tests/mod.rs",
      test: "protocol wire fixtures",
    },
  ],
  "H-09-3": [{ file: "herdr-pkg.test.mjs", test: "H-09-3" }],
  "H-09-4": [
    { file: "guard-wire.test.mjs", test: "M-09-7 (п.1): invalid_request старого Herdr" },
    {
      repo: "duty-herdr",
      file: "src/api/schema/input_guard.rs",
      test: "protocol_version_remains_22",
    },
    {
      repo: "duty-herdr",
      file: "src/api/schema/input_guard.rs",
      test: "old_client_can_ignore_new_result_fields",
    },
    {
      repo: "duty-herdr",
      file: "src/api/schema/input_guard.rs",
      test: "error_body_has_only_code_and_message_for_guard_codes",
    },
    {
      repo: "duty-herdr",
      file: "src/input_guard/mod.rs",
      test: "reject_force_and_null_question_on_wire",
    },
    {
      repo: "duty-herdr",
      file: "src/input_guard/store.rs",
      test: "old_records_accept_new_outbox_fields_as_defaults",
    },
    {
      repo: "duty-herdr",
      file: "src/input_guard/prompt_outbox/tests.rs",
      test: "raw_prompt_schema_is_backward_compatible",
    },
  ],
  "I-01-1": [{ file: "package.test.mjs", test: "манифест объявляет полноценный пакет Pi" }],
  "I-02-1": [
    { file: "package.test.mjs", test: "собранная точка входа является ESM-расширением" },
    { file: "package.test.mjs", test: "команды сборки, проверки типов и тестов объявлены" },
  ],
  "I-04-1": [
    { file: "package.test.mjs", test: "README описывает установку" },
    { file: "loader-manifest-cli.test.mjs", test: "инструкция установки не предлагает собственный установщик" },
  ],
  "I-05-2": [{ file: "loader-manifest-cli.test.mjs", test: "проверки не изменяют settings.json" }],
  "X-01-1": [{ file: "core.test.mjs", test: "X-01-1" }],
  "X-01-2": [{ file: "core.test.mjs", test: "X-01-2" }],
  "X-01-3": [{ file: "core.test.mjs", test: "R-03-4" }],
  "X-01-4": [
    { file: "core.test.mjs", test: "X-01-4" },
    { file: "modes.test.mjs", test: "синхронный throw ctx.ui.custom" },
  ],
  "X-01-5": [{ file: "answer.test.mjs", test: "A-01-1 / A-06-1" }],
  "X-01-6": [{ file: "core.test.mjs", test: "X-01-6" }],
  "X-01-7": [{ file: "answer.test.mjs", test: "A-01-1 / A-06-1" }],
  "X-02-1": [{ file: "core.test.mjs", test: "X-02-1" }],
  "X-03-1": [{ file: "modes.test.mjs", test: "M-03-1" }],
  "X-03-2": [{ file: "core.test.mjs", test: "X-03-2" }],
  "X-03-3": [{ file: "recovery.test.mjs", test: "S-10-1" }],
  "X-04-1": [{ file: "modes.test.mjs", test: "X-04-1" }],
  "X-04-2": [
    { file: "recovery.test.mjs", test: "X-04-2" },
    { file: "guard-timeout.test.mjs", test: "X-04 (п.2): молчащий сокет — LegacyHandle по socket-timeout" },
    { file: "guard-timeout.test.mjs", test: "X-04 (п.2): ошибка release ставит запись с токеном попытки" },
    { file: "guard-timeout.test.mjs", test: "X-04 (п.2): session_start инвалидирует отложенную запись" },
  ],
  "X-05-1": [{ file: "modes.test.mjs" }],
  "X-05-2": [{ file: "core.test.mjs" }],
  "X-05-3": [{ file: "answer.test.mjs" }],
  "X-05-4": [{ file: "recovery.test.mjs" }],
  "X-05-5": [{ file: "herdr-pkg.test.mjs" }],
  "X-05-6": [
    { file: "loader-manifest-cli.test.mjs" },
    { file: "package.test.mjs" },
  ],
  "X-05-7": [
    { file: "scenarios.test.mjs" },
    { file: "cache-coverage.test.mjs" },
  ],
};

/**
 * Строит карту сценариев из текста спецификации.
 *
 * @param {string} specText Текст `spec.md`.
 * @returns {object} Карта с требованиями и сценариями.
 */
export function buildScenarioMap(specText) {
  const requirements = [];
  const scenarios = [];
  let currentRequirement = null;

  for (const line of specText.split("\n")) {
    const requirementMatch = line.match(REQUIREMENT_RE);
    if (requirementMatch) {
      currentRequirement = {
        id: requirementMatch[1],
        title: requirementMatch[2].trim(),
        interfaces: REQUIREMENT_INTERFACES[requirementMatch[1]] ?? [],
      };
      requirements.push(currentRequirement);
      continue;
    }
    const scenarioMatch = line.match(SCENARIO_RE);
    if (scenarioMatch) {
      const id = scenarioMatch[1];
      const title = scenarioMatch[2].trim();
      const live = title.includes(LIVE_MARK);
      const requirementId = id.replace(/-\d+$/, "");
      const interfaces =
        SCENARIO_INTERFACE_OVERRIDES[id] ??
        REQUIREMENT_INTERFACES[requirementId] ??
        [];
      scenarios.push({
        id,
        requirementId,
        title,
        live,
        interfaces,
      });
    }
  }
  return { requirements, scenarios };
}

/** Считает сводку по карте. */
export function summarize(map) {
  const byInterface = {};
  for (const name of INTERFACES) byInterface[name] = 0;
  let liveCount = 0;
  for (const scenario of map.scenarios) {
    if (scenario.live) liveCount += 1;
    for (const name of scenario.interfaces) {
      byInterface[name] = (byInterface[name] ?? 0) + 1;
    }
  }
  return {
    total: map.scenarios.length,
    live: liveCount,
    nonLive: map.scenarios.length - liveCount,
    byInterface,
  };
}

/** Проверяет карту на полноту и согласованность. Возвращает список ошибок. */
export function validateMap(map) {
  const errors = [];
  if (map.scenarios.length !== 181) {
    errors.push(`ожидалось 181 сценарий, получено ${map.scenarios.length}`);
  }
  const ids = new Set();
  for (const scenario of map.scenarios) {
    if (ids.has(scenario.id)) errors.push(`дубликат сценария ${scenario.id}`);
    ids.add(scenario.id);
    if (!scenario.requirementId) errors.push(`сценарий ${scenario.id} без требования`);
    for (const name of scenario.interfaces) {
      if (!INTERFACES.includes(name)) {
        errors.push(`сценарий ${scenario.id}: неизвестный интерфейс ${name}`);
      }
    }
  }
  for (const requirement of map.requirements) {
    if (!requirement.interfaces || requirement.interfaces.length === 0) {
      errors.push(`требование ${requirement.id} без интерфейсов проверки`);
    }
  }
  return errors;
}

/** Читает основную спецификацию пакета с диска. */
export function readSpec(root) {
  return readFileSync(
    resolve(root, "openspec/specs/pi-ask-user/spec.md"),
    "utf8",
  );
}

/**
 * Собирает имена тестов из файлов фальшивого набора.
 *
 * @param {string} root Корень пакета.
 * @returns {Array<{file: string, name: string}>}
 */
export function collectTestNames(root) {
  const names = [];
  for (const [file, relPath] of Object.entries(TEST_FILES)) {
    const text = readFileSync(resolve(root, relPath), "utf8");
    const testRe = /test\("([^"]+)"/g;
    let match;
    while ((match = testRe.exec(text))) {
      names.push({ file, name: match[1] });
    }
  }
  return names;
}

/**
 * Присоединяет карту проверок `SCENARIO_CHECKS` к каждому сценарию.
 *
 * @param {object} map Карта из `buildScenarioMap`.
 * @returns {object} Та же карта, но сценарии дополнены полем `checks`.
 */
export function attachChecks(map) {
  for (const scenario of map.scenarios) {
    scenario.checks = SCENARIO_CHECKS[scenario.id] ?? [];
  }
  return map;
}

/**
 * Проверяет, что каждый неживой сценарий имеет проверку и что локальные
 * проверки ссылаются на существующие имена тестов. Возвращает список ошибок.
 *
 * @param {object} map Карта из `buildScenarioMap` с `checks`.
 * @param {Array<{file: string, name: string}>} testNames Имена тестов.
 * @returns {string[]} Список ошибок.
 */
export function validateChecks(map, testNames) {
  const errors = [];
  const byFile = new Map();
  for (const entry of testNames) {
    const list = byFile.get(entry.file) ?? [];
    list.push(entry.name);
    byFile.set(entry.file, list);
  }
  for (const scenario of map.scenarios) {
    if (scenario.live) continue;
    const checks = scenario.checks ?? [];
    if (checks.length === 0) {
      errors.push(`сценарий ${scenario.id} без проверки`);
      continue;
    }
    for (const check of checks) {
      if (check.repo) continue; // внешняя проверка другого репозитория
      if (!check.file || !TEST_FILES[check.file]) {
        errors.push(`сценарий ${scenario.id}: неизвестный файл ${check.file}`);
        continue;
      }
      if (check.test) {
        const names = byFile.get(check.file) ?? [];
        if (!names.some((name) => name.includes(check.test))) {
          errors.push(`сценарий ${scenario.id}: тест «${check.test}» не найден в ${check.file}`);
        }
      }
    }
  }
  return errors;
}

/** Текстовый отчёт о соответствии сценариев внешним проверкам. */
export function renderReport(map) {
  const summary = summarize(map);
  const lines = [];
  lines.push(`Всего сценариев: ${summary.total}`);
  lines.push(`Живая приёмка (исключены): ${summary.live}`);
  lines.push(`Внешние проверки (фальшивый набор + манифест): ${summary.nonLive}`);
  lines.push("");
  lines.push("Интерфейсы внешних проверок:");
  for (const name of INTERFACES) {
    lines.push(`  ${name}: ${summary.byInterface[name]}`);
  }
  return lines.join("\n");
}

/**
 * CLI: `node scenario-map.mjs <корень> <выходной-json>`. Строит карту и
 * проверяет соответствие сценариев тестам; с выходным JSON — перегенерирует
 * `tests/scenarios.json`.
 */
export function main() {
  const root = process.argv[2] ?? process.cwd();
  const outPath = process.argv[3];
  const map = attachChecks(buildScenarioMap(readSpec(root)));
  const errors = validateMap(map);
  const checkErrors = validateChecks(map, collectTestNames(root));
  const all = [...errors, ...checkErrors];
  if (all.length > 0) {
    console.error("Ошибки карты сценариев:");
    for (const error of all) console.error(`- ${error}`);
    process.exitCode = 1;
    return;
  }
  const output = {
    generatedFrom: "openspec/specs/pi-ask-user/spec.md",
    summary: summarize(map),
    requirements: map.requirements,
    scenarios: map.scenarios,
  };
  if (outPath) {
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, JSON.stringify(output, null, 2), "utf8");
    console.log(`Карта сценариев записана в ${outPath}`);
  } else {
    console.log(renderReport(map));
  }
}

if (process.argv[1] && import.meta.url === new URL(`file://${resolve(process.argv[1])}`).href) {
  await main();
}
