# Tasks

## 1. Проверки рамки и тени (до реализации)

- [x] 1.1 Сначала расширить `createThemeDouble()` в
  `tests/harness/drivers/tui.mjs` методами окраски с распознаваемой
  маркировкой токенов `border`/`dim`, чтобы цвета были наблюдаемы в рендере.
  Затем добавить поведенческие тесты рендера через TUI-двойник для M-08-1:
  рамка цвета темы `border` и тень цвета `dim` видимы на ширинах
  20/40/80/200, рамка замкнута, строки содержимого заканчиваются правой
  боковой стороной, тень находится вне контура рамки, каждая строка
  укладывается в ширину, а перенесённое содержимое не усечено; только после
  подготовки оснастки проверить, что тесты падают на текущем коде.
- [x] 1.2 Добавить проверки M-08-2 и M-08-3: в режиме списка прокрутка
  длинного контекста клавишами `PageUp`/`PageDown` изменяет видимый фрагмент,
  затем открываются редактор и ввод текста; курсор внутри рамки, тень вне
  позиций текста, узкая ширина 20 с переносом длинных слов без пробелов;
  проверить падение на текущем коде.

## 2. Реализация рамки и тени

- [x] 2.1 Реализовать в `src/ui-tui.ts` рамку и псевдотень с цветами темы,
  внутренний перенос и `overlayOptions`; проверить прохождение тестов группы 1.
  Адаптировать существующие рендер-проверки `tests/harness/fake/modes.test.mjs`
  к строкам с рамкой: искать строки вариантов и маркер выбора внутри рамки, не
  ослабляя проверяемое поведение M-01-1…M-01-3 и не переименовывая тесты, на
  которые ссылается `SCENARIO_CHECKS`.
- [x] 2.2 Убедиться, что адаптация существующих рендер-проверок из 2.1
  выполнена до прогона `npm test`. Проверить существующие сценарии отрисовки
  из M-01/M-02 и перед коммитом группы на безголовом окружении выполнить
  `npm run build`, `npm run typecheck`, `npm test` и
  `openspec validate pi-ask-user --strict`; закоммитить группу только при
  успешных проверках.

## 3. Контрактные тесты изоляции и жизненного цикла (до реализации)

- [x] 3.1 Добавить mock Herdr на реальном временном Unix-сокете и тесты
  `[M-09-9]`: каждый запрос содержит `id`, метод ограничен пятью RPC
  `pane.input_guard.*`, `params` никогда не содержит `force`, ответы с чужим
  `id` отклоняются, `invalid_request` даёт `LegacyHandle`; проверить Unix и
  Windows `socketEndpoint`, условие `HERDR_ENV=1` + socket/pane env,
  `computeGuardId(paneId, scopeKey)` и неизменность `pending.json`. На реальном
  молчащем сокете при подменённых глобальных часах проверить socket deadline
  350/250 мс, отсутствие фонового `release` на ошибке `acquire`, отложенный
  `release` на lifecycle и `clocks.count() === 0` по `[X-04]`.
- [x] 3.2 Добавить тесты порядка `acquire` → `ctx.ui.custom` для
  `runInteractiveQuestion`, `restoreQuestion`, `openCurrentQuestion` и
  синхронного `restoreOnSessionStart`, буферизацию `setVisible`/`close`,
  `barrier_confirmed: false` и единый путь `already_released`. Покрыть
  `[M-09-5]`, `[M-09-6]`, `[M-09-8]`, `[M-09-10]`…`[M-09-14]`: abort и поздний
  `acquire` без `release`, потерянный ответ и release-intent, порядок
  persist/done/closeQuestion/onQuestionResolved/release, восстановленный
  диалог без watcher, ошибку persist и durable-гонку, S1–S6, per-attempt
  `question_token`, инвалидацию `pendingReleases` и серверный fencing старого
  `release` на независимых соединениях. Проверить падение на текущем коде.
- [x] 3.3 Добавить тесты `[M-10-1]`…`[M-10-4]` для всех пяти
  `session_shutdown` reason и reason-агностичного `session_start`: очистка
  `pendingReleases`/`questionTokens`, отсутствие `release` на shutdown, два
  прохода release/acquire в обоих порядках `active_questions`, чужой живой
  владелец и `scope_key`, бюджет ≤2 с и событие
  `herdr:ask_user_protection_ready`. Проверить работу вне Herdr и в не-TUI
  режимах без сетевого подключения.
- [x] 3.4 Добавить сквозные тесты `ui-tui.ts` с настоящим `StdinBuffer` для
  `[M-01-6]`, `[M-09-2]`, `[M-09-3]`: байтовые срезы paste, нормализация
  CRLF/CR/LF/TAB/U+2028/U+2029/C0/C1/DEL без вырезания ANSI-хвостов, trim
  только в пустом черновике, хвост после закрывающего маркера, предел 1 МиБ,
  пропуск paste в списке, один Enter, IME/удержание/суррогатные пары,
  Backspace/Ctrl+C/Escape и ноль вызовов `setEditorText`/`onTerminalInput`.
  Отдельно проверить `submitting`/`submitError` и отсутствие
  `unhandledRejection`; подтвердить падение новых проверок на текущем коде.

## 4. Клиент guard и синхронный фасад

- [x] 4.1 Реализовать `src/input-guard.ts`: request/response с `id` и чтением
  до `\n`, один сокет на RPC, `Set` ровно из пяти методов, условие включения
  по Herdr env, Unix socket и named pipe endpoint дословно по integration,
  `socket.setTimeout` 350 мс для `acquire`/`adopt` и 250 мс для
  `release`/`detach`/`status`, fail-open на `invalid_request`/timeout/
  `ECONNREFUSED`/`ENOENT`, без глобальных таймеров и без `force`. Реализовать
  `computeGuardId` как `"g-"` + 48 hex SHA-256 от `${paneId}\0${scopeKey}`
  без изменений `store.ts`/`pending.json`; проверить тесты 3.1.
- [x] 4.2 Реализовать в `src/interactive.ts` синхронную по возврату
  `openTuiQuestionGated(pi, herdr, controller, ctx, route, question): TuiSession`
  с внутренним `await acquire` до `openTuiQuestion`/`ctx.ui.custom`,
  буферизацией `setVisible`/`close`, проверкой `sessionEpoch`, выбором
  GuardHandle/LegacyHandle и индикацией барьера. Добавить per-attempt
  `question_token`, фоновый `release` при `barrier_confirmed: false` либо при
  закрытии фасада только при durable `readResolution`, единый путь
  `already_released` и удаление `pendingReleases[question_id]` при активном
  `acquire`/`adopt`. Заменить вызовы в `restoreQuestion`,
  `openCurrentQuestion`, `runInteractiveQuestion` без перевода внешних путей и
  `restoreOnSessionStart` в `async`; проверить тесты 3.2 и typecheck.

## 5. Paste, финализация и восстановление

- [x] 5.1 Внести в `src/ui-tui.ts` две логические правки: обработку
  `\x1b[200~…\x1b[201~` с `normalizeFreeAnswerPaste`, частями, рекурсией
  хвоста, пределом 1 МиБ и очисткой состояния; опциональный
  `onSubmitAnswer?: (payload: AcceptPayload, closeOverlay: (value: TuiOutcome)
  => void) => void | Promise<void>` с идемпотентным `closeOverlay`, fallback на
  прежний `done`, `submitting` в `finally` и `submitError`. Сохранить обычный
  ввод и один Enter без карантина; проверить тесты 3.4 и существующие unit-тесты
  компонента.
- [x] 5.2 Реализовать единый идемпотентный по `resolution_id`
  `finalizeResolvedQuestion` только после durable resolution: закрытие handle,
  `closeQuestion` → `onQuestionResolved`/`HerdrBlockedController` → `release`
  с общим `guard_id`, `owner_pid=process.pid` и токеном попытки. Подключить
  `completeActiveResolution`, `completeResolutionWithoutActive` (включая вызов
  самим `onSubmitAnswer` без активного waiter до `closeOverlay`), recovery
  `completeProjection`, `acceptExternalResolution`/`checkLifecycleResolution`;
  реализовать S1–S6, tokenless S4 только для durable-разрешённого вопроса и
  `pendingReleases` с ретраями на `turn_start`/`agent_end`. Проверить тесты 3.2.
- [x] 5.3 Реализовать обработку всех пяти `session_shutdown` reason без
  `release` и только с best-effort `detach`, инвалидацию карт в начале shutdown
  и startup, reason-агностичный `async session_start` reconcile в два прохода
  по `status.guard.active_questions`/`readResolution`, per-attempt токены,
  бюджет ≤2 с с фоновым остатком и `herdr:ask_user_protection_ready`. Добавить
  индикацию «защищено Herdr» / «изоляция не подтверждена» / «без изоляции
  Herdr» в статусе/виджете; проверить тесты 3.2–3.3.

## 6. Парные изменения Herdr и duty

- [x] 6.1 В Herdr реализовать `InputOrigin` без `Default` с `ActorInternal` и
  `SyntheticForce`, `SyntheticInputGate`, предикат по `(closed, write_epoch)`,
  все точки фильтрации Unix и физическую линеаризацию единственного
  `O_NONBLOCK write(2)` в `unix.rs:1233`; control-барьеры под `guard_store` +
  `wake_actor()`, Windows FIFO `InputGuardBarrier` ≤150 мс, различие
  `input_guard_active`/`input_guard_cancelled_inflight` и неизменный
  `ErrorBody {code,message}`. Выполнить инвентарь путей записи и тесты
  `AIG-1`…`AIG-3`, `AIG-8` из §12.2 финального проекта, включая `cargo test`.
- [x] 6.2 В Herdr реализовать пять `pane.input_guard.*`, три состояния guard,
  общий `guard_id`, tombstones/release-intent, per-attempt `question_tokens`,
  implicit-adopt, политику `reconcile_stale`, `deny_unknown_fields` без
  публичного `force`, `server_force_clear` для операторского clear, inline
  liveness + sweep 2 с и persistence без TTL. Реализовать durable outbox и
  integration v11 с `pi.sendMessage` в idle и persisted ack по JSONL; прогнать
  контракты `AIG-4`…`AIG-7`, `[H-09-4]`, тесты §12.2–12.3 и
  `openspec validate herdr-input-guard-outbox --strict` в Herdr.
- [x] 6.3 В `duty` реализовать `herdr_prompt.py` с read-only capability probe,
  стабильным `delivery_id`, sticky `structured_attempted`, durable enqueue без
  legacy fallback после начала structured-попытки, per-parent lock и retry
  owner; обработать guard/blocked в `nudge`/`cmd_start`, запреты force и guard
  CLI для воркеров, документацию оператора. Прогнать тесты §12.4, включая
  потерянный enqueue без дубля, `submitted_unconfirmed`, Windows pipe и
  `deliver --pending`.

## 7. Карта сценариев и пакетная регрессия

- [x] 7.1 После переноса дельты в основную спецификацию отдельной операцией
  OpenSpec sync обновить `tests/harness/drivers/scenario-map.mjs`: интерфейсы
  `['tui']` для M-08 и `['tui', 'herdr']` для M-09/M-10, реальные проверки
  M-08-1…M-08-3, M-09-1…M-09-14, M-10-1…M-10-4, M-01-6 и H-09-4 в
  `SCENARIO_CHECKS`, допустимые `TEST_FILES` и ожидаемое общее число сценариев
  180 (172 автоматических и 8 живых приёмок). Обновить счётчики и заголовки
  `tests/harness/fake/scenarios.test.mjs`, сверить блоки main spec с дельтой,
  перегенерировать `npm run test:scenarios -- . tests/scenarios.json` и
  проверить `npm run test:scenarios` и `npm test`.
  > **Примечание.** Дельта перенесена в `openspec/specs/pi-ask-user/spec.md`
  > отдельной операцией sync; блоки M-01, H-09, M-08, M-09 и M-10 совпадают с
  > дельтой дословно, прежние проверки не ослаблены. Фактическое число
  > сценариев после sync — **181** (173 автоматические проверки и 8 живых
  > приёмок), а не 180: группа 9 добавила в дельту сценарий `[M-10-5]`
  > (индикация режима защиты), которого не было в таблице `design.md` при
  > формулировке задачи. Он покрыт реальными проверками
  > `guard-indication-restore.test.mjs`; проверки `[X-04]` транспортного
  > клиента (`guard-timeout.test.mjs`) дополнительно отнесены к `[X-04-2]`.
- [x] 7.2 Прогнать `npm run build`, `npm run typecheck`, `npm test`,
  `npm run test:scenarios`, `openspec validate pi-ask-user-dialog-ui --strict`,
  `openspec validate pi-ask-user --strict`, `openspec validate --specs --strict`
  и `git diff --check`; исправить регрессии до зелёного результата без ослабления
  прежних проверок.

## 8. Живые приёмки и финальный gate

- [x] 8.1 В отдельном тестовом Herdr-воркспейсе с собранными Herdr,
  integration v11 и пакетом из worktree выполнить живые PTY-приёмки §12.5:
  видимый и скрытый диалог против внешних `send-text`/`send-keys`/`pane run`/
  raw `agent prompt`, пользовательский paste/IME, ответ и порядок release,
  непрерывный пробник во время `reload`/`new`/`resume`/`fork`, сквозную
  доставку `duty` до persisted, `kill -9` с reconcile и fencing/tombstone.
  Использовать только интерактивный Pi, не выполнять `pi --print`/`-p`,
  установку/удаление пакета или изменение основного checkout.
  > **Примечание.** Живые PTY-приёмки §12.5 п. 1–10 выполнены в `rollout-live2`
  > на интерактивных Pi в изолированной Wayland-сессии (артефакты: Herdr
  > `e660bbff`, пакет `85713ed`, duty `13bb4bc`); доказательства и логи —
  > `/home/mne/work/pets/pi-ask-user.work/results/rollout-live2/report.md`
  > (§3). Оговорки отчёта: живой IME в headless Wayland недоступен,
  > `/reload` при видимом диалоге ограничен Pi 1.12.0 (проверен эквивалентный
  > путь), `resume`/`fork` и шаг 8 `[M-10-4]` живьём не выполнялись — эти
  > случаи покрыты фальшивым набором.
- [x] 8.2 Проверить кросс-версионную матрицу: новый пакет + Herdr 0.9.5,
  новый Herdr + старый пакет + integration v10, новый Herdr + новый пакет +
  integration v10 и новый сервер + старый CLI. Зафиксировать fail-open UI,
  полную защиту без зависимости от integration, отсутствие дублей/потерь,
  `PROTOCOL_VERSION=22` и прежние wire fixtures; затем повторить
  `openspec validate pi-ask-user-dialog-ui --strict` с 0 errors/0 warnings.
  > **Примечание.** Матрица пройдена 4/4 (C1–C4) в `rollout-live2` (п. 9 в §3
  > отчёта): новый пакет + Herdr 0.9.5 — `invalid_request` → `LegacyHandle`,
  > fail-open UI с индикацией «без изоляции Herdr», paste и один Enter; новый
  > Herdr + старый пакет + v10 — legacy-ветка без guard-RPC; v10 → v11 с
  > `/reload` — `structured_consumer: true`; новый сервер + старый CLI —
  > обычные команды работают, на защищённой панели `input_guard_active`.
  > `PROTOCOL_VERSION=22`, неизменность `ErrorBody` и прежних wire fixtures
  > закреплены тестами Herdr и учтены в карте сценариев `[H-09-4]`.
- [x] 8.3 Выполнить независимое ревью изменения по правилам проекта и
  исправить блокирующие находки; повторить проверки 7.2 и необходимые живые
  приёмки после правок, записав результаты в итоговый отчёт реализации.

## 9. Индикация режима защиты на восстановительных путях

- [x] 9.1 Добавить поведенческие тесты индикации режима защиты на всех
  восстановительных путях (`session_start` reconcile + `restoreQuestion`,
  `/ask-user open`, убитый владелец + новый процесс, abort `execute()`,
  неподтверждённый барьер, старый Herdr, снятие индикации после ответа,
  смена поколения сессии) и проверить их падение на текущем коде.
- [x] 9.2 Сделать единственным источником режима защиты состояние
  guard-сессии (`getProtectionMode`), снимать режимы вместе с поколением
  сессии и при финализации вопроса, восстанавливать индикацию ожидания в
  `restoreQuestion`/`openCurrentQuestion`/`rememberQuestion` и в ветви без
  записи вопроса (`S-03-2`); прогнать `npm run build`, `npm run typecheck`,
  `npm test`, `openspec validate pi-ask-user-dialog-ui --strict`.

## Workflow follow-up

- После выполненного ранее sync, зелёных проверок и независимого ревью
  выполнить архивирование как отдельный шаг OpenSpec; оно не является задачей
  внутри изменения.
