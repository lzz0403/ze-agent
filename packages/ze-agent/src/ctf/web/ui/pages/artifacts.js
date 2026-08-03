/**
 * artifacts.js — run artifact browser: grouped file list (writeup pinned,
 * then exploit/mirror/source/local-lab), per-file viewer with markdown
 * rendering for .md, text preview for UTF-8 files, and honest binary
 * handling with a real download link.
 */

import { h, patch } from "../lib/dom.js";
import { api, raw } from "../lib/api.js";
import { bytes, timeAgo } from "../lib/fmt.js";
import { renderMarkdown } from "../lib/md.js";
import { emptyState, sectionTitle } from "../components/kit.js";
import { mountWorkspace } from "./workspace.js";

const ROOT_ORDER = ["writeup.md", "exploit", "mirror", "source", "local-lab"];

function groupArtifacts(artifacts) {
	const groups = new Map();
	for (const item of artifacts) {
		const root = item.path === "writeup.md" ? "writeup.md" : item.path.split("/")[0];
		if (!groups.has(root)) groups.set(root, []);
		groups.get(root).push(item);
	}
	return [...groups.entries()].sort(([a], [b]) => ROOT_ORDER.indexOf(a) - ROOT_ORDER.indexOf(b));
}

function fileIcon(path) {
	if (path.endsWith(".md")) return "◈";
	if (/\.(js|ts|py|sh|json|txt|html|css|c|cpp|go|rs)$/.test(path)) return "⟨⟩";
	if (/\.(png|jpg|jpeg|gif|webp|svg)$/.test(path)) return "▦";
	if (/\.(zip|tar|gz|7z)$/.test(path)) return "▣";
	return "▤";
}

function listView(runID, artifacts) {
	if (!artifacts.length) return emptyState("暂无可浏览产物。");
	return groupArtifacts(artifacts).map(([root, items]) =>
		h(
			"div",
			{ class: "artifact-group" },
			sectionTitle(root === "writeup.md" ? "writeup" : `${root}/`, h("span", { class: "muted small" }, `${items.length} 个文件`)),
			h(
				"div",
				{ class: "card artifact-list" },
				items.map((item) => {
					const apiPath = `/api/runs/${encodeURIComponent(runID)}/artifacts/${item.path.split("/").map(encodeURIComponent).join("/")}`;
					return h(
						"div",
						{ class: "artifact" },
						h("span", { class: "artifact-icon" }, fileIcon(item.path)),
						h("a", { class: "artifact-path mono", href: `#/runs/${encodeURIComponent(runID)}/artifacts/${item.path.split("/").map(encodeURIComponent).join("/")}` }, item.path),
						h("span", { class: "muted small" }, bytes(item.size)),
						h("span", { class: "muted small" }, timeAgo(item.updatedAt)),
						h("a", { class: "btn ghost small", href: apiPath, download: item.path.split("/").pop(), title: "下载" }, "↓"),
					);
				}),
			),
		),
	);
}

function looksBinary(buffer) {
	const view = new Uint8Array(buffer.slice(0, 4096));
	for (const byte of view) {
		if (byte === 0) return true;
	}
	return false;
}

async function viewerView(slot, runID, pathParts) {
	const path = pathParts.join("/");
	const apiPath = `/api/runs/${encodeURIComponent(runID)}/artifacts/${pathParts.map(encodeURIComponent).join("/")}`;
	const back = h("a", { class: "btn", href: `#/runs/${encodeURIComponent(runID)}/artifacts` }, "← 返回产物列表");
	const title = h("div", { class: "section-title" }, h("h3", { class: "mono" }, path), h("span", {},
		h("a", { class: "btn small", href: apiPath, download: pathParts[pathParts.length - 1] }, "下载"),
	));
	const body = h("div", { class: "viewer-slot" }, h("div", { class: "empty" }, "加载中…"));
	slot.append(h("div", { class: "artifact-viewer" }, h("div", { class: "actions" }, back), title, body));

	try {
		const response = await raw(apiPath);
		const buffer = await response.arrayBuffer();
		if (looksBinary(buffer)) {
			patch(
				body,
				h(
					"div",
					{ class: "empty" },
					h("div", { class: "empty-title" }, `二进制文件 · ${bytes(buffer.byteLength)}`),
					h("a", { class: "btn", href: apiPath, download: pathParts[pathParts.length - 1] }, "下载文件"),
				),
			);
			return;
		}
		const text = new TextDecoder("utf-8").decode(buffer);
		if (path.endsWith(".md")) {
			patch(body, h("div", { class: "card markdown", html: renderMarkdown(text) }));
		} else {
			patch(body, h("pre", { class: "viewer" }, text));
		}
	} catch (error) {
		patch(body, h("div", { class: "problems" }, h("div", { class: "problem" }, error.message)));
	}
}

export async function mount(el, params) {
	const { id: runID } = params;
	const pathParts = Array.isArray(params.path) ? params.path : null;
	const idEnc = encodeURIComponent(runID);
	return mountWorkspace(el, {
		runID,
		tab: "artifacts",
		tabs: [
			["console", "控制台", `#/runs/${idEnc}/console`],
			["forest", "森林", `#/runs/${idEnc}/forest`],
			["graph", "图谱", `#/runs/${idEnc}/graph`],
			["events", "事件", `#/runs/${idEnc}/events`],
			["artifacts", "产物", `#/runs/${idEnc}/artifacts`],
		],
		mountTab: async (content) => {
			if (pathParts) {
				await viewerView(content, runID, pathParts);
				return null;
			}
			const slot = h("div", {}, h("div", { class: "empty" }, "加载中…"));
			content.append(slot);
			try {
				const data = await api(`/api/runs/${idEnc}/artifacts`);
				patch(slot, listView(runID, data.artifacts || []));
			} catch (error) {
				patch(slot, h("div", { class: "problems" }, h("div", { class: "problem" }, error.message)));
			}
			return null;
		},
	});
}
