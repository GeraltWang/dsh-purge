import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import {
  applyPreferredShimPath,
  parseToolProbeOutput,
  probeKaliTools,
  resetPreferredShimPath,
  writeKaliShims,
} from "../lib/redteam/kali-remote.js";
import { shellQuote } from "../lib/infinite.js";

test("parses Kali tool probe output and ignores malformed rows", () => {
  const found = parseToolProbeOutput([
    "nmap|nmap|/usr/bin/nmap",
    "httpx|httpx-toolkit|/usr/bin/httpx-toolkit",
    "not-a-row",
    "bad|name|relative/path",
    "",
  ].join("\n"));
  assert.deepEqual(Object.keys(found), ["nmap", "httpx"]);
  assert.equal(found.httpx.name, "httpx-toolkit");
  assert.equal(found.httpx.path, "/usr/bin/httpx-toolkit");
});

test("probe falls back from the bare IP target to kali@IP", () => {
  const calls = [];
  const result = probeKaliTools({
    ip: "10.0.0.2",
    catalog: [{ id: "nmap", names: ["nmap"] }],
    run(command, args) {
      calls.push([command, args]);
      if (calls.length === 1) throw new Error("no key for current user");
      return "nmap|nmap|/usr/bin/nmap\n";
    },
  });
  assert.equal(calls.length, 2);
  assert.equal(calls[0][1].at(-3), "10.0.0.2");
  assert.equal(calls[1][1].at(-3), "kali@10.0.0.2");
  assert.equal(result.ok, true);
  assert.equal(result.target, "kali@10.0.0.2");
  assert.equal(result.found.nmap.path, "/usr/bin/nmap");
});

test("generated Kali shim forwards stdin-free arguments safely through SSH", (t) => {
  const root = mkdtempSync(join(tmpdir(), "purge-kali-shim-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, "bin");
  const shims = join(root, "shims");
  mkdirSync(bin, { recursive: true });
  const fakeSsh = join(bin, "ssh");
  writeFileSync(fakeSsh, "#!/bin/sh\nfor last; do :; done\nexec sh -c \"$last\"\n");
  chmodSync(fakeSsh, 0o755);
  writeKaliShims(shims, "fixture-target", {
    echo: { id: "echo", name: "echo", path: "/bin/echo" },
  });
  const run = spawnSync(join(shims, "echo"), ["simple", "a b", "a'b", "x; y", ""], {
    env: { ...process.env, PATH: bin + ":" + process.env.PATH },
    encoding: "utf8",
  });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout, "simple a b a'b x; y \n");
});

test("re-writing shims removes stale generated files but keeps foreign files", (t) => {
  const root = mkdtempSync(join(tmpdir(), "purge-kali-shim-stale-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeKaliShims(root, "fixture", {
    foo: { id: "foo", name: "foo", path: "/bin/foo" },
    bar: { id: "bar", name: "bar", path: "/bin/bar" },
  });
  writeFileSync(join(root, "keep.txt"), "keep");
  writeKaliShims(root, "fixture", {
    foo: { id: "foo", name: "foo", path: "/bin/foo" },
  });
  assert.match(readFileSync(join(root, "foo"), "utf8"), /Runs the real tool/);
  assert.throws(() => readFileSync(join(root, "bar"), "utf8"));
  assert.equal(readFileSync(join(root, "keep.txt"), "utf8"), "keep");
});

test("Kali shim directory is inserted at the front of PATH and removed again", () => {
  const original = process.env.PATH;
  try {
    resetPreferredShimPath();
    applyPreferredShimPath("/tmp/kali-bin-a");
    assert.equal(process.env.PATH.split(":").filter((x) => x === "/tmp/kali-bin-a").length, 1);
    assert.equal(process.env.PATH.split(":")[0], "/tmp/kali-bin-a");
    applyPreferredShimPath("/tmp/kali-bin-a");
    assert.equal(process.env.PATH.split(":").filter((x) => x === "/tmp/kali-bin-a").length, 1);
    applyPreferredShimPath("/tmp/kali-bin-b");
    assert.equal(process.env.PATH.split(":")[0], "/tmp/kali-bin-b");
    assert.ok(!process.env.PATH.split(":").includes("/tmp/kali-bin-a"));
    resetPreferredShimPath();
    assert.ok(!process.env.PATH.split(":").includes("/tmp/kali-bin-b"));
  } finally {
    resetPreferredShimPath();
    process.env.PATH = original;
  }
});

test("shellQuote keeps a compound command as one remote argv element for ssh", () => {
  const command = `echo 'a b' && echo "$HOME"`;
  const quoted = shellQuote(command);
  // 外层 shell 解析转义后的远端命令后，必须原样还原出原始命令文本
  const round = spawnSync("sh", ["-c", `printf '%s' ${quoted}`], { encoding: "utf8" });
  assert.equal(round.status, 0);
  assert.equal(round.stdout, command);
  // 模拟远端 sshd: sh -c "<quoted>" 应正常执行整条命令
  const remote = `sh -c ${quoted}`;
  const run = spawnSync("sh", ["-c", remote], { encoding: "utf8" });
  assert.equal(run.status, 0, String(run.stderr));
  assert.equal(run.stdout, `a b\n${process.env.HOME}\n`);
});
