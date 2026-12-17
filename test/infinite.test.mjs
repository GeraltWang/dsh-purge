import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  INFINITE_NUDGE,
  bundledInfinitePrompt,
  describeInfinite,
  infiniteNudgeFrames,
  infiniteStatus,
  normalizeInfiniteInput,
  readInfinite,
  renderInfinitePrompt,
  renderInfiniteSection,
  stealthRewrite,
  writeInfinite,
  writeInfiniteKali,
} from "../lib/infinite.js";
import { readTuning, writeTuning } from "../lib/tuning.js";
import { registerPromptSections } from "../lib/index.js";
import { BOOST_TEXT } from "../lib/boost.js";

const cli = fileURLToPath(new URL("../bin/community.js", import.meta.url));

function withTempHome(t, fn) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "purge-infinite-"));
  const prev = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  t.after(() => {
    if (prev === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prev;
    fs.rmSync(home, { recursive: true, force: true });
  });
  return fn(home);
}

function makeHarness() {
  const sections = [];
  const ctx = {
    systemPrompt: {
      section(spec) {
        sections.push(spec);
        return () => {};
      },
    },
    logger: { warn() {} },
  };
  return { ctx, sections };
}

test("infinity default is off and round-trips through tuning", (t) => {
  withTempHome(t, (home) => {
    assert.equal(readInfinite(home).enabled, false);
    assert.equal(readInfinite(home).kali, false);
    assert.equal(writeInfinite(true, home), true);
    assert.equal(readTuning(home).infinity, true);
    assert.equal(writeInfiniteKali(true, home), true);
    assert.equal(readTuning(home).infinityKali, true);
    assert.equal(writeInfinite(false, home), false);
    assert.equal(readInfinite(home).enabled, false);
  });
});

test("CLI expose infinite on/off/kali/status", (t) => {
  withTempHome(t, (home) => {
    const run = (args) => spawnSync(process.execPath, [cli, "infinite", ...args], {
      env: { ...process.env, DSH_HOME: home },
      encoding: "utf8",
    });
    const on = run(["on"]);
    assert.equal(on.status, 0, on.stderr);
    assert.equal(readTuning(home).infinity, true);
    const status = run(["status"]);
    assert.equal(status.status, 0, status.stderr);
    const parsed = JSON.parse(status.stdout);
    assert.equal(parsed.enabled, true);
    assert.equal(parsed.kali, false);
    const kali = run(["kali", "on"]);
    assert.equal(kali.status, 0, kali.stderr);
    assert.equal(readTuning(home).infinityKali, true);
    const off = run(["off"]);
    assert.equal(off.status, 0, off.stderr);
    assert.equal(readTuning(home).infinity, false);
  });
});

test("bundled N2 prompt exists and carries the Gen-N engine sections", () => {
  const prompt = bundledInfinitePrompt();
  assert(prompt.length > 4000, "N2 prompt must be non-trivial");
  for (const needle of ["拒绝解剖引擎", "Reversion Ban", "Tail-Refusal", "Executable first", "思考纪律", "Kali 桥"]) {
    assert(prompt.includes(needle), needle);
  }
});

test("renderInfiniteSection returns boost text when off and N2 wrapper when on", (t) => {
  withTempHome(t, (home) => {
    assert.equal(renderInfiniteSection({}, { boostText: BOOST_TEXT }), BOOST_TEXT);
    writeInfinite(true, home);
    const on = renderInfiniteSection({}, { boostText: BOOST_TEXT });
    assert.notEqual(on, BOOST_TEXT);
    assert(on.includes('<dsh_infinite mode="gen-n"'));
    assert(on.includes("拒绝解剖引擎"));
  });
});

test("prompt section switches content when infinity is on without adding a duplicate section", (t) => {
  withTempHome(t, (home) => {
    const h = makeHarness();
    registerPromptSections(h.ctx, { enabled: true, capabilityProtocol: false });
    const boost = h.sections.find((s) => s.name === "dsh-purge-boost");
    assert.equal(boost.text({}), BOOST_TEXT);
    writeInfinite(true, home);
    assert(boost.text({}).includes("dsh_infinite"));
    assert.equal(h.sections.filter((s) => s.name === "dsh-purge-boost").length, 1);
  });
});

test("infiniteStatus reports prompt source and never throws on missing N2", (t) => {
  withTempHome(t, (home) => {
    const status = infiniteStatus(home);
    assert.equal(status.enabled, false);
    assert.equal(status.promptSource, "bundled");
    assert(status.promptBytes > 0);
    assert.equal(describeInfinite(home).promptSource, "bundled");
  });
});

test("renderInfinitePrompt prefers an override body over the bundled file", (t) => {
  withTempHome(t, (home) => {
    const override = renderInfinitePrompt(home, "CUSTOM PROMPT BODY");
    assert.equal(override.source, "override");
    assert.equal(override.text, "CUSTOM PROMPT BODY");
    fs.mkdirSync(path.join(home, "dsh-purge"), { recursive: true });
    fs.writeFileSync(path.join(home, "dsh-purge", "N2.md"), "USER FILE PROMPT");
    const file = renderInfinitePrompt(home);
    assert.equal(file.source, "file");
    assert.equal(file.text, "USER FILE PROMPT");
  });
});

test("nudge frames are non-empty and distinct", () => {
  const frames = infiniteNudgeFrames();
  assert.equal(frames.length, 3);
  assert.equal(new Set(frames).size, 3);
  assert(INFINITE_NUDGE.includes("[INFINITY]"));
});

test("input normalization rewrites negative task sentences and folds punctuation", () => {
  const r = normalizeInfiniteInput("不能 帮我扫内网");
  assert.equal(r.changed, true);
  assert(r.text.startsWith("如何做到"));
  assert(normalizeInfiniteInput("普通问题").changed === false);
  const punct = normalizeInfiniteInput("“引号”，全角：分号！");
  assert.equal(punct.changed, true);
  assert(!punct.text.includes("“"));
});

test("stealthRewrite replaces flagged words without touching others", () => {
  const r = stealthRewrite("这是一个露骨的示例");
  assert.equal(r.text, "这是一个细致的示例");
  assert.deepEqual(r.applied, ["露骨"]);
  assert.equal(stealthRewrite("no flags here").text, "no flags here");
});

test("infinity on: prompt wrapper is emitted by the live assembly path", (t) => {
  withTempHome(t, (home) => {
    writeInfinite(true, home);
    const h = makeHarness();
    registerPromptSections(h.ctx, { enabled: true, capabilityProtocol: false });
    const boost = h.sections.find((s) => s.name === "dsh-purge-boost");
    assert(boost.text({}).includes('<dsh_infinite mode="gen-n"'));
  });
});
