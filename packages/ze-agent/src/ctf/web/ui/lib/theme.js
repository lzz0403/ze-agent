/**
 * theme.js — the dark operator theme is the default; light is a toggle. Persisted in
 * localStorage; index.html applies the stored theme before first paint.
 */

const KEY = "ze-agent-theme";
const listeners = new Set();

export function currentTheme() {
	return document.documentElement.dataset.theme === "dark" ? "dark" : "light";
}

export function applyTheme(theme) {
	document.documentElement.dataset.theme = theme;
	localStorage.setItem(KEY, theme);
	for (const fn of listeners) fn(theme);
}

export function toggleTheme() {
	applyTheme(currentTheme() === "dark" ? "light" : "dark");
}

export function onThemeChange(fn) {
	listeners.add(fn);
	return () => listeners.delete(fn);
}
