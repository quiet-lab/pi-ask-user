import { join } from "node:path";
import {
  acceptAnswer,
  answerLabel,
  projectDecision,
  REFLECT_REQUIREMENT,
  type AcceptPayload,
} from "./accept.js";
import { canonicalPath } from "./route.js";

/**
 * Адресный ответный сценарий главной сессии (решение 17).
 *
 * Собранный `dist/respond.js` запускается отдельным процессом, пишет только
 * outbox адресата и файл решения в task-owned режиме; `herdr agent prompt`,
 * `pane.send_text` и `pane.send_keys` не используются. Значения приходят
 * отдельными аргументами, поэтому внутри них не выполняется подстановка
 * команд.
 */

interface CliArgs {
  taskDir?: string;
  stateDir?: string;
  workspace?: string;
  task?: string;
  questionId?: string;
  option?: string;
  text?: string;
  withdraw?: string;
}

function parseArgs(argv: string[]): CliArgs | { error: string } {
  const result: CliArgs = {};
  const valueFlags = new Set([
    "--task-dir",
    "--state-dir",
    "--workspace",
    "--task",
    "--question-id",
    "--option",
    "--text",
    "--withdraw",
  ]);
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      process.stdout.write(
        [
          "Адресный ответ вопросу ask_user.",
          "",
          "node dist/respond.js --task-dir <каталог задачи> | --state-dir <каталог состояния> \\",
          "  --workspace <workspace> --task <task> --question-id <id> \\",
          "  --option <option_id> | --text <текст> | --withdraw <причина>",
        ].join("\n") + "\n",
      );
      process.exit(0);
    }
    if (!valueFlags.has(arg)) {
      return { error: `неизвестный аргумент: ${arg}` };
    }
    const value = argv[i + 1];
    if (value === undefined) {
      return { error: `нет значения у ${arg}` };
    }
    i += 1;
    switch (arg) {
      case "--task-dir":
        result.taskDir = value;
        break;
      case "--state-dir":
        result.stateDir = value;
        break;
      case "--workspace":
        result.workspace = value;
        break;
      case "--task":
        result.task = value;
        break;
      case "--question-id":
        result.questionId = value;
        break;
      case "--option":
        result.option = value;
        break;
      case "--text":
        result.text = value;
        break;
      case "--withdraw":
        result.withdraw = value;
        break;
    }
  }
  return result;
}

interface ResolvedArgs {
  stateDir: string;
  taskDir: string | undefined;
  workspace: string;
  task: string;
  questionId: string;
  payload: AcceptPayload;
}

function resolveArgs(args: CliArgs): ResolvedArgs | { error: string } {
  const hasTaskDir = args.taskDir !== undefined;
  const hasStateDir = args.stateDir !== undefined;
  if (hasTaskDir === hasStateDir) {
    return { error: "нужен ровно один из --task-dir или --state-dir" };
  }
  let taskDir: string | undefined;
  let stateDir: string;
  if (hasTaskDir) {
    taskDir = canonicalPath(args.taskDir as string);
    stateDir = join(taskDir, "ask-user");
  } else {
    stateDir = canonicalPath(args.stateDir as string);
  }

  if (!args.workspace || args.workspace.length === 0) return { error: "нужен --workspace" };
  if (!args.task || args.task.length === 0) return { error: "нужен --task" };
  if (!args.questionId || args.questionId.length === 0) return { error: "нужен --question-id" };

  const given = [args.option !== undefined, args.text !== undefined, args.withdraw !== undefined].filter(
    Boolean,
  ).length;
  if (given !== 1) return { error: "нужен ровно один из --option, --text или --withdraw" };

  let payload: AcceptPayload;
  if (args.option !== undefined) {
    payload = { kind: "option", optionId: args.option };
  } else if (args.text !== undefined) {
    payload = { kind: "free", text: args.text };
  } else {
    const reason = args.withdraw as string;
    if (reason.trim().length === 0) return { error: "причина отзыва должна быть непустой" };
    payload = { kind: "withdraw", reason };
  }

  return {
    stateDir,
    taskDir,
    workspace: args.workspace,
    task: args.task,
    questionId: args.questionId,
    payload,
  };
}

function fail(message: string): void {
  process.stderr.write(`${JSON.stringify({ status: "error", message })}\n`);
  process.exitCode = 1;
}

function main(): void {
  const parsed = parseArgs(process.argv.slice(2));
  if ("error" in parsed) {
    fail(parsed.error);
    return;
  }
  const resolved = resolveArgs(parsed);
  if ("error" in resolved) {
    fail(resolved.error);
    return;
  }

  const outcome = acceptAnswer(
    resolved.stateDir,
    resolved.questionId,
    resolved.workspace,
    resolved.task,
    "main",
    resolved.payload,
  );
  if (outcome.kind === "error") {
    fail(outcome.message);
    return;
  }

  let decisionPath: string | null = null;
  // Проекция файла решения создаётся для исхода-ответа как при первом приёме,
  // так и при повторе `already_answered`: если процесс упал между resolution и
  // decision, повторный вызов восстанавливает отсутствующий файл (A-06).
  // Существующий файл не перезаписывается.
  if (outcome.resolution.kind === "answer") {
    const decision = projectDecision(resolved.taskDir, outcome.resolution);
    decisionPath = decision?.path ?? null;
  }

  const status =
    outcome.kind === "answered"
      ? outcome.resolution.kind === "answer"
        ? "answered"
        : "withdrawn"
      : outcome.kind;

  const resolutionFile = join(
    resolved.stateDir,
    "resolutions",
    `${outcome.resolution.question_id}.json`,
  );

  const report: Record<string, unknown> = {
    status,
    kind: outcome.resolution.kind,
    question_id: outcome.resolution.question_id,
    resolution_file: resolutionFile,
  };
  if (decisionPath) {
    report.decision_file = decisionPath;
  }
  if (outcome.resolution.kind === "answer") {
    report.answer = outcome.resolution.answer;
    report.requirement = REFLECT_REQUIREMENT;
    report.answer_text = answerLabel(outcome.resolution);
  } else {
    report.reason = outcome.resolution.reason;
  }

  process.stdout.write(`${JSON.stringify(report)}\n`);
}

main();
