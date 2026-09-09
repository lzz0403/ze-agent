/**
 * operator-requests.ts — the per-run operator request channel (F29).
 *
 * Two producers share one registry:
 *
 * 1. The dangerous-command gate (auth): the tool_call policy hook matches a
 *    bash command against AUTH_REQUIRED_PATTERNS (online password brute-force,
 *    content fuzzing with a wordlist, sqlmap, flooding, masscan) and, instead
 *    of blocking outright, asks the operator. The bash call hangs until the
 *    answer arrives; a timeout defaults to DENY (safe-first). Decisions are
 *    remembered per (agentID, classId, target): a "target" grant pre-answers
 *    later same-class commands, a denial auto-blocks them — a denied lane is
 *    passed over, never re-asked.
 *
 * 2. The request_operator tool (question): a tree agent that is missing
 *    non-secret input only a human can provide (a wordlist path, a tool, a
 *    judgement call) asks; the answer text returns as the tool result.
 *    Credentials are deliberately excluded and travel through the encrypted
 *    access-runtime secretHandle flow instead of durable model chat.
 *
 * Both surfaces render the pending queue: the web console via
 * consoleView/operatorAnswer, the CLI via `answer <id> …` in the interactive
 * console. Everything is in-memory per run — a restarted run asks again.
 */

import { Type } from "./pi.ts";

export interface OperatorRequest {
	readonly id: string;
	readonly agentID: string;
	readonly kind: "auth" | "question";
	/** One-line human summary (auth: class label + target; question: the ask). */
	readonly summary: string;
	/** auth only: the held bash command. */
	readonly command?: string;
	/** auth only: the danger class id (cred-bruteforce / content-bruteforce / …). */
	readonly classId?: string;
	/** auth only: the host extracted from the command (best effort). */
	readonly target?: string;
	readonly createdAt: number;
}

export interface AuthAnswer {
	readonly approved: boolean;
	readonly scope: "once" | "target";
	readonly note?: string;
}

interface PendingEntry {
	readonly request: OperatorRequest;
	readonly resolve: (answer: AuthAnswer | string) => void;
	timer?: ReturnType<typeof setTimeout>;
	abortSignal?: AbortSignal;
	abortHandler?: () => void;
}

export interface OperatorRequestServiceOptions {
	/** Side-effecting surface for a new request (console print + web publish). */
	readonly notify?: (request: OperatorRequest) => void;
	/** Auth questions auto-deny after this (default 10 min); 0 waits forever. */
	readonly authTimeoutMs?: number;
	/** Operator questions auto-answer "unanswered" after this (default 30 min). */
	readonly questionTimeoutMs?: number;
	readonly now?: () => number;
}

export const DEFAULT_AUTH_TIMEOUT_MS = 10 * 60 * 1000;
export const DEFAULT_QUESTION_TIMEOUT_MS = 30 * 60 * 1000;

/** Danger classes that require operator authorization before execution. Tool
 * names are matched as command tokens (preceded by start/whitespace/pipe) so a
 * word inside a URL path never trips the gate. */
export const AUTH_REQUIRED_PATTERNS: readonly {
	readonly classId: string;
	readonly label: string;
	readonly executables: readonly string[];
	readonly pattern: RegExp;
}[] = [
	{
		classId: "cred-bruteforce",
		label: "在线口令爆破",
		executables: ["hydra", "medusa", "ncrack", "patator", "crowbar", "bruter"],
		pattern: /(?:^|[\s|;&(])(?:sudo\s+)?(?:hydra|medusa|ncrack|patator|crowbar|bruter)(?:\s|$)/i,
	},
	{
		classId: "content-bruteforce",
		label: "目录/内容爆破",
		executables: ["ffuf", "wfuzz", "gobuster", "feroxbuster", "dirb", "dirsearch", "dirbuster"],
		pattern: /(?:^|[\s|;&(])(?:sudo\s+)?(?:ffuf|wfuzz|gobuster|feroxbuster|dirb|dirsearch|dirbuster)(?:\s|$)/i,
	},
	{
		classId: "sqli-auto",
		label: "自动化注入测试",
		executables: ["sqlmap"],
		pattern: /(?:^|[\s|;&(])(?:sudo\s+)?sqlmap(?:\s|$)/i,
	},
	{
		classId: "flooding",
		label: "泛洪/DoS",
		executables: ["hping3", "slowloris", "slowhttptest", "t50", "hulk"],
		pattern: /(?:^|[\s|;&(])(?:sudo\s+)?(?:hping3|slowloris|slowhttptest|t50|hulk)(?:\s|$)|--flood\b/i,
	},
	{
		classId: "fast-scan",
		label: "高速扫描",
		executables: ["masscan"],
		pattern: /(?:^|[\s|;&(])(?:sudo\s+)?masscan(?:\s|$)/i,
	},
];

const PYTHON_LAUNCHER = /^(?:python(?:[23](?:\.\d+)?)?|pypy[23]?)$/i;
const SIMPLE_COMMAND_WRAPPERS = new Set(["command", "exec", "nohup"]);
const SUDO_OPTIONS_WITH_VALUE = new Set(["-C", "-D", "-g", "-h", "-p", "-R", "-T", "-u"]);

function shellWords(segment: string): string[] {
	return segment.match(/"(?:\\.|[^"])*"|'[^']*'|[^\s]+/g) ?? [];
}

function cleanShellWord(word: string): string {
	return word.replace(/^[('"`]+|[)'"`]+$/g, "");
}

function executableBasename(word: string): string {
	const normalized = cleanShellWord(word).replaceAll("\\", "/");
	const basename = normalized.slice(normalized.lastIndexOf("/") + 1).toLowerCase();
	return basename.replace(/\.(?:exe|py)$/i, "");
}

/**
 * Extract command-position executable names, including absolute/relative
 * paths and Python-launched scripts. This is intentionally not a full shell
 * parser, but it avoids treating an argument such as a URL path as an
 * executable while closing the common `/usr/bin/tool`, `./tool`, and
 * `python ./tool.py` authorization bypasses.
 */
function commandExecutables(command: string): string[] {
	const result: string[] = [];
	for (const segment of command.split(/&&|\|\||[;|\n]/)) {
		const words = shellWords(segment);
		let index = 0;
		while (index < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(cleanShellWord(words[index]!))) index++;

		for (;;) {
			const executable = words[index] === undefined ? "" : executableBasename(words[index]!);
			if (executable === "sudo") {
				index++;
				while (index < words.length && cleanShellWord(words[index]!).startsWith("-")) {
					const option = cleanShellWord(words[index++]!);
					if (SUDO_OPTIONS_WITH_VALUE.has(option) && !option.includes("=")) index++;
				}
				continue;
			}
			if (executable === "env") {
				index++;
				while (
					index < words.length &&
					(cleanShellWord(words[index]!).startsWith("-") ||
						/^[A-Za-z_][A-Za-z0-9_]*=/.test(cleanShellWord(words[index]!)))
				) {
					index++;
				}
				continue;
			}
			if (SIMPLE_COMMAND_WRAPPERS.has(executable)) {
				index++;
				while (index < words.length && cleanShellWord(words[index]!).startsWith("-")) index++;
				continue;
			}
			break;
		}

		if (words[index] === undefined) continue;
		const executable = executableBasename(words[index]!);
		if (!PYTHON_LAUNCHER.test(executable)) {
			result.push(executable);
			continue;
		}

		index++;
		while (index < words.length) {
			const word = cleanShellWord(words[index]!);
			if (word === "-m") {
				if (words[index + 1] !== undefined) result.push(executableBasename(words[index + 1]!));
				break;
			}
			if (!word.startsWith("-")) {
				result.push(executableBasename(word));
				break;
			}
			if (word === "-c") break;
			index++;
		}
	}
	return result;
}

/** Match a bash command against the auth-required danger classes. */
export function classifyDangerous(command: string): { classId: string; label: string } | undefined {
	const executables = commandExecutables(command);
	for (const entry of AUTH_REQUIRED_PATTERNS) {
		if (executables.some((executable) => entry.executables.includes(executable)) || entry.pattern.test(command)) {
			return { classId: entry.classId, label: entry.label };
		}
	}
	return undefined;
}

/** Best-effort host extraction for the approval memory key. */
export function extractCommandTarget(command: string): string {
	const ip = /\b(\d{1,3}(?:\.\d{1,3}){3})\b/.exec(command);
	if (ip !== null) return ip[1]!;
	const host = /(?:https?:\/\/|\s)([a-z0-9][a-z0-9.-]+\.[a-z]{2,})(?::\d+)?(?:[\s/]|$)/i.exec(command);
	if (host !== null) return host[1]!.toLowerCase();
	return "unknown";
}

export class OperatorRequestService {
	private seq = 0;
	private readonly pending = new Map<string, PendingEntry>();
	/** (agentID|classId|known target) → approved; denials are remembered too. */
	private readonly authMemory = new Map<string, boolean>();
	private readonly opts: OperatorRequestServiceOptions;

	constructor(opts: OperatorRequestServiceOptions = {}) {
		this.opts = opts;
	}

	private now(): number {
		return this.opts.now?.() ?? Date.now();
	}

	/** The pending queue, oldest first (web consoleView). */
	list(): OperatorRequest[] {
		return [...this.pending.values()].map((entry) => entry.request);
	}

	private enqueue(
		kind: OperatorRequest["kind"],
		agentID: string,
		summary: string,
		extra: Partial<OperatorRequest>,
		timeoutMs: number,
		timeoutAnswer: AuthAnswer | string,
		signal?: AbortSignal,
	): Promise<AuthAnswer | string> {
		const id = `q${++this.seq}`;
		const request: OperatorRequest = { id, agentID, kind, summary, createdAt: this.now(), ...extra };
		const abortedAnswer: AuthAnswer | string =
			kind === "auth"
				? { approved: false, scope: "once", note: "the operator request was aborted" }
				: "(the operator request was aborted — proceed without it or file exhaustion)";
		return new Promise((resolve) => {
			const entry: PendingEntry = { request, resolve };
			this.pending.set(id, entry);
			if (timeoutMs > 0) {
				entry.timer = setTimeout(() => {
					this.settle(id, entry, timeoutAnswer);
				}, timeoutMs);
				if (typeof entry.timer.unref === "function") entry.timer.unref();
			}
			if (signal !== undefined) {
				entry.abortSignal = signal;
				entry.abortHandler = () => this.settle(id, entry, abortedAnswer);
				if (signal.aborted) {
					this.settle(id, entry, abortedAnswer);
					return;
				}
				signal.addEventListener("abort", entry.abortHandler, { once: true });
			}
			this.opts.notify?.(request);
		});
	}

	private settle(id: string, entry: PendingEntry, answer: AuthAnswer | string): boolean {
		if (this.pending.get(id) !== entry) return false;
		this.pending.delete(id);
		if (entry.timer !== undefined) clearTimeout(entry.timer);
		if (entry.abortSignal !== undefined && entry.abortHandler !== undefined) {
			entry.abortSignal.removeEventListener("abort", entry.abortHandler);
		}
		entry.resolve(answer);
		return true;
	}

	/**
	 * The dangerous-command gate. Memory answers first (a target-scope grant or
	 * a prior denial); a fresh request hangs until the operator answers or the
	 * timeout default-denies.
	 */
	async requestAuth(agentID: string, command: string, signal?: AbortSignal): Promise<AuthAnswer> {
		const classified = classifyDangerous(command);
		if (classified === undefined) return { approved: true, scope: "once" };
		const target = extractCommandTarget(command);
		const key = `${agentID}|${classified.classId}|${target}`;
		const remembered = this.authMemory.get(key);
		if (remembered !== undefined) {
			return remembered
				? { approved: true, scope: "target" }
				: {
						approved: false,
						scope: "once",
						note: `the operator already denied ${classified.label} against ${target} for you — pick another lane or file exhaustion`,
					};
		}
		const answer = (await this.enqueue(
			"auth",
			agentID,
			`${classified.label} → ${target}`,
			{ command, classId: classified.classId, target },
			this.opts.authTimeoutMs ?? DEFAULT_AUTH_TIMEOUT_MS,
			{
				approved: false,
				scope: "once",
				note: `no operator answer within the timeout — ${classified.label} denied by default`,
			},
			signal,
		)) as AuthAnswer;
		// An unknown target cannot safely identify a reusable authorization lane:
		// two unrelated commands would otherwise share the same `unknown` key.
		if (target === "unknown") {
			return answer.scope === "target" ? { ...answer, scope: "once" } : answer;
		}
		if (answer.scope === "target") this.authMemory.set(key, answer.approved);
		else if (!answer.approved) this.authMemory.set(key, false);
		return answer;
	}

	/** The request_operator tool's channel: free-text question, text answer. */
	async askQuestion(agentID: string, question: string, signal?: AbortSignal): Promise<string> {
		return (await this.enqueue(
			"question",
			agentID,
			question,
			{},
			this.opts.questionTimeoutMs ?? DEFAULT_QUESTION_TIMEOUT_MS,
			"(the operator did not answer in time — proceed without it or file exhaustion)",
			signal,
		)) as string;
	}

	/** Operator answer entry point (web route + CLI command). */
	answer(id: string, raw: { approved?: boolean; scope?: "once" | "target"; note?: string; text?: string }) {
		const entry = this.pending.get(id);
		if (entry === undefined) return { ok: false as const, error: `no pending request ${id}` };
		if (entry.request.kind === "auth") {
			this.settle(id, entry, {
				approved: raw.approved === true,
				scope: raw.scope === "target" ? "target" : "once",
				...(raw.note !== undefined && raw.note !== "" ? { note: raw.note } : {}),
			});
		} else {
			this.settle(id, entry, raw.text ?? "");
		}
		return { ok: true as const };
	}

	/** Cancel only one agent's pending hooks/tools so a turn deadline cannot wait for the operator timeout. */
	abortAgent(agentID: string, reason = "the agent turn ended"): void {
		for (const [id, entry] of this.pending) {
			if (entry.request.agentID !== agentID) continue;
			this.settle(
				id,
				entry,
				entry.request.kind === "auth"
					? { approved: false, scope: "once", note: reason }
					: `(${reason} — proceed without the operator answer)`,
			);
		}
	}

	/** Run abort: every pending request resolves denied/unanswered. */
	abortAll(): void {
		for (const [id, entry] of this.pending) {
			this.settle(
				id,
				entry,
				entry.request.kind === "auth"
					? { approved: false, scope: "once", note: "the run was aborted" }
					: "(the run was aborted)",
			);
		}
	}
}

export const RequestOperatorSchema = Type.Object({
	question: Type.String({ description: "What you need from the operator, concretely" }),
	context: Type.Optional(Type.String({ description: "Why it is needed / what you tried" })),
});
