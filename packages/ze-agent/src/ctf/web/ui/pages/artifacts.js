/** Run artifact browser: file tree, content preview, and file inspector. */
import { h, patch } from "../lib/dom.js";
import { api, raw } from "../lib/api.js";
import { bytes, formatDateTime } from "../lib/fmt.js";
import { renderMarkdown } from "../lib/md.js";
import { emptyState } from "../components/kit.js";
import { toast } from "../components/toast.js";
import { mountWorkspace } from "./workspace.js";

const ROOT_ORDER = ["writeup", "exploit", "mirror", "source", "local-lab"];
function groupName(path) { return path === "writeup.md" || path.startsWith("writeup/") ? "writeup" : path.split("/")[0]; }
function apiPath(runID, path) { return `/api/runs/${encodeURIComponent(runID)}/artifacts/${path.split("/").map(encodeURIComponent).join("/")}`; }
function routePath(runID, path) { return `#/runs/${encodeURIComponent(runID)}/artifacts/${path.split("/").map(encodeURIComponent).join("/")}`; }
function fileIcon(path) {
	if (path.endsWith(".md")) return "▤";
	if (/\.(js|ts|py|sh|json|txt|html|css|c|cpp|go|rs)$/.test(path)) return "⌘";
	if (/\.(png|jpg|jpeg|gif|webp|svg)$/.test(path)) return "▧";
	return "▣";
}
function isBinary(buffer) { return new Uint8Array(buffer.slice(0, 4096)).includes(0); }

export async function mount(el, params) {
	const { id: runID } = params;
	const pathParts = Array.isArray(params.path) ? params.path : null;
	const idEnc = encodeURIComponent(runID);
	return mountWorkspace(el, {
		runID, tab: "artifacts",
		tabs: [["console", "控制台", `#/runs/${idEnc}/console`], ["live", "实况", `#/runs/${idEnc}/live`], ["forest", "森林", `#/runs/${idEnc}/forest`], ["graph", "图谱", `#/runs/${idEnc}/graph`], ["events", "事件", `#/runs/${idEnc}/events`], ["artifacts", "产物", `#/runs/${idEnc}/artifacts`]],
		mountTab: async (content) => {
			const fileList = h("div", { class: "artifact-tree" });
			const fileSearch = h("input", { type: "search", placeholder: "搜索文件名…", "aria-label": "搜索产物" });
			const preview = h("section", { class: "artifact-preview" }, emptyState("正在读取产物…"));
			const inspector = h("aside", { class: "artifact-inspector" });
			content.append(h("div", { class: "artifact-workspace" },
				h("aside", { class: "artifact-sidebar" }, h("div", { class: "artifact-panel-head" }, h("strong", {}, "运行产物")), h("div", { class: "artifact-search" }, fileSearch), fileList),
				preview, inspector));

			let artifacts = [];
			let selected = pathParts?.join("/") || "";
			let rawMode = false;
			let fileText = null;
			let binary = false;
			let byteLength = 0;
			let generation = 0;

			function renderList() {
				const query = fileSearch.value.trim().toLowerCase();
				const groups = new Map();
				for (const item of artifacts.filter((entry) => entry.path.toLowerCase().includes(query))) {
					const group = groupName(item.path);
					if (!groups.has(group)) groups.set(group, []);
					groups.get(group).push(item);
				}
				const entries = [...groups.entries()].sort(([a], [b]) => (ROOT_ORDER.indexOf(a) < 0 ? 99 : ROOT_ORDER.indexOf(a)) - (ROOT_ORDER.indexOf(b) < 0 ? 99 : ROOT_ORDER.indexOf(b)) || a.localeCompare(b));
				patch(fileList, entries.length ? entries.map(([group, items]) => h("div", { class: "artifact-group" },
					h("div", { class: "artifact-group-head" }, h("span", {}, "▰"), h("strong", {}, group), h("small", { class: "mono" }, String(items.length))),
					items.map((item) => h("a", { class: `artifact-file${item.path === selected ? " active" : ""}`, href: routePath(runID, item.path) }, h("span", { class: "artifact-icon" }, fileIcon(item.path)), h("span", { class: "artifact-file-name" }, item.path === "writeup.md" ? item.path : item.path.slice(group.length + 1)), h("span", { class: "muted mono" }, bytes(item.size))))
				)) : emptyState(query ? "没有匹配的文件" : "暂无产物"));
			}

			function renderInspector() {
				const item = artifacts.find((entry) => entry.path === selected);
				patch(inspector, item ?
					h("div", { class: "artifact-inspector-content" },
						h("div", { class: "artifact-panel-head" }, h("strong", {}, "文件详情")),
						h("div", { class: "artifact-inspector-title" }, h("span", { class: "artifact-icon" }, fileIcon(item.path)), h("strong", {}, item.path.split("/").pop())),
						h("dl", { class: "artifact-facts" },
						[["大小", bytes(item.size)], ["修改时间", formatDateTime(item.updatedAt)], ["所属目录", groupName(item.path)], ["文件类型", item.path.split(".").pop()?.toUpperCase() || "文件"], ["运行 ID", runID]].map(([label, value]) => h("div", {}, h("dt", {}, label), h("dd", {}, value)))),
						h("h4", {}, "来源信息"), h("a", { class: "artifact-related", href: `#/runs/${idEnc}/console` }, "↗ 查看所属运行"),
						h("h4", {}, "文件路径"), h("div", { class: "artifact-path-box mono" }, item.path),
						h("div", { class: "artifact-actions" }, h("a", { class: "btn primary", href: apiPath(runID, item.path), download: item.path.split("/").pop() }, "↓ 下载文件"), h("button", { class: "btn", type: "button", onclick: async () => { try { await navigator.clipboard.writeText(item.path); toast("文件路径已复制"); } catch { toast("复制失败", { error: true }); } } }, "复制路径")))
					: h("div", { class: "artifact-inspector-content" }, h("div", { class: "artifact-panel-head" }, h("strong", {}, "文件详情")), h("p", { class: "muted small" }, "选择文件查看详情。")));
			}

			function renderPreview() {
				if (!selected) { patch(preview, emptyState("选择文件以预览内容。")); return; }
				const item = artifacts.find((entry) => entry.path === selected);
				if (!item) { patch(preview, emptyState("未找到所选文件。")); return; }
				const filename = selected.split("/").pop();
				const markdown = selected.endsWith(".md");
				patch(preview, h("div", { class: "artifact-preview-head" },
					h("div", {}, h("div", { class: "artifact-crumb mono" }, groupName(selected), "  ›  ", filename), h("h2", {}, filename), h("p", { class: "muted small" }, `修改于 ${formatDateTime(item.updatedAt)} · ${bytes(item.size)}`)),
					markdown ? h("div", { class: "artifact-preview-toggle" }, h("button", { class: rawMode ? "" : "active", type: "button", onclick: () => { rawMode = false; renderPreview(); } }, "渲染预览"), h("button", { class: rawMode ? "active" : "", type: "button", onclick: () => { rawMode = true; renderPreview(); } }, "原始内容")) : null,
				),
				binary ? h("div", { class: "artifact-preview-body" }, emptyState("此文件无法在浏览器中预览", `${bytes(byteLength)} · 请下载后查看。`)) :
				fileText === null ? h("div", { class: "artifact-preview-body" }, emptyState("加载中…")) :
				h("div", { class: "artifact-preview-body" }, markdown && !rawMode ? h("div", { class: "markdown", html: renderMarkdown(fileText) }) : h("pre", { class: "viewer" }, fileText)));
			}

			async function loadSelected() {
				const current = ++generation;
				fileText = null; binary = false; byteLength = 0; rawMode = false;
				renderList(); renderPreview(); renderInspector();
				if (!selected || !artifacts.some((entry) => entry.path === selected)) return;
				try {
					const response = await raw(apiPath(runID, selected));
					const buffer = await response.arrayBuffer();
					if (current !== generation) return;
					byteLength = buffer.byteLength;
					binary = isBinary(buffer);
					if (!binary) fileText = new TextDecoder("utf-8").decode(buffer);
					renderPreview();
				} catch (error) { if (current === generation) patch(preview, h("div", { class: "problem" }, error.message)); }
			}

			fileSearch.addEventListener("input", renderList);
			try {
				const data = await api(`/api/runs/${idEnc}/artifacts`);
				artifacts = data.artifacts || [];
				if (!selected) selected = artifacts.find((item) => item.path === "writeup.md")?.path || artifacts[0]?.path || "";
				await loadSelected();
			} catch (error) {
				patch(fileList, error.status === 404 ? emptyState("此演示服务未提供产物接口。") : h("div", { class: "problem" }, error.message));
				patch(preview, emptyState(error.status === 404 ? "产物预览暂不可用" : "无法读取产物列表。", error.status === 404 ? "连接完整的 ze-agent 服务后，可在这里浏览 writeup、证据和生成文件。" : ""));
				renderInspector();
			}
			return null;
		},
	});
}
