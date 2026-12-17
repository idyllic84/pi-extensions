/**
 * Image Limit Extension for Pi Coding Agent.
 *
 * Keeps outgoing provider requests within a configured or model-declared
 * maximum image count using hysteresis batch eviction so prompt-cache prefixes
 * are not invalidated on every new image.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { defaultKeepImages, type ImageLimitPolicy, normalizeImageLimitPolicy, SessionImagePruner } from "./prune.ts";

const CUSTOM_ENTRY_TYPE = "image-limit";

interface ImageLimitConfigEntry {
	maxImages?: number;
	keepImages?: number;
}

interface ImagesSettingsWithLimits {
	maxImages?: number;
	keepImages?: number;
	modelOverrides?: Record<string, ImageLimitConfigEntry | undefined>;
}

type SessionOverride =
	| { kind: "off" }
	| { kind: "limit"; maxImages: number; keepImages?: number };

interface ResolvedPolicy {
	policy: ImageLimitPolicy;
	source: string;
}

function parseNonNegativeInt(raw: string | boolean | undefined): number | undefined {
	if (typeof raw !== "string") return undefined;
	const trimmed = raw.trim();
	if (!/^\d+$/.test(trimmed)) return undefined;
	return Number.parseInt(trimmed, 10);
}

function isValidNumber(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function readPersistedOverride(ctx: ExtensionContext): SessionOverride | undefined {
	const branch = ctx.sessionManager.getBranch();
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i];
		if (entry.type !== "custom" || entry.customType !== CUSTOM_ENTRY_TYPE) continue;
		const data = entry.data as { kind?: unknown; maxImages?: unknown; keepImages?: unknown } | undefined;
		if (!data || typeof data !== "object") continue;
		if (data.kind === "off") return { kind: "off" };
		if (data.kind === "reset") return undefined;
		if (data.kind === "limit" && isValidNumber(data.maxImages)) {
			return {
				kind: "limit",
				maxImages: Math.floor(data.maxImages),
				keepImages: isValidNumber(data.keepImages) ? Math.floor(data.keepImages) : undefined,
			};
		}
	}
	return undefined;
}

export default function imageLimitExtension(pi: ExtensionAPI): void {
	const pruner = new SessionImagePruner();
	let sessionOverride: SessionOverride | undefined;

	pi.registerFlag("max-images", {
		type: "string",
		description: "Maximum images sent per model request (high watermark; 0 omits all images)",
	});

	pi.registerFlag("keep-images", {
		type: "string",
		description: "Newest images retained when --max-images triggers batch eviction (low watermark)",
	});

	const resolvePolicy = (ctx: ExtensionContext): ResolvedPolicy => {
		if (sessionOverride?.kind === "off") {
			return { policy: { maxImages: undefined, keepImages: 0 }, source: "session (/image-limit off)" };
		}
		if (sessionOverride?.kind === "limit") {
			return {
				policy: normalizeImageLimitPolicy(sessionOverride.maxImages, sessionOverride.keepImages),
				source: "session (/image-limit)",
			};
		}

		const flagMax = parseNonNegativeInt(pi.getFlag("max-images"));
		const flagKeep = parseNonNegativeInt(pi.getFlag("keep-images"));
		if (flagMax !== undefined) {
			return {
				policy: normalizeImageLimitPolicy(flagMax, flagKeep),
				source: "CLI (--max-images)",
			};
		}

		const settings = pi.getSettings() as { images?: ImagesSettingsWithLimits };
		const imagesSettings = settings.images;
		const modelKey = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined;
		const modelOverride = modelKey ? imagesSettings?.modelOverrides?.[modelKey] : undefined;

		if (modelOverride && isValidNumber(modelOverride.maxImages)) {
			return {
				policy: normalizeImageLimitPolicy(
					modelOverride.maxImages,
					isValidNumber(modelOverride.keepImages) ? modelOverride.keepImages : undefined,
				),
				source: `settings.json (images.modelOverrides["${modelKey}"])`,
			};
		}

		if (isValidNumber(imagesSettings?.maxImages)) {
			return {
				policy: normalizeImageLimitPolicy(
					imagesSettings.maxImages,
					isValidNumber(imagesSettings.keepImages) ? imagesSettings.keepImages : undefined,
				),
				source: "settings.json (images.maxImages)",
			};
		}

		return { policy: { maxImages: undefined, keepImages: 0 }, source: "default (off)" };
	};

	const formatStatus = (ctx: ExtensionContext): string => {
		const { policy, source } = resolvePolicy(ctx);
		const pruned = pruner.getPrunedCount();
		if (policy.maxImages === undefined) {
			return `Image limit: disabled (${source}).`;
		}
		return `Image limit: max=${policy.maxImages}, keep=${policy.keepImages} (${source}); currently omitted=${pruned}.`;
	};

	pi.on("session_start", (_event, ctx) => {
		pruner.reset();
		sessionOverride = readPersistedOverride(ctx);
	});

	pi.on("context", (event, ctx) => {
		const { policy } = resolvePolicy(ctx);
		if (policy.maxImages === undefined) return undefined;

		const result = pruner.prune(event.messages, policy);
		if (result.newlyEvicted > 0 && ctx.hasUI) {
			ctx.ui.notify(
				`Pruned ${result.newlyEvicted} older image(s) to stay within max=${policy.maxImages} (keeping newest ${result.keptImages}).`,
				"info",
			);
		}
		if (result.messages === event.messages) return undefined;
		return { messages: result.messages };
	});

	pi.registerCommand("image-limit", {
		description: "View or set per-request image limit: /image-limit [<max> [keep] | off | reset]",
		handler: async (args, ctx) => {
			const parts = args.trim().split(/\s+/).filter(Boolean);
			if (parts.length === 0) {
				ctx.ui.notify(formatStatus(ctx), "info");
				return;
			}

			const first = parts[0].toLowerCase();
			if (first === "off" || first === "disable") {
				sessionOverride = { kind: "off" };
				pruner.reset();
				pi.appendEntry(CUSTOM_ENTRY_TYPE, { kind: "off" });
				ctx.ui.notify("Image limit disabled for this session.", "info");
				return;
			}

			if (first === "reset") {
				sessionOverride = undefined;
				pruner.reset();
				pi.appendEntry(CUSTOM_ENTRY_TYPE, { kind: "reset" });
				ctx.ui.notify(`Image limit reset. ${formatStatus(ctx)}`, "info");
				return;
			}

			const maxImages = parseNonNegativeInt(parts[0]);
			const keepImages = parts[1] !== undefined ? parseNonNegativeInt(parts[1]) : undefined;
			if (maxImages === undefined || (parts[1] !== undefined && keepImages === undefined) || parts.length > 2) {
				ctx.ui.notify("Usage: /image-limit [<max> [keep] | off | reset]", "warning");
				return;
			}

			const effectiveKeep = keepImages !== undefined ? Math.min(keepImages, maxImages) : defaultKeepImages(maxImages);
			sessionOverride = { kind: "limit", maxImages, keepImages: effectiveKeep };
			pruner.reset();
			pi.appendEntry(CUSTOM_ENTRY_TYPE, { kind: "limit", maxImages, keepImages: effectiveKeep });
			ctx.ui.notify(
				`Session image limit set to max=${maxImages}, keep=${effectiveKeep}.`,
				"info",
			);
		},
	});
}
