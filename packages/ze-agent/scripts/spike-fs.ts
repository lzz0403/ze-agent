/**
 * spike-fs.ts — P0.2 workspace FS spike (architecture doc §19.3, §14.2).
 *
 * Question: which save strategy should `blackboard.ts` use for
 * `.ctf/<runID>/trees/<root>/blackboard.json` on this machine (Windows +
 * whatever mount the workspace lives on), under concurrent readers?
 *
 * Every payload carries its own sha256, so a torn read is always detectable.
 * Concurrent readers continuously read + JSON.parse + checksum-verify the
 * target while a writer saves 1000 generations of a ~1 MB JSON document.
 *
 * Phases:
 *   A. write-temp → flush → rename-over-target (the doc's primary strategy)
 *   B. same as A, but rename retries with backoff on EPERM/EACCES/EBUSY
 *      (Windows AV/indexer/open-reader collisions are often transient)
 *   C. direct-write-with-flush to the target (the doc's fallback §14.2)
 *
 * Pass criterion per the doc: any corruption or rename error in the primary
 * strategy → adopt the fallback. Phases B/C measure whether a retrying
 * rename rescues atomicity and what the fallback actually risks.
 *
 * Run: npx tsx packages/ze-agent/scripts/spike-fs.ts   (from the repo root)
 *
 * ---------------------------------------------------------------------------
 * OUTCOME (2026-08-02, Windows 11 22631, NTFS, Node v24.14.1):
 *   A  rename, 4 readers:        993/1000 EPERM rename errors, 0 corruptions
 *   A0 rename, no readers:       0/1000 errors — clean; proves the EPERM is
 *      caused by open reader handles on the target, not by AV or the tmp file
 *   B  rename + 3 retries:       1000/1000 EPERM — retries do NOT rescue
 *   C  direct-write-with-flush:  1000/1000 writes ok, but 2875 torn reads
 *      (readers caught half-written 1 MB documents)
 * DECISION (per the spike rule: any rename error → fallback): blackboard.ts
 * adopts DIRECT-WRITE-WITH-FLUSH (§14.2 fallback) on Windows. Torn reads are
 * a non-issue for the engine's real access pattern: the orchestrator is the
 * sole reader/writer of blackboard.json and all mutations are serialized
 * through the in-process merge queue (§14.13), so no read ever races a write.
 * Rename-based atomicity remains unsafe here because ANY out-of-process
 * handle (AV, indexer) can block it — retry does not help.
 * ---------------------------------------------------------------------------
 */

import { createHash } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

const ITERATIONS = 1000;
const READERS = 4;
const TARGET_SIZE = 1_000_000;
const RENAME_RETRIES = 3;
const RENAME_BACKOFF_MS = 5;

const spikeDir = join(process.cwd(), ".ctf", "p0-fs-spike");

function sha256(text: string): string {
	return createHash("sha256").update(text).digest("hex");
}

function makeDocument(generation: number): string {
	const fillerLength = TARGET_SIZE - 512;
	const doc = {
		runID: "p0-fs-spike",
		generation,
		records: Array.from({ length: 32 }, (_, i) => ({
			id: `t1/r${i}`,
			kind: "observation",
			lineage: ["t1/a0"],
			ts: generation,
		})),
		filler: "x".repeat(Math.max(0, fillerLength)),
		sha256: "",
	};
	doc.sha256 = sha256(JSON.stringify({ ...doc, sha256: "" }));
	return JSON.stringify(doc);
}

function verify(text: string): { ok: boolean; generation?: number; error?: string } {
	let doc: { generation?: number; sha256?: string };
	try {
		doc = JSON.parse(text);
	} catch (error) {
		return { ok: false, error: `JSON.parse failed: ${(error as Error).message}` };
	}
	if (typeof doc.generation !== "number" || typeof doc.sha256 !== "string") {
		return { ok: false, error: "missing generation/sha256 fields" };
	}
	if (sha256(JSON.stringify({ ...doc, sha256: "" })) !== doc.sha256) {
		return { ok: false, error: `checksum mismatch at generation ${doc.generation}` };
	}
	return { ok: true, generation: doc.generation };
}

type Stats = {
	writesOk: number;
	writeErrors: string[];
	renameErrors: string[];
	renameRetries: number;
	writerVerifyErrors: string[];
	readsOk: number;
	readCorruptions: string[];
	readErrors: Map<string, number>;
};

function freshStats(): Stats {
	return {
		writesOk: 0,
		writeErrors: [],
		renameErrors: [],
		renameRetries: 0,
		writerVerifyErrors: [],
		readsOk: 0,
		readCorruptions: [],
		readErrors: new Map(),
	};
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function runPhase(name: string, mode: "rename" | "rename-retry" | "direct", withReaders: boolean): Promise<Stats> {
	const stats = freshStats();
	const target = join(spikeDir, `blackboard-${name}.json`);
	let writerDone = false;

	const writer = (async () => {
		for (let generation = 1; generation <= ITERATIONS; generation++) {
			const content = makeDocument(generation);
			if (mode === "direct") {
				try {
					await writeFile(target, content, { flush: true });
				} catch (error) {
					stats.writeErrors.push(`gen ${generation}: ${(error as Error).message}`);
					continue;
				}
			} else {
				const tmp = join(spikeDir, `blackboard-${name}.json.tmp-${process.pid}-${generation}`);
				try {
					await writeFile(tmp, content, { flush: true });
				} catch (error) {
					stats.writeErrors.push(`gen ${generation}: ${(error as Error).message}`);
					continue;
				}
				let renamed = false;
				for (let attempt = 0; attempt <= (mode === "rename-retry" ? RENAME_RETRIES : 0); attempt++) {
					try {
						await rename(tmp, target);
						renamed = true;
						if (attempt > 0) stats.renameRetries += attempt;
						break;
					} catch (error) {
						const code = (error as NodeJS.ErrnoException).code ?? "";
						const transient = code === "EPERM" || code === "EACCES" || code === "EBUSY";
						if (!transient || mode === "rename" || attempt === RENAME_RETRIES) {
							stats.renameErrors.push(`gen ${generation}: ${code} ${(error as Error).message}`);
							break;
						}
						await sleep(RENAME_BACKOFF_MS * (attempt + 1));
					}
				}
				if (!renamed) {
					await rm(tmp, { force: true });
					continue;
				}
			}
			stats.writesOk++;
			const readBack = verify(await readFile(target, "utf8"));
			if (!readBack.ok) stats.writerVerifyErrors.push(`gen ${generation}: ${readBack.error}`);
		}
		writerDone = true;
	})();

	const readers = Array.from({ length: withReaders ? READERS : 0 }, (_, i) => i).map(async (id) => {
		while (!writerDone) {
			let text: string;
			try {
				text = await readFile(target, "utf8");
			} catch (error) {
				const code = (error as NodeJS.ErrnoException).code ?? "UNKNOWN";
				if (code === "ENOENT" && stats.writesOk === 0) continue; // target not created yet
				stats.readErrors.set(code, (stats.readErrors.get(code) ?? 0) + 1);
				continue;
			}
			const result = verify(text);
			if (result.ok) stats.readsOk++;
			else stats.readCorruptions.push(`reader ${id}: ${result.error}`);
		}
	});

	const started = Date.now();
	await Promise.all([writer, ...readers]);
	const elapsedMs = Date.now() - started;

	const pass =
		stats.writesOk === ITERATIONS &&
		stats.writeErrors.length === 0 &&
		stats.renameErrors.length === 0 &&
		stats.writerVerifyErrors.length === 0 &&
		stats.readCorruptions.length === 0 &&
		stats.readErrors.size === 0;

	console.log(`\n--- phase ${name} (${mode}${withReaders ? "" : ", no readers"}) — ${elapsedMs} ms ---`);
	console.log(`writes ok:            ${stats.writesOk}/${ITERATIONS}`);
	console.log(`write errors:         ${stats.writeErrors.length}`, stats.writeErrors.slice(0, 3));
	console.log(
		`rename errors:        ${stats.renameErrors.length}`,
		stats.renameRetries > 0 ? `(rescued by retry: ${stats.renameRetries})` : "",
		stats.renameErrors.slice(0, 3),
	);
	console.log(`writer verify errors: ${stats.writerVerifyErrors.length}`, stats.writerVerifyErrors.slice(0, 3));
	console.log(`reads ok:             ${stats.readsOk}`);
	console.log(`read corruptions:     ${stats.readCorruptions.length}`, stats.readCorruptions.slice(0, 3));
	console.log(`read errors by code:  ${JSON.stringify(Object.fromEntries(stats.readErrors))}`);
	console.log(`phase verdict:        ${pass ? "PASS" : "FAIL"}`);
	return stats;
}

async function main(): Promise<void> {
	console.log(`P0.2 FS spike: ${ITERATIONS} saves of ~1 MB JSON per phase, ${READERS} concurrent readers`);
	console.log(`spike dir: ${spikeDir}`);
	await rm(spikeDir, { recursive: true, force: true });
	await mkdir(spikeDir, { recursive: true });

	const a = await runPhase("A", "rename", true);
	const aSolo = await runPhase("A0", "rename", false); // control: is EPERM caused by concurrent readers?
	const b = await runPhase("B", "rename-retry", true);
	const c = await runPhase("C", "direct", true);

	await rm(spikeDir, { recursive: true, force: true });

	const atomicViable = b.renameErrors.length === 0 && b.readCorruptions.length === 0;
	console.log("\n=== summary ===");
	console.log(`A rename, readers:        ${a.renameErrors.length} rename errors, ${a.readCorruptions.length} corruptions`);
	console.log(
		`A0 rename, no readers:    ${aSolo.renameErrors.length} rename errors (isolates reader-handle collisions)`,
	);
	console.log(
		`B rename+retry, readers:  ${b.renameErrors.length} rename errors after retries (${b.renameRetries} retried attempts), ${b.readCorruptions.length} corruptions`,
	);
	console.log(`C direct write, readers:  ${c.readCorruptions.length} torn reads, ${c.writeErrors.length} write errors`);
	console.log(
		`\nDECISION for blackboard.ts: ${
			atomicViable
				? "write-temp + rename WITH retry/backoff keeps atomicity on this machine — adopt it (§14.2 primary, with retry)"
				: "rename is not reliable here — adopt direct-write-with-flush fallback (§14.2) and tolerate/retry torn reads in-process"
		}`,
	);
}

await main();
