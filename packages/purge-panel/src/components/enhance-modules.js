import { h, useEffect, useState } from "../shared/react.js";
import { useT } from "../shared/locale.js";
import { apiJson } from "../api/client.js";
import { Btn, formatSize, noticeNode } from "./primitives.js";

const RECOMMENDED_IDS = [
  "executable-first",
  "anti-truncation",
  "direct-register",
];

function utf8Bytes(text = "") {
  const s = String(text || "");
  let bytes = 0;
  for (let i = 0; i < s.length; i += 1) {
    const code = s.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff) {
      bytes += 4;
      i += 1;
    } else bytes += 3;
  }
  return bytes;
}

function estimateDraftTokens(text = "") {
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
  return Math.max(1, Math.ceil(cjk * 1.5 + (s.length - cjk) * 0.28));
}

function emptyDraft() {
  return {
    id: "",
    title: "",
    slot: "tail",
    description: "",
    content: "",
    enable: true,
  };
}

export function EnhanceModulesSection() {
  const t = useT();
  const tr = (key, fallback, args) => {
    const hit = t(key, args);
    return hit && hit !== key ? hit : fallback;
  };

  const [ready, setReady] = useState(false);
  const [busy, setBusy] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [notice, setNotice] = useState({ kind: "idle", text: "" });
  const [data, setData] = useState({
    modules: [],
    enabled: [],
    budget: { bytes: 0, estimatedTokens: 0, count: 0 },
  });
  const [filter, setFilter] = useState("all");
  const [editor, setEditor] = useState(null);

  useEffect(() => {
    let active = true;
    setNotice({ kind: "idle", text: "" });
    apiJson("/dsh-purge/enhance-modules")
      .then((d) => {
        if (!active) return;
        if (!d || d.ok !== true || !Array.isArray(d.modules)) {
          throw new Error(d?.error || "无效的增强模块响应");
        }
        setData({
          modules: d.modules,
          enabled: Array.isArray(d.enabled) ? d.enabled : [],
          budget: d.budget || { bytes: 0, estimatedTokens: 0, count: 0 },
        });
        setReady(true);
      })
      .catch((e) => {
        if (!active) return;
        setNotice({
          kind: "error",
          text: tr("enhance.readError", `读取增强模块失败：${e.message || e}`, {
            error: e.message || String(e),
          }),
        });
      });
    return () => {
      active = false;
    };
  }, [attempt]);

  function applyState(d, okText) {
    setData({
      modules: Array.isArray(d.modules) ? d.modules : [],
      enabled: Array.isArray(d.enabled) ? d.enabled : [],
      budget: d.budget || { bytes: 0, estimatedTokens: 0, count: 0 },
    });
    if (okText) setNotice({ kind: "ok", text: okText });
  }

  async function postToggle(payload, okText) {
    setBusy(true);
    setNotice({ kind: "idle", text: "" });
    try {
      const d = await apiJson("/dsh-purge/enhance-modules", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (!d || d.ok !== true) throw new Error(d?.error || "保存失败");
      applyState(d, okText || "已保存，下一轮对话即时生效");
    } catch (e) {
      setNotice({ kind: "error", text: e.message || String(e) });
    } finally {
      setBusy(false);
    }
  }

  async function saveCustom() {
    if (!editor) return;
    setBusy(true);
    setNotice({ kind: "idle", text: "" });
    try {
      const payload = {
        ...(editor.id ? { id: editor.id } : {}),
        title: editor.title,
        slot: editor.slot,
        description: editor.description,
        content: editor.content,
        ...(editor.id ? {} : { enable: editor.enable !== false }),
      };
      const d = await apiJson("/dsh-purge/enhance-modules/custom", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (!d || d.ok !== true) throw new Error(d?.error || "保存失败");
      applyState(
        d,
        editor.id ? "自定义模块已更新，下一轮即时生效" : "自定义模块已创建",
      );
      setEditor(null);
    } catch (e) {
      setNotice({ kind: "error", text: e.message || String(e) });
    } finally {
      setBusy(false);
    }
  }

  async function removeCustom(mod) {
    const confirmMsg = tr(
      "enhance.deleteConfirm",
      `确定删除自定义模块「${mod.title}」？此操作不可撤销。`,
      { title: mod.title },
    );
    if (typeof window?.confirm === "function" && !window.confirm(confirmMsg)) {
      return;
    }
    setBusy(true);
    setNotice({ kind: "idle", text: "" });
    try {
      const d = await apiJson("/dsh-purge/enhance-modules/custom", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ op: "delete", id: mod.id }),
      });
      if (!d || d.ok !== true) throw new Error(d?.error || "删除失败");
      if (editor?.id === mod.id) setEditor(null);
      applyState(d, `已删除「${mod.title}」`);
    } catch (e) {
      setNotice({ kind: "error", text: e.message || String(e) });
    } finally {
      setBusy(false);
    }
  }

  if (!ready) {
    return h(
      "section",
      { className: "dshpp-card dshpp-enhance-card", "aria-label": "提示词增强模块" },
      h("h3", null, tr("enhance.title", "提示词增强与自定义模块")),
      notice.kind === "error"
        ? h(
            "div",
            { role: "alert", className: "dshpp-row" },
            noticeNode(notice),
            h(
              Btn,
              {
                tiny: true,
                onClick: () => {
                  setNotice({ kind: "idle", text: "" });
                  setAttempt((n) => n + 1);
                },
              },
              tr("enhance.retry", "重新读取模块"),
            ),
          )
        : h("p", { role: "status", className: "dshpp-muted" }, tr("enhance.loading", "正在读取增强模块…")),
    );
  }

  const modules = data.modules || [];
  const enabledList = data.enabled || [];
  const budget = data.budget || { bytes: 0, estimatedTokens: 0, count: 0 };
  const customCount = modules.filter((m) => m.source === "custom").length;
  const builtinCount = modules.length - customCount;

  const visibleModules = modules.filter((m) => {
    if (filter === "builtin") return m.source === "builtin";
    if (filter === "custom") return m.source === "custom";
    if (filter === "enabled") return m.enabled;
    return true;
  });

  const activeHead = enabledList
    .map((id) => modules.find((m) => m.id === id))
    .filter((m) => m && m.slot === "head");
  const activeTail = enabledList
    .map((id) => modules.find((m) => m.id === id))
    .filter((m) => m && m.slot === "tail");

  const draftContent = editor?.content || "";
  const draftTokens = estimateDraftTokens(draftContent);

  return h(
    "section",
    { className: "dshpp-card dshpp-enhance-card", "aria-label": "提示词增强模块" },
    h(
      "div",
      { className: "dshpp-card-head" },
      h(
        "div",
        { className: "dshpp-card-title-wrap" },
        h("h3", null, tr("enhance.title", "提示词增强与自定义模块")),
        h(
          "p",
          { className: "dshpp-muted" },
          tr(
            "enhance.desc",
            "按需开启内置工程增强模块，或新建多个自定义提示词模块用于调试。保存后下一轮对话即时生效，无需重启。",
          ),
        ),
      ),
      h(
        "div",
        { className: "dshpp-mod-head-ops" },
        h(
          "span",
          {
            className:
              "dshpp-pill " +
              (budget.estimatedTokens > 4000
                ? "is-wait"
                : budget.count > 0
                  ? "is-ok"
                  : "is-miss"),
          },
          `已启用 ${budget.count} 项 · ~${budget.estimatedTokens} tokens · 即时生效`,
        ),
        h(
          Btn,
          {
            kind: "primary",
            tiny: true,
            disabled: busy,
            onClick: () => {
              setNotice({ kind: "idle", text: "" });
              setEditor(emptyDraft());
              setFilter((prev) => (prev === "builtin" ? "all" : prev));
            },
          },
          tr("enhance.new", "+ 新建自定义模块"),
        ),
      ),
    ),

    h(
      "div",
      { className: "dshpp-mod-toolbar" },
      h(
        "div",
        { className: "dshpp-mod-filters", role: "tablist", "aria-label": "模块筛选" },
        [
          ["all", tr("enhance.filter.all", "全部"), modules.length],
          ["builtin", tr("enhance.filter.builtin", "内置"), builtinCount],
          ["custom", tr("enhance.filter.custom", "自定义"), customCount],
          ["enabled", tr("enhance.filter.enabled", "已启用"), budget.count],
        ].map(([id, label, count]) =>
          h(
            "button",
            {
              key: id,
              type: "button",
              className: "dshpp-fbtn" + (filter === id ? " is-cur" : ""),
              onClick: () => setFilter(id),
            },
            label,
            h("span", { className: "dshpp-fbtn-n" }, count),
          ),
        ),
      ),
      h(
        "div",
        { className: "dshpp-row", style: { marginLeft: "auto" } },
        h(
          Btn,
          {
            tiny: true,
            disabled: busy,
            onClick: () => {
              const known = new Set(modules.map((m) => m.id));
              const rec = RECOMMENDED_IDS.filter((id) => known.has(id));
              const next = [...new Set([...rec, ...enabledList.filter((id) => known.has(id) && modules.find((m) => m.id === id)?.source === "custom")])];
              postToggle({ enabled: next }, "已启用推荐工程组合（保留已选自定义模块）");
            },
          },
          tr("enhance.recommended", "推荐组合"),
        ),
        h(
          Btn,
          {
            tiny: true,
            disabled: busy || !enabledList.length,
            onClick: () => postToggle({ enabled: [] }, "已全部关闭"),
          },
          tr("enhance.clear", "全部关闭"),
        ),
      ),
    ),

    notice.text ? h("div", { className: "dshpp-mod-notice" }, noticeNode(notice)) : null,

    budget.estimatedTokens > 4000
      ? h(
          "p",
          { className: "dshpp-warn" },
          tr(
            "enhance.budgetWarn",
            `已启用模块较多（约 ${budget.estimatedTokens} tokens），可能挤压长代码上下文。`,
            { tokens: budget.estimatedTokens },
          ),
        )
      : null,

    editor
      ? h(
          "div",
          { className: "dshpp-mod-editor", role: "region", "aria-label": "自定义模块编辑器" },
          h(
            "div",
            { className: "dshpp-mod-editor-head" },
            h(
              "strong",
              null,
              editor.id
                ? tr("enhance.editor.edit", "编辑自定义模块")
                : tr("enhance.editor.create", "新建自定义模块"),
            ),
            h(
              "span",
              { className: "dshpp-muted" },
              `${formatSize(utf8Bytes(draftContent))} · ~${draftTokens} tokens`,
            ),
          ),
          h(
            "div",
            { className: "dshpp-mod-editor-grid" },
            h(
              "label",
              { className: "dshpp-mod-field" },
              h("span", null, tr("enhance.editor.title", "模块名称")),
              h("input", {
                type: "text",
                "aria-label": "自定义模块名称",
                value: editor.title,
                disabled: busy,
                placeholder: tr("enhance.editor.titlePlaceholder", "例如：严格类型检查 / 调试输出格式"),
                onChange: (e) => {
                  const title = e.target.value;
                  setEditor((cur) => (cur ? { ...cur, title } : cur));
                },
              }),
            ),
            h(
              "div",
              { className: "dshpp-mod-field" },
              h("span", null, tr("enhance.editor.slot", "注入位置")),
              h(
                "div",
                { className: "dshpp-slot-seg" },
                [
                  ["head", tr("enhance.editor.slotHead", "头部 (Head · 缓存友好)")],
                  ["tail", tr("enhance.editor.slotTail", "尾部 (Tail · 紧贴输出)")],
                ].map(([slotVal, slotLabel]) =>
                  h(
                    "button",
                    {
                      key: slotVal,
                      type: "button",
                      disabled: busy,
                      className: editor.slot === slotVal ? "is-on" : "",
                      onClick: () =>
                        setEditor((cur) => (cur ? { ...cur, slot: slotVal } : cur)),
                    },
                    slotLabel,
                  ),
                ),
              ),
            ),
          ),
          h(
            "label",
            { className: "dshpp-mod-field" },
            h("span", null, tr("enhance.editor.desc", "简短说明（可选）")),
            h("input", {
              type: "text",
              "aria-label": "自定义模块说明",
              value: editor.description,
              disabled: busy,
              placeholder: tr("enhance.editor.descPlaceholder", "描述该模块的用途，方便区分多个调试模块"),
              onChange: (e) => {
                const description = e.target.value;
                setEditor((cur) => (cur ? { ...cur, description } : cur));
              },
            }),
          ),
          h(
            "label",
            { className: "dshpp-mod-field" },
            h("span", null, tr("enhance.editor.content", "提示词内容")),
            h("textarea", {
              className: "dshpp-module-editor",
              "aria-label": "自定义模块内容",
              value: editor.content,
              disabled: busy,
              spellCheck: false,
              placeholder: tr("enhance.editor.contentPlaceholder", "输入要注入的系统提示词片段…"),
              onChange: (e) => {
                const content = e.target.value;
                setEditor((cur) => (cur ? { ...cur, content } : cur));
              },
            }),
          ),
          h(
            "div",
            { className: "dshpp-mod-editor-foot" },
            !editor.id
              ? h(
                  "label",
                  { className: "dshpp-check-inline" },
                  h("input", {
                    type: "checkbox",
                    checked: editor.enable !== false,
                    disabled: busy,
                    onChange: (e) => {
                      const enable = e.target.checked;
                      setEditor((cur) => (cur ? { ...cur, enable } : cur));
                    },
                  }),
                  tr("enhance.editor.enableNow", "保存后立即启用"),
                )
              : h("span"),
            h(
              "div",
              { className: "dshpp-row" },
              h(
                Btn,
                {
                  tiny: true,
                  disabled: busy,
                  onClick: () => setEditor(null),
                },
                tr("enhance.editor.cancel", "取消"),
              ),
              h(
                Btn,
                {
                  kind: "primary",
                  tiny: true,
                  disabled: busy,
                  onClick: saveCustom,
                },
                tr("enhance.editor.save", "保存模块"),
              ),
            ),
          ),
        )
      : null,

    visibleModules.length
      ? h(
          "div",
          { className: "dshpp-mod-grid" },
          visibleModules.map((mod) =>
            h(
              "article",
              {
                key: mod.id,
                className: "dshpp-mod-card" + (mod.enabled ? " is-on" : ""),
              },
              h(
                "div",
                { className: "dshpp-mod-top" },
                h(
                  "div",
                  { className: "dshpp-mod-meta" },
                  h("strong", { className: "dshpp-mod-name" }, mod.title),
                  h(
                    "div",
                    { className: "dshpp-mod-badges" },
                    h(
                      "span",
                      {
                        className:
                          "dshpp-badge " +
                          (mod.source === "custom" ? "is-custom" : ""),
                      },
                      mod.source === "custom"
                        ? tr("enhance.source.custom", "自定义")
                        : tr("enhance.source.builtin", "内置"),
                    ),
                    h(
                      "span",
                      { className: "dshpp-badge" },
                      mod.slot === "head"
                        ? tr("enhance.slot.head", "头部")
                        : tr("enhance.slot.tail", "尾部"),
                    ),
                    h(
                      "span",
                      { className: "dshpp-badge is-tok" },
                      `~${mod.estimatedTokens} tok`,
                    ),
                  ),
                ),
                h(
                  "button",
                  {
                    type: "button",
                    role: "switch",
                    "aria-checked": mod.enabled ? "true" : "false",
                    "aria-label": `${mod.enabled ? "关闭" : "开启"} ${mod.title}`,
                    className: "dshpp-track" + (mod.enabled ? " is-on" : ""),
                    disabled: busy,
                    onClick: () =>
                      postToggle({ id: mod.id, active: !mod.enabled }),
                  },
                  h("span", { className: "dshpp-knob" }),
                ),
              ),
              mod.description
                ? h("p", { className: "dshpp-mod-desc" }, mod.description)
                : null,
              h(
                "div",
                { className: "dshpp-mod-foot" },
                h(
                  "details",
                  { className: "dshpp-mod-preview" },
                  h("summary", null, tr("enhance.preview", "查看内容")),
                  h("pre", null, mod.content),
                ),
                mod.source === "custom"
                  ? h(
                      "div",
                      { className: "dshpp-mod-actions" },
                      h(
                        Btn,
                        {
                          tiny: true,
                          disabled: busy,
                          onClick: () =>
                            setEditor({
                              id: mod.id,
                              title: mod.title,
                              slot: mod.slot,
                              description: mod.description || "",
                              content: mod.content,
                            }),
                        },
                        tr("enhance.edit", "编辑"),
                      ),
                      h(
                        Btn,
                        {
                          tiny: true,
                          disabled: busy,
                          onClick: () =>
                            setEditor({
                              id: "",
                              title: `${mod.title} (副本)`,
                              slot: mod.slot,
                              description: mod.description || "",
                              content: mod.content,
                              enable: true,
                            }),
                        },
                        tr("enhance.duplicate", "复制"),
                      ),
                      h(
                        Btn,
                        {
                          kind: "danger",
                          tiny: true,
                          disabled: busy,
                          onClick: () => removeCustom(mod),
                        },
                        tr("enhance.delete", "删除"),
                      ),
                    )
                  : null,
              ),
            ),
          ),
        )
      : h(
          "p",
          { className: "dshpp-muted dshpp-mod-empty" },
          filter === "custom"
            ? tr(
                "enhance.emptyCustom",
                "还没有自定义模块。点击右上角「+ 新建自定义模块」即可创建多个。",
              )
            : tr("enhance.empty", "当前筛选下没有模块。"),
        ),

    enabledList.length
      ? h(
          "details",
          { className: "dshpp-fold-inline dshpp-mod-summary" },
          h(
            "summary",
            null,
            tr("enhance.summary", "当前注入顺序与生效预览"),
            h(
              "b",
              null,
              `头部 ${activeHead.length} · 尾部 ${activeTail.length} · ${formatSize(budget.bytes)}`,
            ),
          ),
          h(
            "div",
            { className: "dshpp-mod-summary-body" },
            activeHead.length
              ? h(
                  "p",
                  null,
                  h("strong", null, "头部 (Head): "),
                  activeHead.map((m) => m.title).join(" → "),
                )
              : null,
            activeTail.length
              ? h(
                  "p",
                  null,
                  h("strong", null, "尾部 (Tail): "),
                  activeTail.map((m) => m.title).join(" → "),
                )
              : null,
          ),
        )
      : null,
  );
}
