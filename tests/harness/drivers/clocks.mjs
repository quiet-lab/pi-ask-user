/**
 * Двойники часов: наблюдаемые `setTimeout` и `setInterval`.
 *
 * Проверки заменяют глобальные таймеры на эти двойники и затем убеждаются,
 * что создание/ожидание/отмена/восстановление вопроса не используют часы
 * для ожидания ответа или запуска следующего шага (X-04-2).
 */

/**
 * Подменяет глобальные `setTimeout`/`setInterval` наблюдаемыми двойниками.
 * Двойники не исполняют отложенный вызов автоматически — тест сам вызывает
 * `fire()`, если проверяет поведение таймера.
 *
 * @returns {object} `{ calls, restore }`.
 */
export function installClockDoubles() {
  const originalSetTimeout = globalThis.setTimeout;
  const originalSetInterval = globalThis.setInterval;
  const originalClearTimeout = globalThis.clearTimeout;
  const originalClearInterval = globalThis.clearInterval;

  const calls = [];
  const pending = new Map();
  let id = 1;

  function schedule(kind, fn, delay, ...args) {
    const handle = id++;
    const entry = { id: handle, kind, fn, delay, args };
    calls.push({ kind, delay, args });
    pending.set(handle, entry);
    return handle;
  }

  function clear(kind, handle) {
    if (pending.has(handle)) {
      pending.delete(handle);
      calls.push({ kind: `clear${kind}`, handle });
    }
  }

  globalThis.setTimeout = (fn, delay, ...args) => schedule("setTimeout", fn, delay, ...args);
  globalThis.setInterval = (fn, delay, ...args) => schedule("setInterval", fn, delay, ...args);
  globalThis.clearTimeout = (handle) => clear("Timeout", handle);
  globalThis.clearInterval = (handle) => clear("Interval", handle);

  function fire(handle, ...args) {
    const entry = pending.get(handle);
    if (!entry) throw new Error(`нет отложенного вызова ${handle}`);
    pending.delete(handle);
    entry.fn(...(args.length > 0 ? args : entry.args));
  }

  return {
    calls,
    fire,
    count() {
      return calls.filter((call) => call.kind === "setTimeout" || call.kind === "setInterval").length;
    },
    pendingCount() {
      return pending.size;
    },
    restore() {
      globalThis.setTimeout = originalSetTimeout;
      globalThis.setInterval = originalSetInterval;
      globalThis.clearTimeout = originalClearTimeout;
      globalThis.clearInterval = originalClearInterval;
    },
  };
}
