/**
 * md.js — a small, safe markdown renderer for run writeups and record text.
 * Everything is HTML-escaped first, then structure is rebuilt — no raw HTML
 * from source ever reaches the DOM. Links are limited to http(s).
 */

const esc = (s) =>
	s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

function inline(text) {
	let out = esc(text);
	out = out.replace(/`([^`]+)`/g, (_, code) => `<code>${code}</code>`);
	out = out.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
	out = out.replace(/(?<!\w)\*([^*\n]+)\*(?!\w)/g, "<em>$1</em>");
	out = out.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, label, url) => {
		const href = url.replace(/&quot;/g, "");
		return /^https?:\/\//i.test(href)
			? `<a href="${href}" target="_blank" rel="noopener noreferrer">${label}</a>`
			: label;
	});
	return out;
}

export function renderMarkdown(source, options = {}) {
	const lines = String(source ?? "").replace(/\r\n?/g, "\n").split("\n");
	const html = [];
	let i = 0;
	let list = null; // "ul" | "ol"
	let quote = null;

	const closeList = () => {
		if (list) {
			html.push(`</${list}>`);
			list = null;
		}
	};
	const closeQuote = () => {
		if (quote) {
			html.push("</blockquote>");
			quote = null;
		}
	};
	const closeAll = () => {
		closeList();
		closeQuote();
	};

	while (i < lines.length) {
		const line = lines[i];

		// fenced code block
		if (/^\s*```/.test(line)) {
			closeAll();
			const lang = (/^\s*```([^\s`]*)/.exec(line)?.[1] ?? "").trim();
			const buf = [];
			i++;
			while (i < lines.length && !/^\s*```/.test(lines[i])) buf.push(lines[i++]);
			i++; // closing fence
			const code = esc(buf.join("\n"));
			if (options.codeHeader) {
				// The chat page's dsh-style code card: sticky banner with the
				// language tag and a copy button (click is delegated in chat.js).
				html.push(
					`<div class="md-codeblock"><div class="md-codehead"><span class="md-codelang">${esc(lang) || "code"}</span>` +
						`<button type="button" class="md-copy">复制</button></div><pre class="md-code"><code>${code}</code></pre></div>`,
				);
			} else {
				html.push(`<pre class="md-code"><code>${code}</code></pre>`);
			}
			continue;
		}

		// table (header | --- | rows)
		if (/^\s*\|.*\|\s*$/.test(line) && i + 1 < lines.length && /^\s*\|[\s:|-]+\|\s*$/.test(lines[i + 1])) {
			closeAll();
			const splitRow = (row) => row.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim());
			const head = splitRow(line);
			const rows = [];
			i += 2;
			while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) rows.push(splitRow(lines[i++]));
			html.push(
				`<table class="md-table"><thead><tr>${head.map((c) => `<th>${inline(c)}</th>`).join("")}</tr></thead>` +
					`<tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${inline(c)}</td>`).join("")}</tr>`).join("")}</tbody></table>`,
			);
			continue;
		}

		const heading = /^(#{1,4})\s+(.*)$/.exec(line);
		if (heading) {
			closeAll();
			const level = heading[1].length;
			html.push(`<h${level} class="md-h">${inline(heading[2])}</h${level}>`);
			i++;
			continue;
		}

		if (/^\s*(---+|\*\*\*+)\s*$/.test(line)) {
			closeAll();
			html.push("<hr>");
			i++;
			continue;
		}

		const ul = /^\s*[-*+]\s+(.*)$/.exec(line);
		const ol = /^\s*\d+[.)]\s+(.*)$/.exec(line);
		if (ul || ol) {
			closeQuote();
			const kind = ul ? "ul" : "ol";
			if (list !== kind) {
				closeList();
				html.push(`<${kind}>`);
				list = kind;
			}
			html.push(`<li>${inline((ul || ol)[1])}</li>`);
			i++;
			continue;
		}
		closeList();

		if (/^\s*>\s?/.test(line)) {
			if (!quote) {
				html.push("<blockquote>");
				quote = true;
			}
			html.push(`<p>${inline(line.replace(/^\s*>\s?/, ""))}</p>`);
			i++;
			continue;
		}
		closeQuote();

		if (line.trim() === "") {
			i++;
			continue;
		}
		html.push(`<p>${inline(line)}</p>`);
		i++;
	}
	closeAll();
	return html.join("\n");
}
