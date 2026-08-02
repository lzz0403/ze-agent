import { isAbsolute, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { safeArtifactPath } from "../../../src/ctf/tree/paths.ts";

const RUN_DIR = join(process.cwd(), ".ctf", "run-test");

describe("safeArtifactPath (§14.24, §17)", () => {
	it("accepts nested relative paths inside the run directory", () => {
		const resolved = safeArtifactPath(RUN_DIR, "exploit/sqli/notes.md");
		expect(resolved).toBe(resolve(RUN_DIR, "exploit/sqli/notes.md"));
		expect(isAbsolute(resolved)).toBe(true);
	});

	it("accepts the run directory itself and dot-references", () => {
		expect(safeArtifactPath(RUN_DIR, ".")).toBe(resolve(RUN_DIR));
		expect(safeArtifactPath(RUN_DIR, "exploit/../mirror/page.html")).toBe(resolve(RUN_DIR, "mirror/page.html"));
	});

	it("accepts absolute paths that stay inside", () => {
		const inside = join(RUN_DIR, "local-lab", "docker-compose.yml");
		expect(safeArtifactPath(RUN_DIR, inside)).toBe(resolve(inside));
	});

	it.each([
		"..",
		"../..",
		"../../etc/passwd",
		"exploit/../../escape.txt",
		"..\\..\\windows\\system32\\drivers\\etc\\hosts",
	])("rejects traversal escape %j", (candidate) => {
		expect(() => safeArtifactPath(RUN_DIR, candidate)).toThrow(/escapes the run directory/);
	});

	it("rejects absolute paths outside the run directory", () => {
		expect(() => safeArtifactPath(RUN_DIR, resolve("/tmp/outside.txt"))).toThrow(/escapes/);
		if (process.platform === "win32") {
			expect(() => safeArtifactPath("C:\\work\\.ctf\\run1", "D:\\other\\file.txt")).toThrow(/escapes/);
		}
	});

	it("rejects NUL bytes", () => {
		expect(() => safeArtifactPath(RUN_DIR, "evil\0.txt")).toThrow(/NUL/);
	});

	it("does not confuse a sibling prefix with confinement", () => {
		// /x/.ctf/run-evil must not pass as inside /x/.ctf/run
		expect(() =>
			safeArtifactPath(join(process.cwd(), ".ctf", "run"), join(process.cwd(), ".ctf", "run-evil", "x")),
		).toThrow(/escapes/);
	});
});
