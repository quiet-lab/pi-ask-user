import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const manifestPath = resolve(root, "package.json");
const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));

const hostPackages = [
  "@earendil-works/pi-ai",
  "@earendil-works/pi-agent-core",
  "@earendil-works/pi-coding-agent",
  "@earendil-works/pi-tui",
  "typebox",
];

test("манифест объявляет полноценный пакет Pi", () => {
  assert.equal(manifest.name, "pi-ask-user");
  assert.match(manifest.version, /^\d+\.\d+\.\d+$/);
  assert.equal(manifest.type, "module");
  assert.ok(Array.isArray(manifest.keywords));
  assert.ok(manifest.keywords.includes("pi-package"));
  assert.ok(Array.isArray(manifest.pi?.extensions));
  assert.ok(manifest.pi.extensions.length > 0);
  for (const extensionPath of manifest.pi.extensions) {
    assert.ok(extensionPath.startsWith("./dist/"));
    assert.ok(extensionPath.endsWith(".js"));
    assert.ok(existsSync(resolve(root, extensionPath)), `нет файла ${extensionPath}`);
  }
});

test("версия манифеста совпадает с заголовком CHANGELOG.md", () => {
  const changelog = readFileSync(resolve(root, "CHANGELOG.md"), "utf8");
  const headings = [...changelog.matchAll(/^##\s+(?:\[)?v?(\d+\.\d+\.\d+)/gm)].map(
    (match) => match[1],
  );
  assert.ok(headings.includes(manifest.version));
});

test("пакеты хоста Pi объявлены в peerDependencies с диапазоном *", () => {
  const dependencies = manifest.dependencies ?? {};
  for (const name of hostPackages) {
    assert.equal(dependencies[name], undefined, `${name} не должен быть в dependencies`);
    assert.equal(manifest.peerDependencies?.[name], "*", `${name} должен быть в peerDependencies`);
  }
});

test("TypeScript и типы Node объявлены в devDependencies", () => {
  assert.ok(manifest.devDependencies?.typescript);
  assert.ok(manifest.devDependencies?.["@types/node"]);
  assert.equal(manifest.dependencies?.typescript, undefined);
  assert.equal(manifest.dependencies?.["@types/node"], undefined);
});

test("команды сборки, проверки типов и тестов объявлены", () => {
  assert.ok(manifest.scripts?.build);
  assert.ok(manifest.scripts?.typecheck);
  assert.ok(manifest.scripts?.test);
});

test("собранная точка входа является ESM-расширением", async () => {
  const entry = resolve(root, manifest.pi.extensions[0]);
  const module = await import(new URL(`file://${entry}`));
  assert.equal(typeof module.default, "function");
});

test("README описывает установку только штатными командами Pi", () => {
  const readme = readFileSync(resolve(root, "README.md"), "utf8");
  assert.match(readme, /pi install \/home\/mne\/work\/pets\/pi-ask-user/);
  assert.match(readme, /pi list/);
  assert.match(readme, /pi remove \/home\/mne\/work\/pets\/pi-ask-user/);
  assert.doesNotMatch(readme, /ln\s+-s/);
  assert.doesNotMatch(readme, /--local\b/);
  assert.doesNotMatch(readme, /pi\s+-e\b/);
  assert.doesNotMatch(readme, /settings\.json/);
});
