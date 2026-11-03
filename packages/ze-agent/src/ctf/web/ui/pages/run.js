/**
 * run.js — the run workspace entry: resolves the tab and mounts the shared
 * workspace chrome with the matching tab renderer.
 */

import { getState } from "../lib/store.js";
import { mountWorkspace } from "./workspace.js";
import * as consoleTab from "./tabs/consoleTab.js";
import * as forestTab from "./tabs/forestTab.js?v=20261025-ui-fixes-3";
import * as graphTab from "./tabs/graphTab.js";
import * as eventsTab from "./tabs/eventsTab.js";
import * as liveTab from "./tabs/liveTab.js";

const TABS = { console: consoleTab, live: liveTab, forest: forestTab, graph: graphTab, events: eventsTab };

export async function mount(el, params) {
	const { id, tab } = params;
	let active = tab;
	if (active === "auto") {
		const run = getState().runs.find((entry) => entry.id === id);
		active = run && !run.active ? "forest" : "console";
	}
	const idEnc = encodeURIComponent(id);
	return mountWorkspace(el, {
		runID: id,
		tab: active,
		tabs: [
			["console", "控制台", `#/runs/${idEnc}/console`],
			["live", "实况", `#/runs/${idEnc}/live`],
			["forest", "森林", `#/runs/${idEnc}/forest`],
			["graph", "图谱", `#/runs/${idEnc}/graph`],
			["events", "事件", `#/runs/${idEnc}/events`],
			["artifacts", "产物", `#/runs/${idEnc}/artifacts`],
		],
		mountTab: (content, ctx) => TABS[active].mount(content, ctx),
	});
}
