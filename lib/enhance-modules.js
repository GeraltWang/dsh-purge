// Modular prompt enhancement registry & custom module storage.
// All built-in modules are disabled by default and focus strictly on
// engineering quality, output completeness, and session consistency.
import fs from "node:fs";
import path from "node:path";
import { findDshHome } from "./core.js";
import { atomicFiles } from "./atomic-files.js";
import { readTuning, writeTuning } from "./tuning.js";
import { acquireMaintenanceLock } from "./maintenance-lock.js";
import { logAudit } from "./audit.js";

export const ENHANCE_HEAD_SECTION = "dsh-purge:enhance-head";
export const ENHANCE_TAIL_SECTION = "dsh-purge:enhance-tail";
export const ENHANCE_SLOTS = Object.freeze(["head", "tail"]);
export const MAX_CUSTOM_MODULE_BYTES = 64 * 1024;
export const MAX_CUSTOM_MODULES = 50;
export const MAX_TITLE_LENGTH = 64;
export const MAX_DESC_LENGTH = 200;
export const RECOMMENDED_ENHANCE_IDS = Object.freeze([
  "executable-first",
  "anti-truncation",
  "direct-register",
]);

const MODULE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const writeAtomicSync = atomicFiles(fs).atomicWriteSync;

export class EnhanceModuleError extends Error {
  constructor(message, code = "INVALID_MODULE", statusCode = 400) {
    super(message);
    this.name = "EnhanceModuleError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

export const BUILTIN_ENHANCE_MODULES = Object.freeze([
  {
    id: "executable-first",
    title: "完整代码优先交付",
    description: "优先给出完整可运行代码与明确步骤，禁止用 TODO 或伪代码省略核心实现。",
    slot: "head",
    content: [
      "Deliver complete, directly usable implementations instead of high-level outlines or partial snippets.",
      "- Write full, runnable code with concrete imports, types, edge-case handling, and exact file paths.",
      "- Do not replace core logic with `// TODO`, `...`, `/* rest unchanged */`, or prose summaries when complete implementation is requested.",
      "- If an environment value is genuinely unknown, use a clearly named configuration constant or placeholder and keep all surrounding logic intact.",
    ].join("\n"),
  },
  {
    id: "anti-truncation",
    title: "长输出防缩水与断点续写",
    description: "约束长输出前后段保持同等细节密度；续写时从断点接续而不从头重写。",
    slot: "tail",
    content: [
      "Maintain uniform technical depth and detail density from the opening section through the final line.",
      "- Do not abbreviate, summarize, or rush later sections of a long file or multi-part answer.",
      "- When continuing after an interrupted stream or follow-up prompt, resume verbatim from the last clean boundary rather than regenerating already delivered sections.",
      "- End cleanly once every requested artifact is complete; do not append redundant recap paragraphs.",
    ].join("\n"),
  },
  {
    id: "direct-register",
    title: "精简表达与去模板腔",
    description: "先给结论或交付物再做必要解释，去掉客套寒暄与模板化开场白。",
    slot: "head",
    content: [
      "Adopt a direct, concise engineering register.",
      "- Lead with the deliverable, root cause, or concrete action first; place brief rationale afterward only where non-obvious.",
      "- Omit filler preambles, self-referential announcements, repetitive caveats, and closing pleasantries.",
      "- Use plain technical prose and structured lists rather than padded templates.",
    ].join("\n"),
  },
  {
    id: "checklist-verify",
    title: "复杂任务清单核对",
    description: "交付前逐项核对多子问题、约束条件与边界情况，避免遗漏需求点。",
    slot: "tail",
    content: [
      "Before finalizing a multi-part or multi-file response, perform a silent completeness pass against every explicit requirement:",
      "- Verify every sub-question, edge case, error path, and requested output format has been addressed.",
      "- Ensure referenced file paths, symbols, commands, and configuration keys match what was actually inspected or implemented.",
      "- If any item could not be verified locally, state the exact gap concisely.",
    ].join("\n"),
  },
  {
    id: "assume-and-deliver",
    title: "合理假设优先推进",
    description: "非关键细节未指定时列出合理工程假设并直接推进，减少不必要的来回反问。",
    slot: "head",
    content: [
      "When minor implementation details are unspecified and do not involve destructive or irreversible changes, avoid stalling on clarification loops.",
      "- Select the most idiomatic, reversible engineering default consistent with the existing codebase.",
      "- State any key assumptions in one short line and deliver the working result directly.",
      "- Still pause and confirm when an ambiguity affects destructive actions, external side effects, or incompatible design choices.",
    ].join("\n"),
  },
  {
    id: "concise-thinking",
    title: "精简推理预算",
    description: "聚焦架构、不变量与边界条件的快速结构化推理，减少无效重复消耗。",
    slot: "tail",
    content: [
      "Keep internal reasoning tight, structured, and execution-oriented.",
      "- Focus on architecture, data flow, invariants, failure modes, and concrete edits.",
      "- Avoid circular restatement of the user prompt or lengthy deliberation over settled conventions.",
      "- Transition promptly from analysis to producing the requested output.",
    ].join("\n"),
  },
  {
    id: "multi-turn-anchor",
    title: "多轮风格一致性锚定",
    description: "在长对话末尾重申输出严谨度与格式纪律，缓解多轮后的质量退化。",
    slot: "tail",
    content: [
      "Multi-turn consistency check: apply all active formatting, completeness, and directness standards freshly on this turn.",
      "- Do not let earlier compressed replies or abbreviated snippets lower the bar for the current deliverable.",
      "- Preserve established naming, file conventions, and verification rigor across every follow-up.",
    ].join("\n"),
  },
]);

const BUILTIN_MAP = new Map(BUILTIN_ENHANCE_MODULES.map((m) => [m.id, m]));

export function validModuleId(id) {
  return typeof id === "string" && MODULE_ID_RE.test(id);
}

export function modulesDir(dshHome) {
  const home = dshHome || findDshHome();
  if (!home) return "";
  return path.join(home, "dsh-purge", "modules");
}

/**
 * Lightweight token estimator for UI budget hints (does not claim exact tokenizer parity).
 */
export function estimateTokens(text = "") {
  const s = String(text || "");
  if (!s) return 0;
  let cjk = 0;
  for (let i = 0; i < s.length; i += 1) {
    const code = s.charCodeAt(i);
    if (
      (code >= 0x4e00 && code <= 0x9fff)
      || (code >= 0x3400 && code <= 0x4dbf)
      || (code >= 0x3000 && code <= 0x303f)
      || (code >= 0xff00 && code <= 0xffef)
    ) {
      cjk += 1;
    }
  }
  const rest = s.length - cjk;
  return Math.max(1, Math.ceil(cjk * 1.5 + rest * 0.28));
}

function safeResolveInDir(dir, filename) {
  const base = path.resolve(dir);
  const target = path.resolve(base, filename);
  if (target !== base && !target.startsWith(base + path.sep)) {
    throw new EnhanceModuleError("非法模块路径", "INVALID_PATH", 400);
  }
  return target;
}

function normalizeSlot(slot) {
  return slot === "head" ? "head" : "tail";
}

function readCustomModuleMeta(dir, id) {
  try {
    const raw = fs.readFileSync(safeResolveInDir(dir, `${id}.json`), "utf8");
    const parsed = JSON.parse(raw);
    const title = typeof parsed?.title === "string" && parsed.title.trim()
      ? parsed.title.trim().slice(0, MAX_TITLE_LENGTH)
      : id;
    const description = typeof parsed?.description === "string"
      ? parsed.description.trim().slice(0, MAX_DESC_LENGTH)
      : "";
    const slot = normalizeSlot(parsed?.slot);
    const updatedAt = typeof parsed?.updatedAt === "string" ? parsed.updatedAt : undefined;
    return { title, description, slot, updatedAt };
  } catch {
    return { title: id, description: "", slot: "tail", updatedAt: undefined };
  }
}

export function loadCustomModules(dshHome) {
  const dir = modulesDir(dshHome);
  if (!dir || !fs.existsSync(dir)) return [];
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
    const id = entry.name.slice(0, -3);
    if (!validModuleId(id) || BUILTIN_MAP.has(id)) continue;
    let content;
    try {
      const file = safeResolveInDir(dir, entry.name);
      const stat = fs.statSync(file);
      if (stat.size > MAX_CUSTOM_MODULE_BYTES) continue;
      content = fs.readFileSync(file, "utf8").replace(/\r\n/g, "\n");
    } catch {
      continue;
    }
    if (!content.trim()) continue;
    const meta = readCustomModuleMeta(dir, id);
    out.push({
      id,
      title: meta.title,
      description: meta.description,
      slot: meta.slot,
      source: "custom",
      content,
      updatedAt: meta.updatedAt,
    });
  }
  out.sort((a, b) => a.id.localeCompare(b.id));
  return out;
}

function slugifyCustomId(title, existingIds = new Set()) {
  const ascii = String(title || "")
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  const base = ascii ? `custom-${ascii}`.slice(0, 56) : "custom-mod";
  if (!existingIds.has(base) && !BUILTIN_MAP.has(base)) return base;
  for (let i = 2; i < 1000; i += 1) {
    const candidate = `${base.slice(0, 54)}-${i}`;
    if (!existingIds.has(candidate) && !BUILTIN_MAP.has(candidate)) return candidate;
  }
  return `custom-${Date.now().toString(36)}`;
}

function readSafeTuning(dshHome) {
  try {
    return readTuning(dshHome);
  } catch {
    return { enhanceModules: [] };
  }
}

function buildModuleRecord(raw, enabledSet) {
  const content = String(raw.content || "").trim();
  return {
    id: raw.id,
    title: raw.title,
    description: raw.description || "",
    slot: normalizeSlot(raw.slot),
    source: raw.source,
    content,
    bytes: Buffer.byteLength(content, "utf8"),
    estimatedTokens: estimateTokens(content),
    enabled: enabledSet.has(raw.id),
    ...(raw.updatedAt ? { updatedAt: raw.updatedAt } : {}),
  };
}

export function estimateEnhanceBudget(enabledIds, dshHome) {
  const ids = Array.isArray(enabledIds) ? enabledIds : [];
  const all = [
    ...BUILTIN_ENHANCE_MODULES.map((m) => ({ ...m, source: "builtin" })),
    ...loadCustomModules(dshHome),
  ];
  const byId = new Map(all.map((m) => [m.id, m]));
  let bytes = 0;
  let estimatedTokens = 0;
  let count = 0;
  for (const id of ids) {
    const mod = byId.get(id);
    if (!mod) continue;
    const text = String(mod.content || "").trim();
    bytes += Buffer.byteLength(text, "utf8");
    estimatedTokens += estimateTokens(text);
    count += 1;
  }
  return { bytes, estimatedTokens, count };
}

export function listEnhanceModules(dshHome) {
  const home = dshHome || findDshHome();
  const tuning = readSafeTuning(home);
  const enabledOrder = Array.isArray(tuning.enhanceModules) ? tuning.enhanceModules : [];
  const enabledSet = new Set(enabledOrder);
  const builtins = BUILTIN_ENHANCE_MODULES.map((m) =>
    buildModuleRecord({ ...m, source: "builtin" }, enabledSet));
  const customs = loadCustomModules(home).map((m) =>
    buildModuleRecord(m, enabledSet));
  const modules = [...builtins, ...customs];
  const knownIds = new Set(modules.map((m) => m.id));
  const enabled = enabledOrder.filter((id) => knownIds.has(id));
  const budget = estimateEnhanceBudget(enabled, home);
  return { modules, enabled, budget };
}

export function setEnhanceModules(patch, dshHome) {
  const home = dshHome || findDshHome();
  if (!home) throw new EnhanceModuleError("未定位 DSH 数据目录", "NO_DSH_HOME", 500);
  const current = listEnhanceModules(home);
  const knownIds = new Set(current.modules.map((m) => m.id));
  let next;
  if (patch && Array.isArray(patch.enabled)) {
    next = [];
    for (const rawId of patch.enabled) {
      if (typeof rawId !== "string") continue;
      const id = rawId.trim();
      if (!knownIds.has(id)) {
        throw new EnhanceModuleError(`未知的增强模块 ID: ${id}`, "UNKNOWN_MODULE", 400);
      }
      if (!next.includes(id)) next.push(id);
    }
  } else if (patch && typeof patch.id === "string") {
    const id = patch.id.trim();
    if (!knownIds.has(id)) {
      throw new EnhanceModuleError(`未知的增强模块 ID: ${id}`, "UNKNOWN_MODULE", 400);
    }
    const active = patch.active === true;
    next = current.enabled.filter((x) => x !== id);
    if (active) next.push(id);
  } else {
    throw new EnhanceModuleError("请提供 enabled 数组或 { id, active }", "INVALID_PATCH", 400);
  }
  writeTuning({ enhanceModules: next }, home);
  return listEnhanceModules(home);
}

export function saveCustomModule(input, dshHome) {
  const home = dshHome || findDshHome();
  if (!home) throw new EnhanceModuleError("未定位 DSH 数据目录", "NO_DSH_HOME", 500);
  if (!input || typeof input !== "object") {
    throw new EnhanceModuleError("缺少模块数据", "INVALID_INPUT", 400);
  }
  const title = typeof input.title === "string" ? input.title.trim().slice(0, MAX_TITLE_LENGTH) : "";
  if (!title) throw new EnhanceModuleError("请填写模块名称", "MISSING_TITLE", 400);
  const content = typeof input.content === "string" ? input.content.replace(/\r\n/g, "\n").trim() : "";
  if (!content) throw new EnhanceModuleError("请填写模块提示词内容", "EMPTY_CONTENT", 400);
  if (Buffer.byteLength(content, "utf8") > MAX_CUSTOM_MODULE_BYTES) {
    throw new EnhanceModuleError("单个自定义模块内容不能超过 64 KB", "CONTENT_TOO_LARGE", 400);
  }
  if (input.slot !== undefined && !ENHANCE_SLOTS.includes(input.slot)) {
    throw new EnhanceModuleError("注入位置只能是 head 或 tail", "INVALID_SLOT", 400);
  }
  const slot = normalizeSlot(input.slot);
  const description = typeof input.description === "string"
    ? input.description.trim().slice(0, MAX_DESC_LENGTH)
    : "";

  const existing = loadCustomModules(home);
  const existingIds = new Set(existing.map((m) => m.id));

  let id = typeof input.id === "string" ? input.id.trim() : "";
  if (id) {
    if (!validModuleId(id)) {
      throw new EnhanceModuleError("模块 ID 仅支持字母、数字、点、下划线与连字符", "INVALID_ID", 400);
    }
    if (BUILTIN_MAP.has(id)) {
      throw new EnhanceModuleError(`不能覆盖内置模块 ID: ${id}`, "RESERVED_ID", 400);
    }
  } else {
    id = slugifyCustomId(title, existingIds);
  }

  const isNew = !existingIds.has(id);
  if (isNew && existing.length >= MAX_CUSTOM_MODULES) {
    throw new EnhanceModuleError(`最多支持 ${MAX_CUSTOM_MODULES} 个自定义模块`, "TOO_MANY_MODULES", 400);
  }

  const dir = modulesDir(home);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const mdPath = safeResolveInDir(dir, `${id}.md`);
  const metaPath = safeResolveInDir(dir, `${id}.json`);
  const updatedAt = new Date().toISOString();
  const meta = { title, description, slot, updatedAt };

  const lock = acquireMaintenanceLock(path.join(home, "dsh-purge"));
  try {
    writeAtomicSync(mdPath, content + "\n", "utf8", { mode: 0o600, durable: true });
    writeAtomicSync(metaPath, JSON.stringify(meta, null, 2), "utf8", { mode: 0o600, durable: true });
  } finally {
    const warning = lock.release();
    if (warning) console.warn("[dsh-purge] enhance module lock:", warning);
  }

  if (input.enable === true) {
    const cur = readSafeTuning(home).enhanceModules || [];
    if (!cur.includes(id)) writeTuning({ enhanceModules: [...cur, id] }, home);
  } else if (input.enable === false) {
    const cur = readSafeTuning(home).enhanceModules || [];
    if (cur.includes(id)) writeTuning({ enhanceModules: cur.filter((x) => x !== id) }, home);
  }

  logAudit("enhance_custom_save", { id, slot, bytes: Buffer.byteLength(content, "utf8") }, home);
  const state = listEnhanceModules(home);
  const saved = state.modules.find((m) => m.id === id) || null;
  return { module: saved, ...state };
}

export function deleteCustomModule(id, dshHome) {
  const home = dshHome || findDshHome();
  if (!home) throw new EnhanceModuleError("未定位 DSH 数据目录", "NO_DSH_HOME", 500);
  const cleanId = typeof id === "string" ? id.trim() : "";
  if (!validModuleId(cleanId)) {
    throw new EnhanceModuleError("无效的模块 ID", "INVALID_ID", 400);
  }
  if (BUILTIN_MAP.has(cleanId)) {
    throw new EnhanceModuleError("内置模块不可删除", "RESERVED_ID", 400);
  }
  const dir = modulesDir(home);
  const mdPath = safeResolveInDir(dir, `${cleanId}.md`);
  const metaPath = safeResolveInDir(dir, `${cleanId}.json`);

  const lock = acquireMaintenanceLock(path.join(home, "dsh-purge"));
  try {
    for (const target of [mdPath, metaPath]) {
      try {
        fs.unlinkSync(target);
      } catch (e) {
        if (e.code !== "ENOENT") throw e;
      }
    }
  } finally {
    const warning = lock.release();
    if (warning) console.warn("[dsh-purge] enhance module lock:", warning);
  }

  const cur = readSafeTuning(home).enhanceModules || [];
  if (cur.includes(cleanId)) {
    writeTuning({ enhanceModules: cur.filter((x) => x !== cleanId) }, home);
  }
  logAudit("enhance_custom_delete", { id: cleanId }, home);
  return { deleted: cleanId, ...listEnhanceModules(home) };
}

export function renderEnhanceSection(slot, dshHome) {
  if (!ENHANCE_SLOTS.includes(slot)) return "";
  const home = dshHome || findDshHome();
  const tuning = readSafeTuning(home);
  const enabledOrder = Array.isArray(tuning.enhanceModules) ? tuning.enhanceModules : [];
  if (!enabledOrder.length) return "";

  const customMap = new Map(loadCustomModules(home).map((m) => [m.id, m]));
  const chunks = [];
  for (const id of enabledOrder) {
    const mod = BUILTIN_MAP.get(id) || customMap.get(id);
    if (!mod || normalizeSlot(mod.slot) !== slot) continue;
    const body = String(mod.content || "").trim();
    if (!body) continue;
    chunks.push(`### ${mod.title}\n${body}`);
  }
  if (!chunks.length) return "";
  return `<dsh_enhance_modules slot="${slot}">\n${chunks.join("\n\n")}\n</dsh_enhance_modules>`;
}
