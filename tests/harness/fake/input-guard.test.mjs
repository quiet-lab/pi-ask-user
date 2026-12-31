import assert from "node:assert/strict";
import { once } from "node:events";
import net from "node:net";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { test } from "node:test";
import { loadBuiltExtension } from "../drivers/loader.mjs";
import { ROOT } from "../drivers/paths.mjs";

const { module } = await loadBuiltExtension(ROOT);
const {
  createInputGuardClient,
  computeGuardId,
  computeInputGuardSocketEndpoint,
  computeScopeKey,
  isInputGuardAvailable,
} = module;

async function serve(handler) {
  const dir = mkdtempSync(join(tmpdir(), "pi-input-guard-"));
  const socketPath = join(dir, "herdr.sock");
  const requests = [];
  let connections = 0;
  const server = net.createServer((socket) => {
    connections += 1;
    let input = "";
    socket.on("data", (chunk) => {
      input += chunk.toString("utf8");
      const newline = input.indexOf("\n");
      if (newline < 0) return;
      const request = JSON.parse(input.slice(0, newline));
      requests.push(request);
      handler(socket, request);
    });
  });
  server.listen(socketPath);
  await once(server, "listening");
  return {
    socketPath,
    requests,
    get connections() {
      return connections;
    },
    async close() {
      server.close();
      await once(server, "close");
    },
  };
}

function clientFor(socketPath) {
  return createInputGuardClient(
    { HERDR_ENV: "1", HERDR_SOCKET_PATH: socketPath, HERDR_PANE_ID: "%7" },
    "linux",
  );
}

const mutation = {
  pane_id: "%7",
  scope_key: "s-test",
  question_id: "q-1",
  guard_id: "g-test",
  owner_pid: process.pid,
};

test("доступность и endpoint вычисляются без сокета, хэши детерминированы", async () => {
  const endpoint = computeInputGuardSocketEndpoint("abc", "win32");
  assert.equal(endpoint, "\\\\.\\pipe\\abc");
  assert.equal(computeInputGuardSocketEndpoint("/tmp/herdr.sock", "linux"), "/tmp/herdr.sock");
  assert.equal(computeInputGuardSocketEndpoint(undefined, "win32"), undefined);
  assert.equal(isInputGuardAvailable({}), false);
  assert.equal(
    isInputGuardAvailable({ HERDR_ENV: "1", HERDR_SOCKET_PATH: "/tmp/s", HERDR_PANE_ID: "%1" }),
    true,
  );
  assert.equal(computeScopeKey("/tmp/a/../a"), computeScopeKey("/tmp/a"));
  assert.match(computeScopeKey("/tmp/a"), /^s-[0-9a-f]{32}$/);
  assert.match(computeGuardId("%1", computeScopeKey("/tmp/a")), /^g-[0-9a-f]{48}$/);
  assert.equal(computeGuardId("%1", "s-a"), computeGuardId("%1", "s-a"));

  const unavailable = createInputGuardClient({}, "linux");
  assert.equal(unavailable.available, false);
  assert.equal(unavailable.paneId, null);
  await assert.rejects(unavailable.status({ pane_id: "%1" }), { code: "input_guard_unavailable" });
});

test("RPC игнорирует чужой id, принимает split-response и не отправляет force", async () => {
  const rpc = await serve((socket, request) => {
    socket.write(JSON.stringify({ id: "foreign", result: { released: false } }) + "\n");
    const response = JSON.stringify({
      id: request.id,
      result: { released: true, state: "released" },
    });
    socket.write(response.slice(0, 9));
    socket.write(response.slice(9) + "\n");
  });
  try {
    const client = clientFor(rpc.socketPath);
    const result = await client.release({ ...mutation, force: true });
    assert.deepEqual(result, { released: true, state: "released" });
    assert.equal(rpc.connections, 1);
    assert.equal(rpc.requests[0].method, "pane.input_guard.release");
    assert.equal("force" in rpc.requests[0].params, false);
    assert.equal(rpc.requests[0].params.pane_id, "%7");

    await client.status({ pane_id: "%7" }).catch(() => {});
    assert.equal(rpc.connections, 2, "каждый вызов использует новое соединение");
  } finally {
    await rpc.close();
  }
});

test("RPC различает acquire/adopt и серверные ошибки", async () => {
  const rpc = await serve((socket, request) => {
    if (request.method === "pane.input_guard.acquire") {
      socket.end(
        JSON.stringify({
          id: request.id,
          result: {
            guard_id: "g-test",
            epoch: 2,
            state: "active",
            already_released: false,
            barrier_confirmed: true,
            question_token: "t-1",
          },
        }) + "\n",
      );
      return;
    }
    socket.end(JSON.stringify({ id: request.id, error: { code: "input_guard_owner_alive", message: "владелец жив" } }) + "\n");
  });
  try {
    const client = clientFor(rpc.socketPath);
    const acquired = await client.acquire(mutation);
    assert.equal(acquired.question_token, "t-1");
    assert.equal(acquired.barrier_confirmed, true);
    await assert.rejects(client.adopt(mutation), {
      code: "input_guard_owner_alive",
      message: "владелец жив",
    });
    assert.equal(rpc.connections, 2);
  } finally {
    await rpc.close();
  }
});

test("RPC завершается ошибкой при раннем EOF и битом JSON", async (t) => {
  await t.test("EOF", async () => {
    const rpc = await serve((socket) => socket.end());
    try {
      await assert.rejects(clientFor(rpc.socketPath).status({ pane_id: "%7" }), {
        code: "input_guard_connection_closed",
      });
    } finally {
      await rpc.close();
    }
  });

  await t.test("JSON", async () => {
    const rpc = await serve((socket) => socket.end("not-json\n"));
    try {
      await assert.rejects(clientFor(rpc.socketPath).status({ pane_id: "%7" }), {
        code: "input_guard_invalid_response",
      });
    } finally {
      await rpc.close();
    }
  });
});

test("RPC ограничивает ответ 4 МиБ", async () => {
  const rpc = await serve((socket) => socket.write(" ".repeat(4 * 1024 * 1024 + 1)));
  try {
    await assert.rejects(clientFor(rpc.socketPath).status({ pane_id: "%7" }), {
      code: "input_guard_response_too_large",
    });
  } finally {
    await rpc.close();
  }
});

test("acquire завершается по socket timeout и уничтожает соединение", async () => {
  const rpc = await serve(() => {});
  try {
    const started = performance.now();
    await assert.rejects(clientFor(rpc.socketPath).acquire(mutation), {
      code: "input_guard_rpc_timeout",
    });
    const elapsed = performance.now() - started;
    assert.ok(elapsed < 1000, "таймаут не должен зависеть от закрытия сервера");
    assert.ok(elapsed >= 350 - 5, `нижняя граница socket-timeout acquire: ${Math.round(elapsed)} мс`);
  } finally {
    await rpc.close();
  }
});

test("socket-timeout контракта: 350 мс для acquire/adopt, 250 мс для остальных методов", async () => {
  const rpc = await serve(() => {});
  try {
    const client = clientFor(rpc.socketPath);
    const cases = [
      ["acquire", () => client.acquire(mutation), 350],
      ["adopt", () => client.adopt(mutation), 350],
      ["status", () => client.status({ pane_id: "%7" }), 250],
      ["release", () => client.release({ ...mutation }), 250],
      ["detach", () => client.detach({ pane_id: "%7", guard_id: "g-test", reason: "session_teardown" }), 250],
    ];
    for (const [name, call, expected] of cases) {
      const started = performance.now();
      await assert.rejects(call(), { code: "input_guard_rpc_timeout" });
      const elapsed = performance.now() - started;
      assert.ok(
        elapsed >= expected - 5,
        `${name}: нижняя граница ${expected} мс не соблюдена (${Math.round(elapsed)} мс)`,
      );
      assert.ok(
        elapsed < expected + 500,
        `${name}: верхняя граница превышена (${Math.round(elapsed)} мс)`,
      );
    }
  } finally {
    await rpc.close();
  }
});
