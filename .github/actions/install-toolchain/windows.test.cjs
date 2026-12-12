const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const action = fs.readFileSync(path.join(__dirname, "action.yml"), "utf8");
const start = action.indexOf("    - name: Ensure clang-cl + LLVM LTO tools are available\n");
assert.notEqual(start, -1);
const run = action.indexOf("      run: |\n", start);
const lines = action.slice(run + "      run: |\n".length).split("\n");
const script = [];
for (const line of lines) {
  if (line === "") script.push("");
  else if (line.startsWith("        ")) script.push(line.slice(8));
  else break;
}
// Execute the Windows step on Linux using the host's PATH separator.
const executableScript = script.join("\n")
  .replace('$env:Path = "$binDir;$env:Path"',
    '$env:Path = "$binDir$([IO.Path]::PathSeparator)$env:Path"')
  .replaceAll("$env:Path", "$env:PATH");

const tools = ["clang-cl.exe", "lld-link.exe", "llvm-lib.exe",
  "llvm-ar.exe", "llvm-profdata.exe"];
const stub = `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
const tools = ${JSON.stringify(tools)};
const args = process.argv.slice(2);
fs.appendFileSync(process.env.CAPTURE_FILE, JSON.stringify({
  tool: path.basename(process.argv[1]), file: process.argv[1], args
}) + "\\n");
if (path.basename(process.argv[1]) === "choco") {
  if (process.env.UPGRADE_FAIL === "1") process.exit(1);
  const bin = path.join(process.env.ProgramFiles, "LLVM", "bin");
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, "version"), process.env.UPGRADE_VERSION || "22.1.0");
  for (const tool of tools) {
    fs.copyFileSync(process.argv[1], path.join(bin, tool));
    fs.chmodSync(path.join(bin, tool), 0o755);
  }
} else {
  const version = fs.readFileSync(path.join(path.dirname(process.argv[1]), "version"), "utf8");
  if (args.includes("--version")) {
    console.log("clang version " + version);
  } else if (args.includes("/c")) {
    if (parseInt(version, 10) < Number(process.env.STL_MINIMUM || 22)) {
      console.error("error STL1000: Unexpected compiler version");
      process.exit(1);
    }
    const source = fs.readFileSync(args[args.indexOf("/c") + 1], "utf8");
    if (!source.includes("#include <vector>") || !source.includes("#include <algorithm>")) {
      process.exit(2);
    }
    fs.writeFileSync(args.find(arg => arg.startsWith("/Fo")).slice(3), "object");
  }
}
`;

function scenario({ version, missingTool, ...environment }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "stormbyte-llvm-test-"));
  try {
    const initial = path.join(root, "existing LLVM", "bin");
    const chocolatey = path.join(root, "chocolatey");
    fs.mkdirSync(initial, { recursive: true });
    fs.mkdirSync(chocolatey);
    fs.writeFileSync(path.join(initial, "version"), version);
    for (const tool of tools) {
      if (tool !== missingTool) {
        fs.writeFileSync(path.join(initial, tool), stub, { mode: 0o755 });
      }
    }
    fs.writeFileSync(path.join(chocolatey, "choco"), stub, { mode: 0o755 });
    if (missingTool) {
      fs.writeFileSync(path.join(chocolatey, missingTool), stub, { mode: 0o755 });
    }
    const scriptFile = path.join(root, "setup.ps1");
    const capture = path.join(root, "capture.jsonl");
    const githubPath = path.join(root, "github-path");
    fs.writeFileSync(scriptFile, executableScript);
    const result = spawnSync(process.env.PWSH || "pwsh", [
      "-NoLogo", "-NoProfile", "-File", scriptFile
    ], {
      encoding: "utf8", timeout: 30000,
      env: {
        ...process.env, ...environment,
        ProgramFiles: path.join(root, "Program Files"),
        RUNNER_TEMP: root, GITHUB_PATH: githubPath, CAPTURE_FILE: capture,
        PATH: [initial, chocolatey, process.env.PATH].join(path.delimiter)
      }
    });
    assert.ifError(result.error);
    const calls = fs.existsSync(capture)
      ? fs.readFileSync(capture, "utf8").trim().split("\n").map(JSON.parse) : [];
    const selectedPath = fs.existsSync(githubPath)
      ? fs.readFileSync(githubPath, "utf8").trim() : "";
    assert.equal(fs.readdirSync(root).filter(name => name.startsWith("llvm-stl-")).length, 0);
    return {
      status: result.status, output: result.stdout + result.stderr, calls,
      selectedPath, initial,
      installed: path.join(root, "Program Files", "LLVM", "bin")
    };
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test("Windows upgrades Clang 20 and selects the new installation despite stale PATH", () => {
  const result = scenario({ version: "20.1.8" });
  assert.equal(result.status, 0, result.output);
  assert.deepEqual(result.calls.find(call => call.tool === "choco").args,
    ["upgrade", "llvm", "-y", "--no-progress", "--force"]);
  assert.equal(result.selectedPath, result.installed);
  const probe = result.calls.find(call => call.args.includes("/c"));
  assert.equal(path.dirname(probe.file), result.installed);
});

test("Windows reuses complete Clang 22 only after compiling against the STL", () => {
  const result = scenario({ version: "22.1.0" });
  assert.equal(result.status, 0, result.output);
  assert.equal(result.calls.some(call => call.tool === "choco"), false);
  assert.equal(result.selectedPath, result.initial);
  assert.equal(result.calls.filter(call => call.args.includes("/c")).length, 1);
});

test("Windows does not fill missing LLVM tools from another PATH directory", () => {
  const result = scenario({ version: "22.1.0", missingTool: "llvm-profdata.exe" });
  assert.equal(result.status, 0, result.output);
  assert.equal(result.selectedPath, result.installed);
  assert.match(result.output, /Missing llvm-profdata\.exe/);
});

test("Windows upgrades an otherwise valid compiler incompatible with the active STL", () => {
  const result = scenario({ version: "22.1.0", STL_MINIMUM: "23", UPGRADE_VERSION: "23.1.0" });
  assert.equal(result.status, 0, result.output);
  assert.equal(result.selectedPath, result.installed);
  assert.equal(result.calls.filter(call => call.args.includes("/c")).length, 2);
  assert.match(result.output, /STL1000/);
});

test("Windows rejects unsuccessful upgrades and still-incompatible installations", () => {
  for (const environment of [
    { UPGRADE_FAIL: "1" },
    { UPGRADE_VERSION: "20.1.8" },
    { STL_MINIMUM: "23", UPGRADE_VERSION: "22.1.0" }
  ]) {
    const result = scenario({ version: "20.1.8", ...environment });
    assert.notEqual(result.status, 0, result.output);
    assert.equal(result.selectedPath, "");
    assert.doesNotMatch(result.output, /ready \(IPO/);
    assert.match(result.output, /Failed to install\/upgrade LLVM|Installed LLVM is incomplete or incompatible/);
  }
});
