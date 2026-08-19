/**
 * chips.js — dsh 风格的 composer chip 与向上弹层。
 *
 * chip 是 28px 高的胶囊按钮（图标 + 文字 + chevron，弹层打开时 chevron
 * 旋转 180°）；弹层统一皮肤：圆角 12px、1px 边、菜单底色、阴影、pad 4px，
 * 选项行 min-height 40px、选中项右侧 ✓。弹层锚定在 chip 父级
 * （.chip-anchor，position:relative），向上展开（bottom: calc(100% + 8px)）。
 * 同一时刻只允许一个弹层打开；点外部或 Esc 关闭。
 */

import { h } from "./dom.js";

const CHEVRON =
	'<svg viewBox="0 0 16 16" width="12" height="12"><path d="M3.5 6l4.5 4.5L12.5 6" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const CHECK =
	'<svg viewBox="0 0 16 16" width="13" height="13"><path d="M3.5 8.5l3 3 6-7" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>';

/** 当前打开的弹层（同时只有一个）：{ owner, close }。 */
let current = null;

/**
 * 构造 chip 按钮。返回 { el, set }：
 * set({ icon, label }) 更新显示；icon 传 "" 隐藏图标位。
 */
export function chip({ icon = "", label = "", title = "" } = {}) {
	const iconEl = h("span", { class: "chipbtn-icon", ...(icon ? { html: icon } : { hidden: true }) });
	const labelEl = h("span", { class: "chipbtn-label" }, label);
	const el = h(
		"button",
		{ class: "chipbtn", type: "button", ...(title ? { title } : {}) },
		iconEl,
		labelEl,
		h("span", { class: "chipbtn-chevron", html: CHEVRON }),
	);
	return {
		el,
		set({ icon: nextIcon, label: nextLabel } = {}) {
			if (nextIcon !== undefined) {
				iconEl.innerHTML = nextIcon;
				iconEl.hidden = nextIcon === "";
			}
			if (nextLabel !== undefined) labelEl.textContent = nextLabel;
		},
	};
}

/** 弹层选项行：min-h 40px，checked 时右侧显示 ✓。 */
export function popupItem({ icon = "", label, hint = "", checked = false, onSelect }) {
	const item = h(
		"button",
		{ class: `chip-item${checked ? " checked" : ""}`, type: "button" },
		icon ? h("span", { class: "chip-item-icon", html: icon }) : null,
		h(
			"span",
			{ class: "chip-item-text" },
			h("span", { class: "chip-item-label" }, label),
			hint ? h("span", { class: "chip-item-hint" }, hint) : null,
		),
		h("span", { class: "chip-item-check", html: CHECK }),
	);
	item.addEventListener("click", (event) => {
		event.stopPropagation();
		onSelect?.();
	});
	return item;
}

/**
 * 把 chip 接到一个向上弹层：build(close) 返回弹层内容节点。
 * 返回包好的 .chip-anchor（直接挂到 DOM，弹层定位依赖它）。
 */
export function attachPopup(chipRef, build) {
	const anchor = h("span", { class: "chip-anchor" }, chipRef.el);
	chipRef.el.addEventListener("click", (event) => {
		event.stopPropagation();
		if (current?.owner === chipRef.el) {
			current.close();
			return;
		}
		current?.close();
		const popup = h("div", { class: "chip-popup" });
		const onDoc = (e) => {
			if (!popup.contains(e.target) && !chipRef.el.contains(e.target)) close();
		};
		const onKey = (e) => {
			if (e.key === "Escape") close();
		};
		function close() {
			popup.remove();
			chipRef.el.classList.remove("open");
			document.removeEventListener("click", onDoc, true);
			document.removeEventListener("keydown", onKey, true);
			if (current?.owner === chipRef.el) current = null;
		}
		popup.append(build(close));
		anchor.append(popup);
		chipRef.el.classList.add("open");
		document.addEventListener("click", onDoc, true);
		document.addEventListener("keydown", onKey, true);
		current = { owner: chipRef.el, close };
	});
	return anchor;
}

/** 关闭当前打开的 chip 弹层（切模式 / 离开页面时调用）。 */
export function closeChipPopup() {
	current?.close();
}
