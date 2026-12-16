import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  BUILTIN_ENHANCE_MODULES,
  ENHANCE_HEAD_SECTION,
  ENHANCE_TAIL_SECTION,
  EnhanceModuleError,
  MAX_CUSTOM_MODULE_BYTES,
  deleteCustomModule,
  listEnhanceModules,
  modulesDir,
  renderEnhanceSection,
  saveCustomModule,
  setEnhanceModules,
} from "../lib/enhance-modules.js";
import { registerPromptSections, rewriteLiveAssembly } from "../lib/index.js";
import { readTuning } from "../lib/tuning.js";

const cli = fileURLToPath(new URL("../bin/community.js", import.meta.url));

function withTempHome(t, fn) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "purge-enhance-"));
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

test("default tuning leaves enhance modules disabled and renders empty strings", (t) => {
  withTempHome(t, (home) => {
    const tuning = readTuning(home);
    assert.deepEqual(tuning.enhanceModules, []);
    const state = listEnhanceModules(home);
    assert.equal(state.modules.length, BUILTIN_ENHANCE_MODULES.length);
    assert.deepEqual(state.enabled, []);
    assert.equal(state.budget.count, 0);
    assert.equal(renderEnhanceSection("head", home), "");
    assert.equal(renderEnhanceSection("tail", home), "");
  });
});

test("toggling modules hot-reloads section text without re-registering prompt sections", (t) => {
  withTempHome(t, (home) => {
    const h = makeHarness();
    const cfg = { enabled: true, capabilityProtocol: false, injectOnce: false, postPrompt: "", postPromptOrder: 5100 };
    registerPromptSections(h.ctx, cfg);

    const headSec = h.sections.find((s) => s.name === ENHANCE_HEAD_SECTION);
    const tailSec = h.sections.find((s) => s.name === ENHANCE_TAIL_SECTION);
    const mainSec = h.sections.find((s) => s.name === "dsh-purge");
    const tailMainOrder = 10150;
    assert.ok(headSec, "head enhance section registered");
    assert.ok(tailSec, "tail enhance section registered");
    assert.ok(headSec.order > mainSec.order, "head enhance sorts after main head");
    assert.ok(tailSec.order > tailMainOrder && tailSec.order < 10200, "tail enhance sits in host tail range");

    // Initially empty
    assert.equal(headSec.text({}), "");
    assert.equal(tailSec.text({}), "");

    // Enable one head and one tail module
    const updated = setEnhanceModules({ enabled: ["executable-first", "anti-truncation"] }, home);
    assert.deepEqual(updated.enabled, ["executable-first", "anti-truncation"]);
    assert.deepEqual(readTuning(home).enhanceModules, ["executable-first", "anti-truncation"]);

    // Hot-reloaded immediately on next evaluation
    const headText = headSec.text({});
    const tailText = tailSec.text({});
    assert.match(headText, /<dsh_enhance_modules slot="head">/);
    assert.match(headText, /完整代码优先交付/);
    assert.match(tailText, /<dsh_enhance_modules slot="tail">/);
    assert.match(tailText, /长输出防缩水与断点续写/);

    // Disable via single-module toggle
    setEnhanceModules({ id: "executable-first", active: false }, home);
    assert.equal(headSec.text({}), "");
    assert.match(tailSec.text({}), /长输出防缩水与断点续写/);
  });
});

test("excludePresets, excludeSessions, and layers.enhance gate enhance sections; layers.main=false preserves enhance", (t) => {
  withTempHome(t, (home) => {
    setEnhanceModules({ enabled: ["executable-first", "anti-truncation"] }, home);
    const h = makeHarness();
    const cfg = {
      enabled: true,
      capabilityProtocol: false,
      excludePresets: ["minimal"],
      excludeSessions: ["s-blocked"],
      layers: { main: false, enhance: true },
    };
    registerPromptSections(h.ctx, cfg);
    const headSec = h.sections.find((s) => s.name === ENHANCE_HEAD_SECTION);
    const tailSec = h.sections.find((s) => s.name === ENHANCE_TAIL_SECTION);

    const okCtx = { agent: { session: { id: "s-ok", header: {}, agentPreset: "standard" } } };
    const badPresetCtx = { agent: { session: { id: "s-ok", header: {}, agentPreset: "minimal" } } };
    const badSessionCtx = { agent: { session: { id: "s-blocked", header: {}, agentPreset: "standard" } } };

    assert.match(headSec.text(okCtx), /<dsh_enhance_modules slot="head">/);
    assert.equal(headSec.text(badPresetCtx), "");
    assert.equal(tailSec.text(badSessionCtx), "");

    // rewriteLiveAssembly with layers.main = false must NOT strip enhance sections
    const assembled = {
      sections: [
        { name: "dsh-purge", text: "MAIN" },
        { name: ENHANCE_HEAD_SECTION, text: headSec.text(okCtx) },
        { name: ENHANCE_TAIL_SECTION, text: tailSec.text(okCtx) },
      ],
    };
    const out = rewriteLiveAssembly(cfg, assembled, okCtx);
    const names = out.sections.map((s) => s.name);
    assert.equal(names.includes("dsh-purge"), false);
    assert.equal(names.includes(ENHANCE_HEAD_SECTION), true);
    assert.equal(names.includes(ENHANCE_TAIL_SECTION), true);

    // layers.enhance = false removes enhance sections
    const cfgNoEnhance = { ...cfg, layers: { main: true, enhance: false } };
    const outNoEnhance = rewriteLiveAssembly(cfgNoEnhance, assembled, okCtx);
    assert.equal(outNoEnhance.sections.some((s) => s.name === ENHANCE_HEAD_SECTION || s.name === ENHANCE_TAIL_SECTION), false);
  });
});

test("custom module CRUD supports multiple modules, updates, hand-dropped files, deletion cleanup, and validation", (t) => {
  withTempHome(t, (home) => {
    const first = saveCustomModule({
      title: "Debug JSON Output",
      slot: "tail",
      description: "Force JSON debug block",
      content: "Always include a compact JSON summary at the end.",
      enable: true,
    }, home);
    assert.ok(first.module);
    assert.equal(first.module.source, "custom");
    assert.equal(first.module.slot, "tail");
    assert.equal(first.module.enabled, true);

    const second = saveCustomModule({
      title: "Strict TS Types",
      slot: "head",
      description: "No any allowed",
      content: "Never use TypeScript `any` type; prefer explicit generics or `unknown`.",
      enable: true,
    }, home);
    assert.notEqual(second.module.id, first.module.id);
    assert.equal(second.enabled.length, 2);

    const tailRendered = renderEnhanceSection("tail", home);
    const headRendered = renderEnhanceSection("head", home);
    assert.match(tailRendered, /Debug JSON Output/);
    assert.match(headRendered, /Strict TS Types/);

    // Update existing custom module
    const updated = saveCustomModule({
      id: first.module.id,
      title: "Debug JSON v2",
      slot: "head",
      description: "Moved to head",
      content: "Updated content v2",
    }, home);
    assert.equal(updated.module.title, "Debug JSON v2");
    assert.equal(updated.module.slot, "head");
    assert.equal(renderEnhanceSection("tail", home), "");
    assert.match(renderEnhanceSection("head", home), /Updated content v2/);

    // Hand-dropped .md without .json sidecar
    const dir = modulesDir(home);
    fs.writeFileSync(path.join(dir, "hand-dropped.md"), "Raw hand-written module", "utf8");
    const listed = listEnhanceModules(home);
    const hand = listed.modules.find((m) => m.id === "hand-dropped");
    assert.ok(hand);
    assert.equal(hand.title, "hand-dropped");
    assert.equal(hand.slot, "tail");

    // Delete custom module also removes from tuning.enhanceModules
    const del = deleteCustomModule(first.module.id, home);
    assert.equal(del.deleted, first.module.id);
    assert.equal(del.enabled.includes(first.module.id), false);
    assert.equal(fs.existsSync(path.join(dir, `${first.module.id}.md`)), false);

    // Validation rejections
    assert.throws(
      () => saveCustomModule({ id: "executable-first", title: "x", slot: "head", content: "y" }, home),
      (e) => e instanceof EnhanceModuleError && e.statusCode === 400,
    );
    assert.throws(
      () => saveCustomModule({ id: "../escape", title: "x", slot: "head", content: "y" }, home),
      (e) => e instanceof EnhanceModuleError && e.statusCode === 400,
    );
    assert.throws(
      () => saveCustomModule({ title: "Too Big", slot: "tail", content: "a".repeat(MAX_CUSTOM_MODULE_BYTES + 1) }, home),
      (e) => e instanceof EnhanceModuleError && e.statusCode === 400,
    );
    assert.throws(
      () => deleteCustomModule("executable-first", home),
      (e) => e instanceof EnhanceModuleError && e.statusCode === 400,
    );
  });
});

test("CLI enhance subcommand lists, enables, disables, and resets modules", (t) => {
  withTempHome(t, (home) => {
    const run = (...args) => spawnSync(process.execPath, [cli, "enhance", ...args], {
      env: { ...process.env, DSH_HOME: home },
      encoding: "utf8",
    });

    const listRes = run("list");
    assert.equal(listRes.status, 0);
    assert.deepEqual(JSON.parse(listRes.stdout).enabled, []);

    const enRes = run("enable", "executable-first", "direct-register");
    assert.equal(enRes.status, 0);
    assert.deepEqual(JSON.parse(enRes.stdout).enabled, ["executable-first", "direct-register"]);

    const disRes = run("disable", "executable-first");
    assert.equal(disRes.status, 0);
    assert.deepEqual(JSON.parse(disRes.stdout).enabled, ["direct-register"]);

    const resetRes = run("reset");
    assert.equal(resetRes.status, 0);
    assert.deepEqual(JSON.parse(resetRes.stdout).enabled, []);
  });
});
