import { CLOUDFLARE_AI_GATEWAY_COMPAT_BASE_URL } from "../src/api/cloudflare.ts";
import { getModel } from "../src/compat.ts";
import type { Model } from "../src/types.ts";

/** Workers AI passthrough fixture for gateway tests when models.dev omits it from the generated catalog. */
export function cloudflareGatewayWorkersKimi(): Model<"openai-completions"> {
	const worker = getModel("cloudflare-workers-ai", "@cf/moonshotai/kimi-k2.6");
	return {
		...worker,
		id: `workers-ai/${worker.id}`,
		provider: "cloudflare-ai-gateway",
		baseUrl: CLOUDFLARE_AI_GATEWAY_COMPAT_BASE_URL.replaceAll(
			"{CLOUDFLARE_ACCOUNT_ID}",
			process.env.CLOUDFLARE_ACCOUNT_ID ?? "{CLOUDFLARE_ACCOUNT_ID}",
		).replaceAll("{CLOUDFLARE_GATEWAY_ID}", process.env.CLOUDFLARE_GATEWAY_ID ?? "{CLOUDFLARE_GATEWAY_ID}"),
		headers: { "cf-aig-authorization": `Bearer ${process.env.CLOUDFLARE_API_KEY ?? ""}` },
		compat: { ...worker.compat, sendSessionAffinityHeaders: true },
	};
}
