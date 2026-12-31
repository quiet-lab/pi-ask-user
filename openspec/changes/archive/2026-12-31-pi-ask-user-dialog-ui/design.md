# Design

## Context

См. `proposal.md` — «Why». `AskUserTuiComponent` (`src/ui-tui.ts`) рисует
текстовые строки без границ, а `ctx.ui.custom` вызывается с `overlay: true`
без `overlayOptions`. Внешние команды Herdr сейчас могут записывать
синтетический ввод в PTY панели во время ожидания вопроса. Пакет не знает
источник байтов после их доставки в TUI, поэтому надёжная изоляция возможна
только на транспорте Herdr. Пакет при этом должен оставаться совместимым с
текущим Pi 1.12.0, старым Herdr и синхронными путями восстановления вопроса.

## Goals / Non-Goals

**Goals:**
- Замкнутая рамка и псевдотень внутри рендера компонента без новых
  зависимостей; корректная ширина и перенос на 20–200 колонках.
- Транспортная изоляция `Synthetic`-ввода на время нерешённого вопроса, включая
  скрытый overlay, abort `execute()` и смену сессии; детерминированное
  восстановление guard и конечный fail-open UI.
- Сохранение пользовательского ввода, рабочий bracketed paste в свободном
  ответе и строгий порядок durable resolution → закрытие overlay → учёт ответа
  → `release`.
- Сохранение существующих сценариев M-01…M-06, неизменного `PROTOCOL_VERSION`
  и нулевого числа глобальных таймеров пакета.

**Non-Goals:**
- Изменение Pi, `pi-tui`, `pi-coding-agent`, существующих публичных сигнатур
  восстановления, `pending.json` и `store.ts`.
- Пакетные фильтры клавиш, перехват `onTerminalInput`, очистка основного
  редактора, автоматическая досылка Enter и эвристики определения источника
  пользовательского ввода.
- Защита от прямой записи в `/dev/pts/N`, ввода уровня ОС и явного
  операторского `--force`; эти действия находятся вне гарантии пакета.

## Decisions

- **Рамка и тень — часть строк `render(width)`.** Компонент резервирует одну
  колонку справа и одну строку снизу под псевдотень (`░`, цвет `dim`), рисует
  рамку символами Unicode box-drawing (`╭─╮│╰╯`, цвет `border`) и переносит
  содержимое по внутренней ширине `width - рамка - тень`. Строка содержимого
  заканчивается правой боковой стороной рамки; колонка тени следует после неё,
  вне замкнутого контура и позиций текста. Токены `border`/`dim` подтверждены
  в API темы Pi 1.12.0; при реализации сверить `theme.fg(color, text)`.
  Альтернатива через `Box`/`BorderedLoader` отвергнута: тень и обрезка по
  ширине всё равно требуют собственной раскладки строк. Для ширины меньше 8
  колонок рамка упрощается до углов/сторон без потери ширины.
- **`overlayOptions` центрируют диалог и ограничивают размер.** Задаются
  `anchor: "center"`, ширина в процентах с минимальной шириной и ограничение
  `maxHeight`, чтобы рамка и тень помещались в терминал; точные значения
  подбираются при проверке на ширинах 20/40/80/200 и не меняют внешний
  контракт.

## Изоляция ввода Herdr (`M-09`, `M-10`) и порядок финализации вопроса

### 1. Транспортная граница гарантии Herdr

- Herdr вводит `InputOrigin` без `Default`: `UserAttach`, `Synthetic`,
  `SyntheticForce`, `RecoveryControl`, `ActorInternal`. Блокируются только
  `Synthetic` и, на enqueue, `RecoveryControl`; физический ввод пользователя,
  ответы терминала/служебные записи актора и аудируемый операторский force
  не блокируются. Ответы терминала и size-report получают `ActorInternal`,
  хотя используют общий `pending_writes`.
- Авторитетный предикат после enqueue:
  `synthetic_blocked_now(cmd.gate_epoch, inner) = inner.closed ||
  cmd.gate_epoch != inner.write_epoch`. `write_epoch` меняется только при
  реальной смене `closed`. Каждая `Synthetic` команда ставится под `gate.inner`
  через неблокирующий `try_send` (Unix) либо `send` в unbounded канал (Windows);
  `Full` означает `pty_input_queue_full`. `send().await`, `blocking_send` и
  ожидания под мьютексом запрещены.
- Фильтрация Unix выполняется при enqueue, в `handle_data_command`,
  `drain_user_input_during_submission`, `flush_pending_writes_once`,
  `start_submission_enter` и echo-retry. Единственная физическая запись PTY
  master (`unix.rs:1233`) линеаризуется секцией `gate.inner`, объединяющей
  проверку `(closed, write_epoch)` и один `O_NONBLOCK` `write(2)`; обработка
  результата и очередей идёт после освобождения мьютекса. Поэтому `acquire` на
  Unix возвращает `barrier_confirmed: true` сразу после sidecar-коммита и
  установки `closed=true`, без actor-ack.
- `Activate`/`Deactivate` ставятся в unbounded `control_tx` строго под
  `guard_store`, затем вызывается `wake_actor()`. Актор не хранит локального
  кэша флага, читает общий `Arc<SyntheticInputGate>` и не захватывает
  `guard_store`/`user_writes`. `Activate` быстро отменяет начатую synthetic
  submission и очищает очереди; `Deactivate` удаляет устаревшие поколения.
- На Windows `write_and_flush` идёт вне мьютекса. Физическую границу даёт
  FIFO `InputGuardBarrier` в `write_tx`: `run_writer` подтверждает его после
  всех предшествующих записей. `acquire` ждёт ack через `recv_timeout(150 мс)`
  вне мьютексов; при неподтверждении возвращает активный guard с
  `barrier_confirmed: false`, а пакет открывает `LegacyHandle` и запускает
  фоновый `release`.
- `input_guard_active` возвращается только синхронно до постановки команды в
  очередь и означает 0 принятых элементов всего вызова. Любая отмена/отброс
  уже принятой посылки завершает caller кодом
  `input_guard_cancelled_inflight`; автоматический повтор по нему запрещён.
  `ErrorBody` остаётся строго `{code, message}` без `partial`/`data`.

### 2. Жизненный цикл guard на сервере

- Персистируемых статусов ровно три: `active`, `suspended_dead_owner`,
  `released`. TTL вопроса нет. Liveness `(owner_pid, owner_start_time)`
  проверяется inline на guard RPC и связанных путях Herdr плюс фоновым sweep
  каждые 2 с. Смерть владельца сохраняет `closed=true` для `Synthetic`, но
  разрешает `RecoveryControl`; outbox остаётся удержанным.
- `guard_id` общий для `(pane_id, scope_key)` и всех `active_questions` одной
  записи guard: `"g-" + sha256(paneId + "\0" + scopeKey).slice(0, 48)`.
  Он вычисляется без записи в `pending.json`; `scope_key` стабильно выводится
  из маршрутного `stateDir`. `release` одного вопроса не открывает гейт, пока
  другие `active_questions` остаются.
- Tombstone предотвращает позднее закрытие гейта запоздавшим `acquire`.
  Release-intent tombstone закрывает обратную гонку «release раньше первого
  acquire» и не меняет активный вопрос с другим токеном. При мёртвом владельце
  `acquire` выполняет implicit-adopt новому живому процессу панели.
- `reconcile_stale: true` применяется при мёртвом записанном владельце; от
  самого живого записанного владельца он выполняется как обычный `release`
  с проверкой токена. Живой чужой владелец не снимается и не вытесняется.
  Вызывающий `owner_pid` проверяется на принадлежность процессу панели, а на
  поддерживаемых Unix-сокетах — по peer pid.
- Публичный RPC `release` не содержит поле `force`; структура params имеет
  `#[serde(deny_unknown_fields)]`. Операторская очистка — только внутренняя
  `server_force_clear`, вызываемая локальным CLI
  `herdr pane input-guard clear` с audit. Пакет и `duty` не передают `force`.

### 3. Клиент пакета и совместимость протокола

- `src/input-guard.ts` включается только при `HERDR_ENV === "1"`, непустых
  `HERDR_SOCKET_PATH` и `HERDR_PANE_ID`. Белый список ровно из пяти методов:
  `pane.input_guard.acquire`, `.adopt`, `.release`, `.detach`, `.status`.
  Другие методы, outbox RPC и `pane.report_agent*` клиенту недоступны.
- Одно соединение обслуживает один запрос. Запрос содержит уникальный `id`,
  `method`, `params`; ответ читается до `\n`, сверяется `id` и выбирается ветка
  `result` либо `error`. `ErrorBody` не меняется. Старый Herdr отвечает
  `invalid_request`, что переводит UI в fail-open.
- Endpoint повторяет официальную integration дословно, включая named pipe на
  Windows:

  ```ts
  const socketPath = process.env.HERDR_SOCKET_PATH;
  const socketEndpoint =
    process.platform === "win32" && socketPath ? `\\\\.\\pipe\\${socketPath}` : socketPath;
  ```

- Используется `socket.setTimeout`: 350 мс для `acquire`/`adopt`, 250 мс для
  `release`/`detach`/`status`. Это транспортный fail-open deadline защитного
  RPC, а не таймаут ожидания ответа пользователя. Глобальные
  `setTimeout`/`setInterval` пакетом не вызываются, поэтому `[X-04]` остаётся
  дословно прежним, включая существующие проверки подменённых часов.
- Формулировка main-спеки `[H-09]` «JSON API ответа» уточнена как «прежние
  JSON API ответы»: ответы существующих методов и `ErrorBody` не меняются;
  добавляются только аддитивные новые RPC и опциональные поля новых ответов с
  `skip_serializing_if`. `PROTOCOL_VERSION=22`, манифесты и прежние wire
  fixtures остаются неизменными.

### 4. Синхронный фасад показа и выбор режима

- `openTuiQuestionGated(pi, herdr, controller, ctx, route, question):
  TuiSession` в `src/interactive.ts` синхронно возвращает фасад. Внутри него
  выполняется `await inputGuard.acquire` строго до синхронного
  `openTuiQuestion` и `ctx.ui.custom` (`src/ui-tui.ts`). Внешние сигнатуры и
  синхронность `openTuiQuestion`, `restoreQuestion`, `openCurrentQuestion` и
  `restoreOnSessionStart` не меняются; `src/recovery.ts` продолжает штатно
  вызывать `syncOverlayVisibility()`.
- Фасад буферизует `desiredVisible` и `close` до появления `inner`, реализует
  `outcome`, `close`, `setVisible`, `isHidden`, `focus` и после каждого `await`
  проверяет `sessionEpoch`. `onQuestionCreated` остаётся на прежнем месте.
- Защищённый `GuardHandle` монтируется только при `state === "active"`,
  `already_released !== true` и `barrier_confirmed === true`. При
  `barrier_confirmed: false` сразу монтируется `LegacyHandle` с индикацией
  «изоляция не подтверждена» и запускается фоновый `release` той же попытки;
  после успешного снятия индикация становится «без изоляции Herdr». На ошибке
  или таймауте `acquire` фоновый `release` не запускается.
- При `already_released` используется единый путь: при durable resolution
  повторный overlay не монтируется, активный waiter получает реальный исход,
  проекцию выполняет recovery; `AcceptPayload` из `Resolution` не синтезируется.
  При аномальном tombstone без resolution показывается `LegacyHandle` без
  повторного `acquire` и без `release`.

### 5. Ответ, финализатор и fencing

- Канонический опциональный колбэк:

  ```ts
  onSubmitAnswer?: (
    payload: AcceptPayload,
    closeOverlay: (value: TuiOutcome) => void,
  ) => void | Promise<void>
  ```

  Отдельного `onSubmitError` нет. Компонент владеет `submitting`, сбрасывает
  его в `finally`, при reject показывает `submitError` и оставляет диалог
  открытым. `closeOverlay` — идемпотентная обёртка `TuiSession.close`, не
  допускающая второго `done()`.
- Обычный порядок: durable `acceptAnswer` → `done()` через `closeOverlay` →
  `closeQuestion`/`HerdrBlockedController.onQuestionResolved` → `release`.
  Единый идемпотентный по `resolution_id` `finalizeResolvedQuestion` гарантирует
  закрытие handle и используется в `completeActiveResolution`,
  `completeResolutionWithoutActive`, recovery `completeProjection`,
  `acceptExternalResolution` и отложенной проекции. Отложенное снятие
  `herdr:blocked` по `[H-04]` не задерживает `release` input guard.
- В восстановленном диалоге без активного `execute()` сам `onSubmitAnswer` до
  `closeOverlay` вызывает `completeResolutionWithoutActive`; завершение и
  `release` не зависят от watcher. При `already_answered`/`withdrawn` побеждает
  durable-файл, внешний исход проецируется штатным recovery без подмены его
  пользовательским payload.
- Abort `execute()` без resolution, скрытие overlay и поздний активный ответ
  `acquire` после закрытия фасада не снимают guard и не создают tombstone.
  Фоновый `release` закрытого до монтирования фасада допустим только при
  наличии durable resolution. Повторное `/ask-user open` подтверждает тот же
  вопрос новой попыткой.
- `question_token` — новый `randomUUID()` на каждую попытку `acquire`/`adopt`.
  Финализатор использует последний выданный токен вопроса; фоновые и отложенные
  `release` — токен своей попытки. Сервер отвергает уже отправленный старый
  `release(Q,T1)` после нового `acquire(Q,T2)` кодом `input_guard_stale` без
  изменения guard/tombstone.
- На `input_guard_stale`/`input_guard_owner_alive` финализатор один раз читает
  `status` и выбирает S1–S6: уже снят/чужая область/мёртвый владелец/свой
  живой владелец/чужой живой владелец/недоступный status. Слепого
  `reconcile_stale` нет. В S4 durable-разрешённый вопрос снимается одним
  обычным `release` без токена; нерешённый fail-open `release` терминально не
  повторяется. Удаление записи S4 выполняется только при совпадении токена.
- `pendingReleases` хранит `guardId`, `questionToken`, `reconcileTried`,
  `staleChecked`; повторы идут на `turn_start`/`agent_end` без глобальных
  таймеров и с тем же токеном. Записи инвалидируются на `session_start` до
  reconcile, на `session_shutdown` и при успешном `acquire`/`adopt` того же
  вопроса. Последняя инвалидация — оптимизация; безопасность обеспечивает
  серверный per-attempt fencing. `setEditorText` и авто-досылка Enter не
  используются.

### 6. Сессии, скрытый диалог и внешнее разрешение

- `session_shutdown` обрабатывает все пять причин: `quit`, `reload`, `new`,
  `resume`, `fork`. Сначала инвалидируются `pendingReleases`/`questionTokens`.
  Без durable resolution `release` не вызывается; для живых teardown применяется
  best-effort `detach{session_teardown}`, для `quit` — `detach{process_exit}`.
  Ни один `detach` не открывает гейт живого нерешённого вопроса.
- Reason-агностичный `session_start` reconcile использует
  `status.guard.active_questions`, `scope_key`, `state` и `readResolution`.
  Сначала инвалидируются отложенные записи прошлого поколения. Pass R снимает
  разрешённые вопросы: `reconcile_stale: true` при `suspended_dead_owner`,
  обычный `release` при живом текущем владельце с токеном, если он есть в карте
  (на `session_start` карта пуста, поэтому без токена); живой чужой владелец не
  трогается. Pass A затем выполняет `acquire`/adopt нерешённых с новым токеном
  на каждую попытку. Такой порядок исключает залипание разрешённого вопроса
  после implicit-adopt соседнего.
- Последовательный reconcile имеет бюджет ≤2 с; остаток переносится в фон без
  потери гарантии, поскольку фасад сам делает `acquire` до overlay. После
  обработчика эмитится `herdr:ask_user_protection_ready`.
- Скрытый по Escape вопрос сохраняет guard и `herdr:blocked`; физический набор
  в основном редакторе остаётся доступным, synthetic-ввод блокируется Herdr.
  Внешнее durable resolution и `acceptExternalResolution` закрывают overlay и
  запускают финализатор, даже если проекция в исходную ветвь отложена.

### 7. Paste в свободном ответе и fail-open UX

- `src/ui-tui.ts` получает только две логические правки: обработку bracketed
  paste и submit-колбэк. Редактор распознаёт `\x1b[200~…\x1b[201~`, поддерживает
  прямые частичные вызовы, рекурсивно обрабатывает хвост после маркера и имеет
  предел 1 МиБ со сбросом накопленного текста. В списке paste пропускается, а
  хвост обрабатывается штатно; при смене режима и hide состояние очищается.
  Это не фильтр источника ввода: быстрый набор, IME, удержание клавиш и прочий
  пользовательский ввод не отбрасываются.
- `normalizeFreeAnswerPaste`: CRLF → один пробел; одиночные CR/LF/TAB и
  U+2028/U+2029 → пробел; прочие C0, C1 и DEL удаляются; ANSI-хвосты не
  вырезаются, Unicode и суррогатные пары сохраняются. Сама функция не делает
  `.trim()`: обрезка краёв применяется только при вставке в пустой черновик.
  Следующий одиночный Enter сразу подтверждает непустой ответ (`[M-09-2]`,
  `[M-01-6]`).
- `LegacyHandle` всегда оставляет диалог работоспособным при старом Herdr, вне
  Herdr, конфликте владельца/области и сетевой ошибке. Статус/виджет показывает
  «защищено Herdr», «изоляция не подтверждена» или «без изоляции Herdr»;
  никакой ложной гарантии в деградированном режиме нет.

### 8. Доставка сообщений `duty`

На уровне наблюдаемого UX `duty` помещает событие в durable outbox Herdr со
стабильным `delivery_id`. Outbox ждёт закрытия guard; официальная integration
доставляет запись через `pi.sendMessage` только в `idle`, сохраняя её в истории
сессии. Статус `persisted` подтверждается только после чтения соответствующей
строки session JSONL на диске, а повторный enqueue с тем же `delivery_id` не
создаёт дубль. Детальные транспортные и outbox-контракты, дедупликация и
liveness принадлежат спецификациям Herdr; пакет обращается только к своим пяти
guard RPC и не управляет pump.

### 9. Модульная декомпозиция и наблюдаемость

- Общее состояние поколения сессии, отложенных `release`, токенов попыток,
  единого финализатора и `session_start`-reconcile вынесено в отдельный модуль
  пакета (`src/guard-session.ts`), а не в точечные правки `src/interactive.ts`.
  Это инженерная декомпозиция: внешние сигнатуры `openTuiQuestion`,
  `restoreQuestion`, `openCurrentQuestion` и `restoreOnSessionStart` остаются
  синхронными и прежними, а `src/recovery.ts` получает только аддитивные вызовы
  финализатора. Контракт поведения от этого не меняется.
- Публичная точка входа пакета дополнительно экспортирует чистые функции
  (`computeGuardId`, `computeScopeKey`, построение endpoint,
  `normalizeFreeAnswerPaste`) и клиент guard. Это диагностический/тестовый API
  для внешних поведенческих проверок, а не контракт для других расширений;
  новых RPC, полей протокола и глобальных таймеров он не добавляет.
- Рамка и тень `M-08` при ширине терминала меньше 4 колонок вырождаются в
  горизонтальные линии без тени; поведение вне диапазона 20–200 колонок
  требованием `[M-08]` не специфицируется.

## Risks / Trade-offs

- [Старый или недоступный Herdr не даёт транспортной изоляции] → диалог всегда
  открывается fail-open с честной индикацией; эвристики ввода не возвращаются.
- [Windows writer не подтверждает барьер за 150 мс] → `LegacyHandle` и фоновый
  `release`; защищённый режим не объявляется без `barrier_confirmed: true`.
- [Guard переживает abort и скрытие] → synthetic-ввод и outbox остаются
  удержанными до ответа, внешнего resolution или reconcile; это осознанная
  цена защиты нерешённого вопроса.
- [Ширина 20 колонок оставляет мало места содержимому] → внутренний перенос
  сохраняет строки, прокрутка контекста остаётся доступной; проверки M-08
  контролируют отсутствие обрезания и переполнения.
- [Доставка outbox начинается после ответа и может создать последовательные
  ходы модели] → FIFO и `delivery_id` сохраняются, склейка сообщений и запись
  поверх открытого диалога не применяются.

## Внешние интерфейсы проверки

| Требование | Сценарии | Внешний интерфейс проверки |
| --- | --- | --- |
| M-01 | M-01-1…M-01-6 | tui |
| M-08 | M-08-1…M-08-3 | tui |
| M-09 | M-09-1…M-09-14 | tui, herdr |
| M-10 | M-10-1…M-10-5 | tui, herdr |
| H-09 | H-09-1…H-09-4 | herdr |
