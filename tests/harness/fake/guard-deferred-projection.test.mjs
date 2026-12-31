/**
 * §6.3.3 п. 5 и §12.1 п. 5 — отложенная проекция recovery при активной ветви
 * без записи вопроса: `release` и закрытие overlay уходят сразу, а проекция и
 * доставка продолжения происходят ровно один раз после возврата в ветвь.
 */

import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { startGuardMock } from "../drivers/herdr-guard.mjs";
import {
  assertNoWideRelease,
  createGuardRig,
  createSession,
  runCommand,
  settle,
  until,
  validParams,
  withEnv,
  writeExternalResolution,
} from "../drivers/guard-rig.mjs";

const PANE = "%1";
const ACQUIRE = "pane.input_guard.acquire";
const RELEASE = "pane.input_guard.release";

function tempDir(prefix = "pi-ask-user-guard-projection-") {
  return mkdtempSync(join(tmpdir(), prefix));
}

async function withMock(fn) {
  const mock = await startGuardMock({ paneId: PANE });
  try {
    return await fn(mock);
  } finally {
    assertNoWideRelease(mock);
    await mock.close();
  }
}

function herdrEnv(stateDir, mock) {
  return {
    PI_ASK_USER_STATE_DIR: stateDir,
    HERDR_ENV: "1",
    HERDR_SOCKET_PATH: mock.socketPath,
    HERDR_PANE_ID: PANE,
  };
}

test("п.5: отложенная проекция — release и закрытие overlay сразу, доставка ровно один раз после возврата в ветвь", async () => {
  await withMock(async (mock) => {
    const stateDir = tempDir();
    const cwd = tempDir("cwd-");
    const session = createSession(cwd);
    await withEnv(herdrEnv(stateDir, mock), async () => {
      const rig = createGuardRig({ mock, stateDir, cwd, session });
      const controller = new AbortController();
      const invoke = rig.api.invokeTool("ask_user", validParams(), { signal: controller.signal });
      await until(() => rig.env.overlays.length === 1, "монтирование overlay");
      controller.abort();
      const { result } = await invoke;
      assert.equal(result.structuredContent.status, "aborted");

      // Восстановленный диалог без активного execute().
      await runCommand(rig.api, "open");
      await until(() => rig.env.overlays.length === 1, "восстановленный overlay");
      const token = mock.received(ACQUIRE).at(-1).params.question_token;

      // Активная ветвь без записи вопроса.
      session.resetLeaf();
      await rig.api.emit("session_tree", { type: "session_tree" });
      await settle(10);

      const external = writeExternalResolution(stateDir, "q-guard");
      await rig.api.emit("before_agent_start", { type: "before_agent_start" });
      await until(() => mock.count(RELEASE) >= 1, "release без возврата в ветвь");
      await settle(30);

      assert.equal(rig.env.overlays.length, 0, "overlay закрыт без возврата в ветвь");
      assert.equal(mock.guard(), null, "guard снят сразу");
      assert.equal(mock.received(RELEASE).at(-1).params.question_token, token, "release несёт токен попытки");
      assert.equal(
        rig.api.appendedEntries.filter((entry) => entry.customType === "ask_user.answer").length,
        0,
        "проекция отложена до возврата в ветвь",
      );
      assert.equal(rig.api.sentMessages.length, 0, "доставка продолжения отложена");

      // Возврат в ветвь вопроса: проекция и доставка ровно один раз.
      session.appendCustomEntry("ask_user.question", { question_id: "q-guard" });
      await rig.api.emit("session_tree", { type: "session_tree" });
      await settle(30);
      const answers = rig.api.appendedEntries.filter((entry) => entry.customType === "ask_user.answer");
      assert.equal(answers.length, 1, "ровно одна custom entry ответа");
      assert.equal(answers[0].data.resolution_id, external.resolution_id);
      assert.equal(rig.api.sentMessages.length, 1, "продолжение доставлено ровно один раз");

      // Повторные lifecycle-проверки не дублируют ни проекцию, ни доставку.
      for (const event of ["session_tree", "before_agent_start", "agent_settled"]) {
        await rig.api.emit(event, { type: event });
      }
      await settle(30);
      assert.equal(
        rig.api.appendedEntries.filter((entry) => entry.customType === "ask_user.answer").length,
        1,
        "проекция не дублируется",
      );
      assert.equal(rig.api.sentMessages.length, 1, "доставка не дублируется");
      assert.equal(mock.count(RELEASE), 1, "повторного release нет");
    });
  });
});
