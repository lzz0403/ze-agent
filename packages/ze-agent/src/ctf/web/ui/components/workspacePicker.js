/**
 * workspacePicker.js — dsh 风格的目录选择弹窗（仿 ui-directory-picker-browse）：
 * 顶部路径输入（回车跳转）+ 上级按钮 + 子目录列表 + 最近使用，
 * 底部「选择此目录」确认。数据源是 POST /api/chat/browse（服务端列目录）。
 */

import { h, patch } from "../lib/dom.js";
import { post } from "../lib/api.js";

const FOLDER =
	'<svg viewBox="0 0 16 16" width="14" height="14"><path d="M2 4.2A1.2 1.2 0 013.2 3h2.9l1.4 1.7h5.3A1.2 1.2 0 0114 5.9v5.9a1.2 1.2 0 01-1.2 1.2H3.2A1.2 1.2 0 012 11.8z" fill="none" stroke="currentColor" stroke-width="1.25" stroke-linejoin="round"/></svg>';
const UP =
	'<svg viewBox="0 0 16 16" width="14" height="14"><path d="M8 12.5v-9M4.2 7.3L8 3.5l3.8 3.8" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>';

const RECENT_KEY = "ze-chat-recent-workdirs";

function readRecent() {
	try {
		const list = JSON.parse(localStorage.getItem(RECENT_KEY) || "[]");
		return Array.isArray(list) ? list.filter((item) => typeof item === "string") : [];
	} catch {
		return [];
	}
}

function pushRecent(path) {
	const list = readRecent().filter((item) => item !== path);
	list.unshift(path);
	localStorage.setItem(RECENT_KEY, JSON.stringify(list.slice(0, 8)));
}

/**
 * 打开目录选择弹窗。startPath 为空时从服务端默认工作区（supervisor 启动目录）
 * 开始浏览。resolve 选中的绝对路径；取消 resolve undefined。
 */
export function pickWorkspace(startPath = "") {
	return new Promise((resolve) => {
		let current = "";
		const pathInput = h("input", { class: "ws-path", type: "text", placeholder: "输入目录路径，回车跳转", autocomplete: "off" });
		const listEl = h("div", { class: "ws-dirs" });
		const errEl = h("div", { class: "ws-err", hidden: true });
		const recentEl = h("div", { class: "ws-recent" });
		const confirmBtn = h("button", { class: "btn primary", type: "button" }, "选择此目录");

		const close = (value) => {
			overlay.remove();
			document.removeEventListener("keydown", onKey);
			resolve(value);
		};
		const onKey = (event) => {
			if (event.key === "Escape") close(undefined);
		};

		const load = async (path) => {
			errEl.hidden = true;
			patch(listEl, h("div", { class: "ws-loading muted small" }, "加载中…"));
			try {
				const result = await post("/api/chat/browse", path ? { path } : {});
				current = result.path;
				pathInput.value = result.path;
				patch(
					listEl,
					result.parent !== result.path
						? h(
								"button",
								{ class: "ws-dir up", type: "button", onclick: () => void load(result.parent) },
								h("span", { class: "ws-dir-icon", html: UP }),
								h("span", {}, "..（上级目录）"),
							)
						: null,
					result.dirs.length
						? result.dirs.map((dir) =>
								h(
									"button",
									{ class: "ws-dir", type: "button", title: dir.path, onclick: () => void load(dir.path) },
									h("span", { class: "ws-dir-icon", html: FOLDER }),
									h("span", { class: "ws-dir-name" }, dir.name),
								),
							)
						: h("div", { class: "ws-loading muted small" }, "（没有子目录）"),
				);
			} catch (error) {
				patch(listEl);
				errEl.textContent = error.message;
				errEl.hidden = false;
			}
		};

		pathInput.addEventListener("keydown", (event) => {
			if (event.key === "Enter" && pathInput.value.trim()) void load(pathInput.value.trim());
		});

		const renderRecent = () => {
			const recent = readRecent();
			patch(
				recentEl,
				recent.length
					? [
							h("span", { class: "ws-recent-label muted small" }, "最近："),
							...recent.map((path) =>
								h("button", { class: "ws-recent-chip", type: "button", title: path, onclick: () => void load(path) }, path.replace(/[/\\]+$/, "").split(/[/\\]/).pop() || path),
							),
						]
					: [],
			);
		};

		confirmBtn.addEventListener("click", () => {
			if (!current) return;
			pushRecent(current);
			close(current);
		});

		const overlay = h(
			"div",
			{ class: "modal-overlay", onclick: (event) => event.target === overlay && close(undefined) },
			h(
				"div",
				{ class: "modal ws-modal", role: "dialog", "aria-modal": "true" },
				h("h3", {}, "选择工作区"),
				h("div", { class: "ws-bar" }, pathInput),
				recentEl,
				listEl,
				errEl,
				h(
					"div",
					{ class: "modal-actions" },
					h("button", { class: "btn", type: "button", onclick: () => close(undefined) }, "取消"),
					confirmBtn,
				),
			),
		);
		document.addEventListener("keydown", onKey);
		document.body.append(overlay);
		renderRecent();
		void load(startPath || undefined);
		pathInput.focus();
	});
}
