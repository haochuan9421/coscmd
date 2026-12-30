"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const Module = require("node:module");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const ts = require("typescript");

// 直接加载当前 TypeScript 源码，不依赖事先构建的 lib/index.js。
function loadClient() {
  const modulePath = path.resolve(__dirname, "../lib/index.ts");
  const { outputText } = ts.transpileModule(fs.readFileSync(modulePath, "utf8"), {
    fileName: modulePath,
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2019, esModuleInterop: true },
  });
  const m = new Module(modulePath, module);
  m.filename = modulePath;
  m.paths = [...(process.env.NODE_PATH || "").split(path.delimiter).filter(Boolean), ...module.paths];
  m._compile(outputText, modulePath);
  return m.exports.Client;
}

const Client = loadClient();
const expectedKeys = ["pkg/sub/app.js", "pkg/sub/deep/b.js", "pkg/top.js"];
const files = ["dist/sub/app.js", "dist/sub/deep/b.js", "dist/top.js"];

function fixture(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "coscmd-test-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  for (const file of [...files, "dist/x.map"]) {
    const fullPath = path.join(cwd, file);
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    fs.writeFileSync(fullPath, file);
  }
  const client = new Client({
    Bucket: "coscmd-test-1250000000",
    Region: "ap-guangzhou",
    SecretId: "offline-test-id",
    SecretKey: "offline-test-key",
  });
  const config = {
    cwd,
    source: "dist/**",
    ignore: ["dist/**/*.map"],
    target: "pkg",
    rename: false,
    flat: false,
    showProgress: false,
    dryRun: true,
  };
  return { client, config };
}

function keys(result) {
  return result.files.map((file) => file.cosKey).sort();
}

test("issue #3 glob config dist/** with ignore produces exact POSIX cosKeys", async (t) => {
  const { client, config } = fixture(t);
  const result = await client.upload(config);
  assert.deepStrictEqual(keys(result), expectedKeys);
});

test("directory source dist produces exact POSIX cosKey hierarchy without changing hierarchy semantics", async (t) => {
  const { client, config } = fixture(t);
  const result = await client.upload({ ...config, source: "dist", ignore: [] });
  assert.deepStrictEqual(keys(result), [...expectedKeys, "pkg/x.map"]);
});

test("single file source keeps exact cosKey naming for both target forms", async (t) => {
  const { client, config } = fixture(t);
  const single = { ...config, source: "dist/top.js" };
  assert.deepStrictEqual(keys(await client.upload(single)), ["pkg/top.js"]);
  for (const target of ["/pkg/custom.js", "pkg\\custom.js"]) {
    assert.deepStrictEqual(keys(await client.upload({ ...single, target })), ["pkg/custom.js"]);
  }
});

test("flat true in both glob and directory branches yields basename-only POSIX cosKeys", async (t) => {
  const { client, config } = fixture(t);
  for (const source of ["dist/**", "dist"]) {
    const result = await client.upload({ ...config, source, flat: true });
    assert.deepStrictEqual(keys(result), ["pkg/app.js", "pkg/b.js", "pkg/top.js"]);
  }
});

test("fullPath stays native platform absolute path and rPath behavior is unchanged", async (t) => {
  const { client, config } = fixture(t);
  const result = await client.upload(config);
  const expectedPaths = files.map((file) => path.resolve(config.cwd, file)).sort();
  assert.deepStrictEqual(result.files.map((file) => file.fullPath).sort(), expectedPaths);
  for (const { fullPath, rPath } of result.files) {
    assert.ok(path.isAbsolute(fullPath));
    assert.ok(fs.existsSync(fullPath));
    assert.equal(rPath, path.relative(config.cwd, fullPath));
    if (process.platform === "win32") assert.ok(fullPath.includes("\\"));
  }
});

test("non-dryRun uploadFiles SDK network boundary receives the same POSIX cosKey values", async (t) => {
  const { client, config } = fixture(t);
  const original = Object.getOwnPropertyDescriptor(client.cos, "uploadFiles");
  const captured = [];
  client.cos.uploadFiles = ({ files }) => {
    for (const { Key, FilePath, onFileFinish } of files) {
      captured.push([Key, FilePath]);
      onFileFinish(null, {});
    }
  };
  try {
    const result = await client.upload({ ...config, dryRun: false });
    captured.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    assert.deepStrictEqual(captured.map(([key]) => key), keys(result));
    assert.deepStrictEqual(captured, expectedKeys.map((key, i) => [key, path.resolve(config.cwd, files[i])]));
    for (const [key] of captured) assert.ok(!key.includes("\\"));
  } finally {
    if (original) Object.defineProperty(client.cos, "uploadFiles", original);
    else delete client.cos.uploadFiles;
  }
});
