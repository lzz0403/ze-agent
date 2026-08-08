/**
 * fmt.js — display formatting helpers.
 */

export function timeAgo(ts) {
	if (!ts) return "—";
	const delta = Date.now() - ts;
	if (delta < 0) return formatDateTime(ts);
	const sec = Math.floor(delta / 1000);
	if (sec < 5) return "刚刚";
	if (sec < 60) return `${sec} 秒前`;
	const min = Math.floor(sec / 60);
	if (min < 60) return `${min} 分钟前`;
	const hr = Math.floor(min / 60);
	if (hr < 24) return `${hr} 小时前`;
	const day = Math.floor(hr / 24);
	if (day < 30) return `${day} 天前`;
	return formatDateTime(ts);
}

export function formatDateTime(ts) {
	if (!ts) return "—";
	const d = new Date(ts);
	const pad = (n) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function formatClock(ts) {
	if (!ts) return "--:--:--";
	const d = new Date(ts);
	const pad = (n) => String(n).padStart(2, "0");
	return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function bytes(value) {
	if (value === undefined || value === null || Number.isNaN(value)) return "—";
	if (value < 1024) return `${value} B`;
	if (value < 1048576) return `${(value / 1024).toFixed(1)} KB`;
	return `${(value / 1048576).toFixed(1)} MB`;
}

export function duration(start, end = Date.now()) {
	if (!start) return "—";
	let sec = Math.max(0, Math.floor((end - start) / 1000));
	if (sec < 60) return `${sec}s`;
	const hr = Math.floor(sec / 3600);
	sec -= hr * 3600;
	const min = Math.floor(sec / 60);
	sec -= min * 60;
	if (hr > 0) return `${hr}h ${min}m`;
	return `${min}m ${sec}s`;
}

/** Compact elapsed time: `3s` / `2m 41s` / `1h 07m` (F12 run timing). */
export function fmtDuration(ms) {
	if (ms === undefined || ms === null || Number.isNaN(ms)) return "—";
	let sec = Math.max(0, Math.round(ms / 1000));
	if (sec < 60) return `${sec}s`;
	const hr = Math.floor(sec / 3600);
	sec -= hr * 3600;
	const min = Math.floor(sec / 60);
	sec -= min * 60;
	const pad = (n) => String(n).padStart(2, "0");
	if (hr > 0) return `${hr}h ${pad(min)}m`;
	return `${min}m ${pad(sec)}s`;
}

/** Shorten a run id for compact lists: run-20260803-105745-jvin → …105745-jvin */
export function shortRunID(runID) {
	const match = /^run-\d{8}-(\d{6}-.+)$/.exec(runID);
	return match ? match[1] : runID;
}
