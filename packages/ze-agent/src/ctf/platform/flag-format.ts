import type { PlatformSettings } from "../config.ts";

export type FlagSubmissionFormat = "content" | "wrapped" | "both";

export interface FormattedFlag {
	readonly value: string;
	readonly format: "content" | "wrapped" | "as-is";
}

export function effectiveFlagSubmissionFormat(settings: PlatformSettings): FlagSubmissionFormat {
	return settings.flagSubmissionFormat ?? (settings.provider === "slab-match" ? "content" : "wrapped");
}

export function formatFlagCandidates(candidate: string, settings: PlatformSettings): FormattedFlag[] {
	const input = candidate.trim();
	const match = /^([^\s{}]+)\{([^{}]*)\}$/.exec(input);
	const content: FormattedFlag = { value: match?.[2] ?? input, format: "content" };
	const wrapped: FormattedFlag = match
		? { value: input, format: "wrapped" }
		: settings.provider === "slab-match"
			? { value: `DASCTF{${input}}`, format: "wrapped" }
			: { value: input, format: "as-is" };
	const mode = effectiveFlagSubmissionFormat(settings);
	const ordered =
		mode === "content"
			? [content]
			: mode === "wrapped"
				? [wrapped]
				: settings.provider === "slab-match"
					? [content, wrapped]
					: [wrapped, content];
	return ordered.filter((variant, index) => ordered.findIndex((entry) => entry.value === variant.value) === index);
}
