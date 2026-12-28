# Правила репозитория pi-ask-user

- Рабочая ветвь разработки — `pi-ask-user-dialog`; коммиты с русскими
  сообщениями, без push без отдельного решения.
- Весь собственный код пакета — TypeScript на Node.js. Исходники лежат в
  `src/`, собранные JS — в `dist/`; `pi.extensions` указывает на собранный
  файл.
- Пакет устанавливается и удаляется только штатными командами Pi:
  `pi install /home/mne/work/pets/pi-ask-user`, `pi list`,
  `pi remove /home/mne/work/pets/pi-ask-user`, `pi update --extensions`.
  Собственный установщик, символьные ссылки и ручная правка
  `~/.pi/agent/settings.json` запрещены.
- Не изменять release Pi, общие настройки Pi и другие репозитории.
- Пакеты хоста Pi перечисляются в `peerDependencies` с диапазоном `*` и не
  попадают в `dependencies`. TypeScript и типы Node — в `devDependencies`.
- Документация и комментарии — на русском языке; идентификаторы кода —
  английские.
- Тесты проверяют внешнее поведение и контракт пакета через публичные
  интерфейсы; импортировать внутренние модули пакета в тестах нельзя.
- Перед коммитом выполнять `npm run build`, `npm run typecheck`, `npm test` и
  `openspec validate pi-ask-user-dialog --strict`.
