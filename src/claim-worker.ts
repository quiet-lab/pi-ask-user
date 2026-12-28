import { performClaim, type ClaimOutcome, type QuestionRecord } from "./store.js";

/**
 * Claim-воркер: запускается системным `flock` с удержанием замка
 * `claim.lock` на время перехода claim. Читает запрос из stdin, выполняет
 * `performClaim` и печатает результат в stdout одним JSON.
 */

interface ClaimRequest {
  record: QuestionRecord;
}

function main(): void {
  let input = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk: string) => {
    input += chunk;
  });
  process.stdin.on("end", () => {
    let request: ClaimRequest;
    try {
      request = JSON.parse(input) as ClaimRequest;
    } catch (error) {
      const failure: ClaimOutcome = { outcome: "error", message: `claim-воркер: нечитаемый запрос: ${(error as Error).message}` };
      process.stdout.write(JSON.stringify(failure));
      return;
    }
    const stateDir = process.argv[2];
    const outcome = performClaim(stateDir, request.record);
    process.stdout.write(JSON.stringify(outcome));
  });
  process.stdin.on("error", () => {
    const failure: ClaimOutcome = { outcome: "error", message: "claim-воркер: ошибка чтения stdin" };
    process.stdout.write(JSON.stringify(failure));
  });
}

main();
