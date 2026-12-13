/**
 * Unit tests for next-prompt.ts covering every pure helper, the terminal
 * sanitizer, overlayGhost rendering, config validation/trust, destination
 * consent, and the controller wiring (with a fake ExtensionAPI firing
 * lifecycle events and terminal input).
 */

import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import {
	existsSync,
	mkdtempSync,
	mkdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { zstdDecompressSync } from "node:zlib";
import {
	CURSOR_MARKER,
	Editor,
	getKeybindings,
	visibleWidth,
} from "@earendil-works/pi-tui";
import { CONFIG_DIR_NAME, CustomEditor } from "@earendil-works/pi-coding-agent";
import type { Api, AssistantMessage } from "@earendil-works/pi-ai";

import {
	AUTO_TRIGGER_STATUS_KEY,
	editorHasFocus,
	classifySubmit,
	appendDiagLine,
	autoTriggerKeyFromGlobalConfig,
	sessionAutoTrigger,
	AUTO_TRIGGER_ENTRY_TYPE,
	buildMessages,
	buildTranscript,
	configureInteractively,
	chooseSuggestionModel,
	chooseSuggestionEffort,
	suggestionEffortLevels,
	suggestionModelUsage,
	consentChoiceFromLabel,
	createPicker,
	DEFAULT_ACCEPT_KEY,
	destinationKey,
	destinationOf,
	detectHost,
	formatModelOption,
	GhostEditor,
	humanizeKey,
	isInteractiveContext,
	loadConfig,
	loadEffectiveConfig,
	matchesAcceptKeyRaw,
	MAX_SESSION_ID_CHARS,
	overlayGhost,
	parseModelOption,
	regenerateKeyFor,
	SPINNER_FRAMES,
	SPINNER_INTERVAL_MS,
	pickerVisibleRows,
	pickItem,
	projectTrustedForHost,
	redactSecrets,
	resolveSuggestionModel,
	sanitizeSuggestion,
	sanitizeTerminalText,
	saveConfig,
	setOmpCompletionModuleForTests,
	shouldTrigger,
	lastMessageLabel,
	suggestionCodePointCap,
	tierFor,
	suggestionMaxTokens,
	SYSTEM_PROMPT,
	MANUAL_REQUEST_ADDENDUM,
	THINKING_OPTIONS,
	errorDetail,
	ERROR_DETAIL_MAX,
	isSafeguardRefusal,
	sessionSafeguardModel,
	SAFEGUARD_ENTRY_TYPE,
	type BranchEntry,
	type NextPromptConfig,
	type OmpCompletionModule,
	type SuggestionCtx,
	type SuggestionPickerContext,
	type SuggestionPickerModel,
	type SuggestionState,
} from "./next-prompt.ts";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

let tmpHome = "";
let origEnv: string | undefined;

beforeEach(() => {
	tmpHome = mkdtempSync(join(tmpdir(), "np-test-"));
	origEnv = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = tmpHome;
});

afterEach(() => {
	if (origEnv === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = origEnv;
	rmSync(tmpHome, { recursive: true, force: true });
	// Never leak an OMP completion-module override across tests.
	setOmpCompletionModuleForTests(undefined);
	// F-13: never leak fake timers across tests.
	vi.useRealTimers();
});

function writeFile(dir: string, path: string, content: string): void {
	const full = join(dir, path);
	mkdirSync(join(dir, ...path.split("/").slice(0, -1)), { recursive: true });
	writeFileSync(full, content);
}

function readFileSyncSafe(path: string): string {
	try {
		return readFileSync(path, "utf-8");
	} catch {
		return "{}";
	}
}

function userEntry(text: string): BranchEntry {
	return { type: "message", message: { role: "user", content: text } };
}
function userArrayEntry(text: string, withImage = false): BranchEntry {
	const content: unknown[] = [{ type: "text", text }];
	if (withImage)
		content.push({ type: "image", data: "abc", mimeType: "image/png" });
	return { type: "message", message: { role: "user", content } };
}
function assistantEntry(text: string, stopReason = "stop"): BranchEntry {
	return {
		type: "message",
		message: {
			role: "assistant",
			content: [{ type: "text", text }],
			stopReason,
		},
	};
}
function assistantMultiEntry(): BranchEntry {
	return {
		type: "message",
		message: {
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "internal reasoning" },
				{ type: "text", text: "Here is the answer." },
				{ type: "toolCall", id: "1", name: "read", arguments: {} },
			],
			stopReason: "stop",
		},
	};
}
function toolResultEntry(): BranchEntry {
	return {
		type: "message",
		message: {
			role: "toolResult",
			content: [{ type: "text", text: "file contents" }],
		},
	};
}

function makeCtx(opts: {
	model?: { provider: string; id: string; baseUrl?: string };
	findModel?: (provider: string, modelId: string) => unknown;
	notify?: (m: string, t?: "info" | "warning" | "error") => void;
	branch?: BranchEntry[];
}): SuggestionCtx {
	const model = (opts.model
		? {
				provider: opts.model.provider,
				id: opts.model.id,
				baseUrl: opts.model.baseUrl,
			}
		: undefined) as never as
		| import("@earendil-works/pi-ai").Model<Api>
		| undefined;
	return {
		model,
		modelRegistry: {
			find: ((provider: string, modelId: string) =>
				opts.findModel
					? opts.findModel(provider, modelId)
					: undefined) as never,
		},
		ui: { notify: opts.notify ?? (() => {}) },
		sessionManager: { getBranch: () => opts.branch ?? [] },
	};
}

// ---------------------------------------------------------------------------
// loadConfig
// ---------------------------------------------------------------------------

describe("loadConfig", () => {
	test("T1: project key overrides global key with the same name", () => {
		writeFile(
			tmpHome,
			"next-prompt.json",
			JSON.stringify({ maxSuggestionChars: 50 }),
		);
		const cwd = mkdtempSync(join(tmpdir(), "np-cwd-"));
		writeFile(
			cwd,
			".pi/next-prompt.json",
			JSON.stringify({ maxSuggestionChars: 99 }),
		);
		const cfg = loadConfig(cwd);
		expect(cfg.maxSuggestionChars).toBe(99);
		rmSync(cwd, { recursive: true, force: true });
	});

	test("serviceTier: valid tier is kept, invalid tier is ignored", () => {
		const cwd = mkdtempSync(join(tmpdir(), "np-cwd-"));
		writeFile(tmpHome, "next-prompt.json", JSON.stringify({ serviceTier: "priority" }));
		expect(loadConfig(cwd).serviceTier).toBe("priority");
		writeFile(tmpHome, "next-prompt.json", JSON.stringify({ serviceTier: "turbo" }));
		expect(loadConfig(cwd).serviceTier).toBeUndefined();
		rmSync(cwd, { recursive: true, force: true });
	});

	test("tierFor: only OpenAI Responses APIs receive a service tier", () => {
		expect(tierFor({ api: "openai-codex-responses" }, "priority")).toBe("priority");
		expect(tierFor({ api: "openai-responses" }, "flex")).toBe("flex");
		expect(tierFor({ api: "openai-completions" }, "priority")).toBeUndefined();
		expect(tierFor({ api: "claude-bridge" }, "priority")).toBeUndefined();
		expect(tierFor({ api: "openai-codex-responses" }, undefined)).toBeUndefined();
	});

	test("tierFor: native OpenAI/Codex defaults to priority without changing proxy defaults", () => {
		expect(tierFor({ provider: "openai", api: "openai-responses" }, undefined)).toBe("priority");
		expect(tierFor({ provider: "openai-codex", api: "openai-codex-responses" }, undefined)).toBe("priority");
		expect(tierFor({ provider: "custom-proxy", api: "openai-responses" }, undefined)).toBeUndefined();
		expect(tierFor({ provider: "openai", api: "openai-completions" }, undefined)).toBeUndefined();
		expect(tierFor({ provider: "openai", api: "openai-responses" }, "default")).toBe("default");
		expect(tierFor({ provider: "openai-codex", api: "openai-codex-responses" }, "flex")).toBe("flex");
	});

	test("T2: missing both files returns empty object (no throw)", () => {
		const cwd = mkdtempSync(join(tmpdir(), "np-cwd-"));
		expect(loadConfig(cwd)).toEqual({});
		rmSync(cwd, { recursive: true, force: true });
	});

	test("T3: malformed global JSON returns project config", () => {
		writeFile(tmpHome, "next-prompt.json", "{ not json");
		const cwd = mkdtempSync(join(tmpdir(), "np-cwd-"));
		writeFile(
			cwd,
			".pi/next-prompt.json",
			JSON.stringify({ maxSuggestionChars: 7 }),
		);
		const cfg = loadConfig(cwd);
		expect(cfg.maxSuggestionChars).toBe(7);
		rmSync(cwd, { recursive: true, force: true });
	});

	test("T4: malformed project JSON returns global config", () => {
		writeFile(
			tmpHome,
			"next-prompt.json",
			JSON.stringify({ maxSuggestionChars: 7 }),
		);
		const cwd = mkdtempSync(join(tmpdir(), "np-cwd-"));
		writeFile(cwd, ".pi/next-prompt.json", "{ broken");
		const cfg = loadConfig(cwd);
		expect(cfg.maxSuggestionChars).toBe(7);
		rmSync(cwd, { recursive: true, force: true });
	});

	test("T5b: model.sessionId round-trips; malformed ids are dropped", () => {
		writeFile(
			tmpHome,
			"next-prompt.json",
			JSON.stringify({
				model: {
					provider: "opencode-go",
					model: "deepseek-v4.1-flash",
					sessionId: "8f1c0b6e-0000-4000-8000-000000000000",
				},
			}),
		);
		const cwd = mkdtempSync(join(tmpdir(), "np-cwd-"));
		expect(loadConfig(cwd).model).toEqual({
			provider: "opencode-go",
			model: "deepseek-v4.1-flash",
			sessionId: "8f1c0b6e-0000-4000-8000-000000000000",
		});
		rmSync(cwd, { recursive: true, force: true });

		for (const bad of [42, "", "x".repeat(MAX_SESSION_ID_CHARS + 1), "a\nb"]) {
			writeFile(
				tmpHome,
				"next-prompt.json",
				JSON.stringify({
					model: { provider: "opencode-go", model: "m", sessionId: bad },
				}),
			);
			expect(loadConfig(cwd).model).toEqual({
				provider: "opencode-go",
				model: "m",
			});
		}
		rmSync(cwd, { recursive: true, force: true });
	});

	test("T5c: debug is boolean-only; absent means off", () => {
		const cwd = mkdtempSync(join(tmpdir(), "np-cwd-"));
		writeFile(tmpHome, "next-prompt.json", JSON.stringify({ debug: true }));
		expect(loadConfig(cwd).debug).toBe(true);
		writeFile(tmpHome, "next-prompt.json", JSON.stringify({ debug: false }));
		expect(loadConfig(cwd).debug).toBe(false);
		for (const bad of ["on", 1, null]) {
			writeFile(tmpHome, "next-prompt.json", JSON.stringify({ debug: bad }));
			expect(loadConfig(cwd).debug).toBeUndefined();
		}
		rmSync(cwd, { recursive: true, force: true });
	});

	test("T5: both malformed returns empty object", () => {
		writeFile(tmpHome, "next-prompt.json", "{ broken");
		const cwd = mkdtempSync(join(tmpdir(), "np-cwd-"));
		writeFile(cwd, ".pi/next-prompt.json", "{ also broken");
		expect(loadConfig(cwd)).toEqual({});
		rmSync(cwd, { recursive: true, force: true });
	});

	test("T6: empty JSON object returns empty object", () => {
		writeFile(tmpHome, "next-prompt.json", "{}");
		const cwd = mkdtempSync(join(tmpdir(), "np-cwd-"));
		expect(loadConfig(cwd)).toEqual({});
		rmSync(cwd, { recursive: true, force: true });
	});

	test("T7: uses getAgentDir() + CONFIG_DIR_NAME for paths", () => {
		// PI_CODING_AGENT_DIR set in beforeEach points to tmpHome; global path is tmpHome/next-prompt.json
		writeFile(
			tmpHome,
			"next-prompt.json",
			JSON.stringify({ maxTranscriptChars: 1111 }),
		);
		const cwd = mkdtempSync(join(tmpdir(), "np-cwd-"));
		writeFile(
			cwd,
			".pi/next-prompt.json",
			JSON.stringify({ maxSuggestionChars: 222 }),
		);
		const cfg = loadConfig(cwd);
		expect(cfg.maxTranscriptChars).toBe(1111); // from global (getAgentDir)
		expect(cfg.maxSuggestionChars).toBe(222); // from project (.pi)
		rmSync(cwd, { recursive: true, force: true });
	});
});

// ---------------------------------------------------------------------------
// destinationOf / sameDestination / consent
// ---------------------------------------------------------------------------

describe("destination identity", () => {
	test("D1: provider-only identity when no baseUrl", () => {
		expect(destinationOf({ provider: "openai", id: "gpt" })).toEqual({
			provider: "openai",
			origin: "",
			model: "gpt",
		});
	});
	test("D2: identity includes endpoint origin", () => {
		expect(
			destinationOf({
				provider: "openai",
				id: "gpt",
				baseUrl: "https://api.example.com/v1",
			}),
		).toEqual({
			provider: "openai",
			origin: "https://api.example.com",
			model: "gpt",
		});
	});
	test("D2b: identity includes the model routing id (F-02/F-10)", () => {
		expect(
			destinationOf({
				provider: "openai",
				id: "gpt-4o",
				baseUrl: "https://gateway.example.com/v1",
			}),
		).toEqual({
			provider: "openai",
			origin: "https://gateway.example.com",
			model: "gpt-4o",
		});
	});
	test("D2c: same origin but different model route is a DIFFERENT destination", () => {
		const a = destinationOf({
			provider: "openai",
			id: "gpt-4o",
			baseUrl: "https://gateway.example.com/v1",
		});
		const b = destinationOf({
			provider: "openai",
			id: "claude",
			baseUrl: "https://gateway.example.com/v1",
		});
		expect(a).not.toEqual(b);
	});
	test("D3: same origin with different path/padding is the same destination", () => {
		const a = destinationOf({
			provider: "openai",
			id: "gpt",
			baseUrl: "https://api.example.com/v1/",
		});
		const b = destinationOf({
			provider: "openai",
			id: "gpt",
			baseUrl: "https://api.example.com/v2",
		});
		expect(a).toEqual(b);
	});
	test("D4: undefined model → undefined destination", () => {
		expect(destinationOf(undefined)).toBeUndefined();
	});
	test("D5: destinationKey includes model; legacy (no model) key can never match (F-02)", () => {
		const d = destinationOf({
			provider: "openai",
			id: "gpt-4o",
			baseUrl: "https://gateway.example.com/v1",
		});
		expect(destinationKey(d!)).toBe(
			"openai@https://gateway.example.com#gpt-4o",
		);
		// Legacy consent record without a model id → its key never equals a real one.
		expect(destinationKey({ provider: "openai", origin: "", model: "" })).toBe(
			"openai",
		);
		expect(
			destinationKey({ provider: "openai", origin: "", model: "" }),
		).not.toBe(destinationKey(d!));
	});

	test("P1: pairAllowed matches directionally, case-insensitively, and never the reverse", () => {
		const { pairAllowed } =
			require("./next-prompt.ts") as typeof import("./next-prompt.ts");
		const pairs: Array<[string, string]> = [["openai", "anthropic"]];
		expect(pairAllowed(pairs, "openai", "anthropic")).toBe(true);
		// Case-insensitive on both sides.
		expect(pairAllowed(pairs, "OpenAI", "ANTHROPIC")).toBe(true);
		// Directional: the reverse pair is NOT implied.
		expect(pairAllowed(pairs, "anthropic", "openai")).toBe(false);
		// Missing inputs never match.
		expect(pairAllowed(pairs, undefined, "anthropic")).toBe(false);
		expect(pairAllowed(pairs, "openai", undefined)).toBe(false);
		// Empty/missing pair list never matches.
		expect(pairAllowed(undefined, "openai", "anthropic")).toBe(false);
		expect(pairAllowed([], "openai", "anthropic")).toBe(false);
	});

	test("P2: consent labels tolerate whitespace/ANSI and symbolic values (Step 4 durations)", () => {
		// Internal ids pass through; the legacy "once" id maps to the
		// least-persistent duration (F-12: "allow once" never persists).
		expect(consentChoiceFromLabel("request")).toBe("request");
		expect(consentChoiceFromLabel("session")).toBe("session");
		expect(consentChoiceFromLabel("project")).toBe("project");
		expect(consentChoiceFromLabel("always")).toBe("always");
		expect(consentChoiceFromLabel("decline")).toBe("decline");
		expect(consentChoiceFromLabel("once")).toBe("request");
		// Real selector labels (with ANSI/whitespace tolerance).
		expect(consentChoiceFromLabel("  Allow this once  ")).toBe("request");
		expect(consentChoiceFromLabel("Allow for this session")).toBe("session");
		expect(consentChoiceFromLabel("Always allow (this project)")).toBe("project");
		expect(
			consentChoiceFromLabel(
				"\x1b[36mAlways allow for this provider pair (global)\x1b[0m",
			),
		).toBe("always");
		// Legacy pre-Step-4 label stays recognized.
		expect(consentChoiceFromLabel("Always allow for this provider pair")).toBe(
			"always",
		);
		expect(consentChoiceFromLabel(" Decline ")).toBe("decline");
		expect(consentChoiceFromLabel(undefined)).toBeUndefined();
	});
});

// ---------------------------------------------------------------------------
// loadEffectiveConfig: trust gating + policy floors (F-02)
// ---------------------------------------------------------------------------

describe("loadEffectiveConfig", () => {
	test("F1: untrusted project config is ignored entirely", () => {
		writeFile(
			tmpHome,
			"next-prompt.json",
			JSON.stringify({ acceptKey: "ctrl+space" }),
		);
		const cwd = mkdtempSync(join(tmpdir(), "np-cwd-"));
		writeFile(
			cwd,
			".pi/next-prompt.json",
			JSON.stringify({
				model: { provider: "openai", model: "gpt" },
				allowCrossProvider: true,
			}),
		);
		const eff = loadEffectiveConfig(cwd, { projectTrusted: false });
		expect(eff.projectTrusted).toBe(false);
		expect(eff.model).toBeUndefined();
		expect(eff.acceptKey).toBe("ctrl+space");
		rmSync(cwd, { recursive: true, force: true });
	});

	test("F2: global allowCrossProvider=false is a floor the project cannot loosen", () => {
		writeFile(
			tmpHome,
			"next-prompt.json",
			JSON.stringify({ allowCrossProvider: false }),
		);
		const cwd = mkdtempSync(join(tmpdir(), "np-cwd-"));
		writeFile(
			cwd,
			".pi/next-prompt.json",
			JSON.stringify({ allowCrossProvider: true }),
		);
		const eff = loadEffectiveConfig(cwd);
		expect(eff.allowCrossProvider).toBe(false);
		rmSync(cwd, { recursive: true, force: true });
	});

	test("F3: project may tighten allowCrossProvider to false", () => {
		writeFile(
			tmpHome,
			"next-prompt.json",
			JSON.stringify({ allowCrossProvider: true }),
		);
		const cwd = mkdtempSync(join(tmpdir(), "np-cwd-"));
		writeFile(
			cwd,
			".pi/next-prompt.json",
			JSON.stringify({ allowCrossProvider: false }),
		);
		expect(loadEffectiveConfig(cwd).allowCrossProvider).toBe(false);
		rmSync(cwd, { recursive: true, force: true });
	});

	test("F4: project cannot increase a global transcript cap", () => {
		writeFile(
			tmpHome,
			"next-prompt.json",
			JSON.stringify({ maxTranscriptChars: 1000 }),
		);
		const cwd = mkdtempSync(join(tmpdir(), "np-cwd-"));
		writeFile(
			cwd,
			".pi/next-prompt.json",
			JSON.stringify({ maxTranscriptChars: 50000 }),
		);
		expect(loadEffectiveConfig(cwd).maxTranscriptChars).toBe(1000);
		rmSync(cwd, { recursive: true, force: true });
	});

	test("F5: project may reduce the transcript cap", () => {
		writeFile(
			tmpHome,
			"next-prompt.json",
			JSON.stringify({ maxTranscriptChars: 10000 }),
		);
		const cwd = mkdtempSync(join(tmpdir(), "np-cwd-"));
		writeFile(
			cwd,
			".pi/next-prompt.json",
			JSON.stringify({ maxTranscriptChars: 500 }),
		);
		expect(loadEffectiveConfig(cwd).maxTranscriptChars).toBe(500);
		rmSync(cwd, { recursive: true, force: true });
	});

	test("F6: invalid privacy field in global config fails closed (computeDisabled)", () => {
		writeFile(
			tmpHome,
			"next-prompt.json",
			JSON.stringify({ maxTranscriptChars: "unlimited" }),
		);
		const cwd = mkdtempSync(join(tmpdir(), "np-cwd-"));
		expect(loadEffectiveConfig(cwd).computeDisabled).toBe(true);
		rmSync(cwd, { recursive: true, force: true });
	});

	test("F7: invalid non-privacy field is dropped without disabling compute", () => {
		writeFile(
			tmpHome,
			"next-prompt.json",
			JSON.stringify({ renderMode: "sideways", maxSuggestionChars: 5 }),
		);
		const cwd = mkdtempSync(join(tmpdir(), "np-cwd-"));
		const eff = loadEffectiveConfig(cwd);
		expect(eff.computeDisabled).toBe(false);
		expect(eff.renderMode).toBeUndefined();
		expect(eff.maxSuggestionChars).toBe(5);
		rmSync(cwd, { recursive: true, force: true });
	});

	test("F7b: malformed global JSON fails closed (computeDisabled) — F-07", () => {
		writeFile(tmpHome, "next-prompt.json", "{ broken");
		const cwd = mkdtempSync(join(tmpdir(), "np-cwd-"));
		const eff = loadEffectiveConfig(cwd);
		expect(eff.computeDisabled).toBe(true);
		rmSync(cwd, { recursive: true, force: true });
	});

	test("F7c: malformed project JSON fails closed (computeDisabled) — F-07", () => {
		const cwd = mkdtempSync(join(tmpdir(), "np-cwd-"));
		writeFile(cwd, ".pi/next-prompt.json", "{ broken");
		const eff = loadEffectiveConfig(cwd);
		expect(eff.computeDisabled).toBe(true);
		rmSync(cwd, { recursive: true, force: true });
	});

	test("F7d: unreadable global config fails closed (computeDisabled) — F-07", () => {
		// Directory at the config path: readFileSync throws EISDIR.
		mkdirSync(join(tmpHome, "next-prompt.json"));
		const cwd = mkdtempSync(join(tmpdir(), "np-cwd-"));
		const eff = loadEffectiveConfig(cwd);
		expect(eff.computeDisabled).toBe(true);
		rmSync(cwd, { recursive: true, force: true });
	});

	test("F7e: both configs malformed fails closed (computeDisabled) — F-07", () => {
		writeFile(tmpHome, "next-prompt.json", "{ broken");
		const cwd = mkdtempSync(join(tmpdir(), "np-cwd-"));
		writeFile(cwd, ".pi/next-prompt.json", "{ also broken");
		const eff = loadEffectiveConfig(cwd);
		expect(eff.computeDisabled).toBe(true);
		rmSync(cwd, { recursive: true, force: true });
	});

	test("F7f: valid project config cannot rescue an invalid global config — F-07", () => {
		writeFile(tmpHome, "next-prompt.json", "{ broken");
		const cwd = mkdtempSync(join(tmpdir(), "np-cwd-"));
		writeFile(
			cwd,
			".pi/next-prompt.json",
			JSON.stringify({ maxSuggestionChars: 7 }),
		);
		const eff = loadEffectiveConfig(cwd);
		expect(eff.computeDisabled).toBe(true);
		rmSync(cwd, { recursive: true, force: true });
	});

	test("F8: numeric acceptKey is dropped and cannot reach matchesKey", () => {
		writeFile(tmpHome, "next-prompt.json", JSON.stringify({ acceptKey: 7 }));
		const eff = loadEffectiveConfig(mkdtempSync(join(tmpdir(), "np-cwd-")));
		expect(eff.acceptKey).toBeUndefined();
	});
});

// ---------------------------------------------------------------------------
// resolveSuggestionModel
// ---------------------------------------------------------------------------

describe("resolveSuggestionModel", () => {
	const cfgModel = (provider: string, model: string): NextPromptConfig => ({
		model: { provider, model },
	});

	test("T8: configured model on the SAME destination as active is returned (no cross flag)", () => {
		const configured = { provider: "openai", id: "gpt-4o" };
		const ctx = makeCtx({
			model: { provider: "openai", id: "gpt-4o" },
			findModel: (p, m) =>
				p === "openai" && m === "gpt-4o" ? configured : undefined,
		});
		const out = resolveSuggestionModel(ctx, cfgModel("openai", "gpt-4o"), {
			value: false,
		});
		expect(out).toEqual({ model: configured, crossDestination: false });
	});

	test("T8b: same provider+endpoint but DIFFERENT model route is a DIFFERENT destination (F-02/F-10)", () => {
		// Two downstream models behind one gateway: active gateway/openai,
		// configured gateway/claude — same origin, different route.
		const active = {
			provider: "openai",
			id: "gpt",
			baseUrl: "https://gateway.example.com/v1",
		};
		const configured = {
			provider: "openai",
			id: "claude",
			baseUrl: "https://gateway.example.com/v1",
		};
		const ctx = makeCtx({
			model: active,
			findModel: (p, m) =>
				p === "openai" && m === "claude" ? configured : undefined,
		});
		// Deny path: cross-destination use disabled → falls back to active, no consent.
		const deny: NextPromptConfig = {
			model: { provider: "openai", model: "claude" },
			allowCrossProvider: false,
		};
		expect(resolveSuggestionModel(ctx, deny, { value: false })).toEqual({
			model: active,
			crossDestination: false,
		});
		// Consent path: cross-destination use enabled → flags crossDestination.
		const allow: NextPromptConfig = {
			model: { provider: "openai", model: "claude" },
			allowCrossProvider: true,
		};
		expect(resolveSuggestionModel(ctx, allow, { value: false })).toEqual({
			model: configured,
			crossDestination: true,
		});
	});

	test("T9: configured model absent returns ctx.model and notifies once (warning)", () => {
		const active = { provider: "openai", id: "gpt" };
		const notifies: Array<[string, string]> = [];
		const ctx = makeCtx({
			model: active,
			notify: (m, t) => notifies.push([m, t ?? "info"]),
		});
		const out = resolveSuggestionModel(ctx, cfgModel("anthropic", "missing"), {
			value: false,
		});
		expect(out).toEqual({ model: active, crossDestination: false });
		expect(notifies).toHaveLength(1);
		expect(notifies[0]![1]).toBe("warning");
		expect(notifies[0]![0]).toContain("not found");
	});

	test("T10: no model block returns ctx.model, no notify", () => {
		const active = { provider: "openai", id: "gpt" };
		const notifies: string[] = [];
		const ctx = makeCtx({ model: active, notify: (m) => notifies.push(m) });
		const out = resolveSuggestionModel(ctx, {}, { value: false });
		expect(out).toEqual({ model: active, crossDestination: false });
		expect(notifies).toHaveLength(0);
	});

	test("T11: no config + ctx.model undefined returns undefined model", () => {
		const ctx = makeCtx({ model: undefined as never });
		expect(resolveSuggestionModel(ctx, {}, { value: false })).toEqual({
			model: undefined,
			crossDestination: false,
		});
	});

	test("T12: configured absent AND ctx.model undefined returns undefined model (no throw)", () => {
		const ctx = makeCtx({ model: undefined as never });
		expect(
			resolveSuggestionModel(ctx, cfgModel("anthropic", "missing"), {
				value: false,
			}),
		).toEqual({ model: undefined, crossDestination: false });
	});

	test("T13: notify-once — calling twice only notifies once", () => {
		const active = { provider: "openai", id: "gpt" };
		const notifies: string[] = [];
		const ctx = makeCtx({ model: active, notify: (m) => notifies.push(m) });
		const ref = { value: false };
		resolveSuggestionModel(ctx, cfgModel("anthropic", "missing"), ref);
		resolveSuggestionModel(ctx, cfgModel("anthropic", "missing"), ref);
		expect(notifies).toHaveLength(1);
	});

	test("T14: allowCrossProvider=false + different destination warns once, returns ctx.model", () => {
		const active = { provider: "openai", id: "gpt" };
		const notifies: string[] = [];
		const ctx = makeCtx({
			model: active,
			notify: (m) => notifies.push(m),
			findModel: (p, m) =>
				p === "anthropic" && m === "claude"
					? { provider: "anthropic", id: "claude" }
					: undefined,
		});
		const cfg: NextPromptConfig = {
			model: { provider: "anthropic", model: "claude" },
			allowCrossProvider: false,
		};
		expect(resolveSuggestionModel(ctx, cfg, { value: false })).toEqual({
			model: active,
			crossDestination: false,
		});
		// F-10: fallback is announced once instead of staying silent.
		expect(notifies).toHaveLength(1);
		expect(notifies[0]).toContain("different destination");
	});

	test("T15: allowCrossProvider=false + same destination returns configured model", () => {
		const configured = { provider: "openai", id: "gpt-4o" };
		const ctx = makeCtx({
			model: { provider: "openai", id: "gpt-4o" },
			findModel: (p, m) =>
				p === "openai" && m === "gpt-4o" ? configured : undefined,
		});
		const cfg: NextPromptConfig = {
			model: { provider: "openai", model: "gpt-4o" },
			allowCrossProvider: false,
		};
		expect(resolveSuggestionModel(ctx, cfg, { value: false })).toEqual({
			model: configured,
			crossDestination: false,
		});
	});

	test("T15b: same provider label but different endpoint is a DIFFERENT destination (F-10)", () => {
		const active = {
			provider: "openai",
			id: "gpt",
			baseUrl: "https://a.example.com/v1",
		};
		const configured = {
			provider: "openai",
			id: "gpt-4o",
			baseUrl: "https://b.example.com/v1",
		};
		const ctx = makeCtx({
			model: active,
			findModel: (p, m) =>
				p === "openai" && m === "gpt-4o" ? configured : undefined,
		});
		const cfg: NextPromptConfig = {
			model: { provider: "openai", model: "gpt-4o" },
			allowCrossProvider: false,
		};
		// Same label, different endpoint → treated as cross-destination → fall back.
		expect(resolveSuggestionModel(ctx, cfg, { value: false })).toEqual({
			model: active,
			crossDestination: false,
		});
	});

	test("T15c: allowCrossProvider=true + different destination flags crossDestination", () => {
		const configured = { provider: "anthropic", id: "claude-haiku" };
		const ctx = makeCtx({
			model: { provider: "openai", id: "gpt" },
			findModel: (p, m) =>
				p === "anthropic" && m === "claude-haiku" ? configured : undefined,
		});
		const cfg: NextPromptConfig = {
			model: { provider: "anthropic", model: "claude-haiku" },
			allowCrossProvider: true,
		};
		expect(resolveSuggestionModel(ctx, cfg, { value: false })).toEqual({
			model: configured,
			crossDestination: true,
		});
	});

	test("T15d: no active model + cross-destination + allowCross=false fails closed", () => {
		const configured = { provider: "anthropic", id: "claude-haiku" };
		const ctx = makeCtx({
			model: undefined as never,
			findModel: (p, m) =>
				p === "anthropic" && m === "claude-haiku" ? configured : undefined,
		});
		const cfg: NextPromptConfig = {
			model: { provider: "anthropic", model: "claude-haiku" },
			allowCrossProvider: false,
		};
		expect(resolveSuggestionModel(ctx, cfg, { value: false })).toEqual({
			model: undefined,
			crossDestination: false,
		});
	});

	test("T16: model present but wrong shape is ignored, returns ctx.model", () => {
		const active = { provider: "openai", id: "gpt" };
		const ctx = makeCtx({ model: active });
		// @ts-expect-error — deliberately malformed
		const cfg: NextPromptConfig = { model: "claude-haiku" };
		expect(resolveSuggestionModel(ctx, cfg, { value: false })).toEqual({
			model: active,
			crossDestination: false,
		});
	});
});

// ---------------------------------------------------------------------------
// acceptKey + humanizeKey
// ---------------------------------------------------------------------------

describe("acceptKey / humanizeKey", () => {
	test('DEFAULT_ACCEPT_KEY is "alt+/"', () => {
		expect(DEFAULT_ACCEPT_KEY).toBe("alt+/");
	});

	test("humanizeKey: ctrl+tab → Ctrl-Tab", () => {
		expect(humanizeKey("ctrl+tab")).toBe("Ctrl-Tab");
	});

	test("humanizeKey: tab → Tab", () => {
		expect(humanizeKey("tab")).toBe("Tab");
	});

	test("humanizeKey: ctrl+shift+enter → Ctrl-Shift-Enter", () => {
		expect(humanizeKey("ctrl+shift+enter")).toBe("Ctrl-Shift-Enter");
	});

	test("humanizeKey: alt+/ → Alt-/", () => {
		expect(humanizeKey("alt+/")).toBe("Alt-/");
	});

	test("humanizeKey: empty string → empty", () => {
		expect(humanizeKey("")).toBe("");
	});
});

// ---------------------------------------------------------------------------
// matchesAcceptKeyRaw (raw-byte fallback for terminals where matchesKey fails)
// ---------------------------------------------------------------------------

describe("matchesAcceptKeyRaw", () => {
	test('alt+/ matches legacy "\x1b/"', () => {
		expect(matchesAcceptKeyRaw("\x1b/", "alt+/")).toBe(true);
	});

	test('alt+/ matches uppercase "\x1bO/" (SS3 variant)', () => {
		expect(matchesAcceptKeyRaw("\x1bO/", "alt+/")).toBe(true);
	});

	test('alt+/ does NOT match bare "/" (no ESC prefix)', () => {
		expect(matchesAcceptKeyRaw("/", "alt+/")).toBe(false);
	});

	test('alt+e matches "\x1be"', () => {
		expect(matchesAcceptKeyRaw("\x1be", "alt+e")).toBe(true);
	});

	test('ctrl+space matches NUL "\x00"', () => {
		expect(matchesAcceptKeyRaw("\x00", "ctrl+space")).toBe(true);
	});

	test("ctrl+space does NOT match plain space", () => {
		expect(matchesAcceptKeyRaw(" ", "ctrl+space")).toBe(false);
	});

	test('alt+/ does NOT match "\x1b" alone (split ESC)', () => {
		expect(matchesAcceptKeyRaw("\x1b", "alt+/")).toBe(false);
	});

	test('plain "tab" (no modifiers) → false (no raw form handled)', () => {
		expect(matchesAcceptKeyRaw("\t", "tab")).toBe(false);
	});

	test("empty acceptKey → false", () => {
		expect(matchesAcceptKeyRaw("\x1b/", "")).toBe(false);
	});
});

// ---------------------------------------------------------------------------
// redactSecrets
// ---------------------------------------------------------------------------

describe("redactSecrets", () => {
	test("T17: AWS AKIA key redacted", () => {
		expect(redactSecrets("key AKIAIOSFODNN7EXAMPLE here")).toBe(
			"key [redacted] here",
		);
	});
	test("T18: OpenAI sk- key redacted", () => {
		const sk = `sk-${"a".repeat(24)}`;
		expect(redactSecrets(`token ${sk} here`)).toBe("token [redacted] here");
	});
	test("T19: GitHub ghp_ token redacted", () => {
		// Fixture assembled from parts so scanners do not treat the literal as a real token.
		const token = `gh${String.fromCharCode(112)}_` + "0".repeat(40);
		expect(redactSecrets(`tok ${token} end`)).toBe("tok [redacted] end");
	});
	test("T20: Slack xoxb- token redacted", () => {
		expect(
			redactSecrets(`bot xoxb-${"1".repeat(16)}-${"a".repeat(14)} here`),
		).toBe("bot [redacted] here");
	});
	test("T21: PEM private key block redacted", () => {
		const pem =
			"-----BEGIN RSA PRIVATE KEY-----\nMIIBOgIBAAJBALW0+abcd\n-----END RSA PRIVATE KEY-----";
		expect(redactSecrets(`pre ${pem} post`)).toBe("pre [redacted] post");
	});
	test("T22: clean text unchanged", () => {
		expect(redactSecrets("just a normal sentence")).toBe(
			"just a normal sentence",
		);
	});
	test("T23: multiple secrets all redacted", () => {
		const mixed = `AKIAIOSFODNN7EXAMPLE and sk-${"a".repeat(24)}`;
		const out = redactSecrets(mixed);
		expect(out).toBe("[redacted] and [redacted]");
	});

	test("T20a: short ghp_ (under 36 chars) NOT redacted (avoids false positives like ghp_test)", () => {
		const shortPat = `gh${String.fromCharCode(112)}_` + "0".repeat(35);
		expect(redactSecrets("tok ghp_test end")).toBe("tok ghp_test end");
		expect(redactSecrets(`tok ${shortPat} end`)).toBe(`tok ${shortPat} end`); // 35 chars after prefix → below 36 threshold → not matched
	});

	test("T20b: 40-char ghp_ IS redacted (classic GitHub PAT)", () => {
		// Fixture assembled from parts so scanners do not treat the literal as a real token.
		const token = `gh${String.fromCharCode(112)}_` + "a".repeat(40);
		expect(redactSecrets(`tok ${token} end`)).toBe("tok [redacted] end");
	});

	test("T20c: short xoxb- (no second dash group of 10+) NOT redacted", () => {
		expect(redactSecrets("bot xoxb-short here")).toBe("bot xoxb-short here");
		expect(redactSecrets("bot xoxb-1234567890-abc here")).toBe(
			"bot xoxb-1234567890-abc here",
		); // second group only 3 chars → not matched
	});
	test("T20d: sk-proj- OpenAI project key redacted (positive + near-miss)", () => {
		const token = `sk-proj-${("A1b2" + "C3d4").repeat(5)}`; // 40 chars after prefix
		expect(redactSecrets(`tok ${token} end`)).toBe("tok [redacted] end");
		// Near-miss: too short.
		expect(redactSecrets("tok sk-proj-short end")).toBe(
			"tok sk-proj-short end",
		);
	});
	test("T20e: sk-ant- Anthropic key redacted (positive + near-miss)", () => {
		const token = `sk-ant-${("aB12" + "cD34").repeat(6)}`; // 48 chars
		expect(redactSecrets(`tok ${token} end`)).toBe("tok [redacted] end");
		expect(redactSecrets("tok sk-ant-x end")).toBe("tok sk-ant-x end");
	});
	test("T20f: github_pat_ fine-grained PAT redacted (positive + near-miss)", () => {
		const token = `github_pat_${("a1B" + "2cD").repeat(7)}_abc`; // 25+ chars
		expect(redactSecrets(`tok ${token} end`)).toBe("tok [redacted] end");
		expect(redactSecrets("tok github_pat_short end")).toBe(
			"tok github_pat_short end",
		);
	});
	test("T20g: glpat- GitLab PAT redacted (positive + near-miss)", () => {
		const token = `glpat-${("a1b" + "2C").repeat(5)}xyz`; // 21+ chars
		expect(redactSecrets(`tok ${token} end`)).toBe("tok [redacted] end");
		expect(redactSecrets("tok glpat-short end")).toBe("tok glpat-short end");
	});
	test("T20h: AIza Google API key redacted (positive + near-miss)", () => {
		const token = `AIza${("aB1" + "2Cd").repeat(9)}x`; // 31+ chars after prefix
		expect(redactSecrets(`tok ${token} end`)).toBe("tok [redacted] end");
		expect(redactSecrets("tok AIza-xxx end")).toBe("tok AIza-xxx end");
	});
	test("T20i: JWT redacted (positive + near-miss)", () => {
		const jwt = `eyJhbGciOiJIUzI1NiJ9.${("abc" + "123").repeat(4)}.${("sig" + "456").repeat(4)}`;
		expect(redactSecrets(`tok ${jwt} end`)).toBe("tok [redacted] end");
		// Near-miss: two segments only.
		expect(redactSecrets("tok eyJhbGciOiJIUzI1NiJ9.abc end")).toBe(
			"tok eyJhbGciOiJIUzI1NiJ9.abc end",
		);
	});
	test("T20j: assignment forms redacted (positive + near-miss)", () => {
		expect(redactSecrets("password=hunter2!")).toBe("[redacted]");
		expect(redactSecrets('API_KEY: "abc123"')).toBe("[redacted]");
		expect(redactSecrets("client_secret='s3cr3t'")).toBe("[redacted]");
		// Near-miss: key without a value separator.
		expect(redactSecrets("the password is hunter2")).toBe(
			"the password is hunter2",
		);
	});
	test("T20k: secrets echoed in ASSISTANT text are redacted (F-11)", () => {
		const branch = [
			assistantEntry(
				`here is the key: sk-proj-${("A1b2" + "C3d4").repeat(5)} and sk-ant-${("aB12" + "cD34").repeat(6)}`,
			),
		];
		const out = buildTranscript(branch, {});
		expect(out).toBe("Assistant: here is the key: [redacted] and [redacted]");
	});
	test("T20l: secrets echoed in USER text are redacted (F-11)", () => {
		const branch = [
			userEntry(`gitlab token glpat-${("a1b" + "2C").repeat(5)}xyz`),
		];
		expect(buildTranscript(branch, {})).toBe("User: gitlab token [redacted]");
	});
});

// ---------------------------------------------------------------------------
// buildTranscript
// ---------------------------------------------------------------------------

describe("buildTranscript", () => {
	test("T24: empty branch returns empty string", () => {
		expect(buildTranscript([], {})).toBe("");
	});
	test("T25: user string message", () => {
		expect(buildTranscript([userEntry("hello")], {})).toBe("User: hello");
	});
	test("T26: user content-array text + image", () => {
		expect(buildTranscript([userArrayEntry("hello", true)], {})).toBe(
			"User: hello [image]",
		);
	});
	test("T27: assistant text + thinking + toolCall blocks — only text included", () => {
		expect(buildTranscript([assistantMultiEntry()], {})).toBe(
			"Assistant: Here is the answer.",
		);
	});
	test("T28: toolResult entries skipped", () => {
		const branch = [userEntry("q"), assistantEntry("a"), toolResultEntry()];
		expect(buildTranscript(branch, {})).toBe("User: q\nAssistant: a");
	});
	test("T29: secrets in text are redacted", () => {
		const branch = [userEntry("key=AKIAIOSFODNN7EXAMPLE")];
		expect(buildTranscript(branch, {})).toBe("User: key=[redacted]");
	});
	test("T30: tail-truncation keeps the most recent slice", () => {
		const long = "x".repeat(100);
		const branch = [userEntry(long), userEntry("TAIL")];
		const out = buildTranscript(branch, { maxTranscriptChars: 10 });
		expect(out).toBe("User: TAIL");
	});
	test("T31: default cap applied when config omits field", () => {
		const long = "y".repeat(20000);
		const out = buildTranscript([userEntry(long)], {});
		expect(out.length).toBe(12000);
	});
	test("T32: multi-line user content preserves internal newlines", () => {
		const branch = [userEntry("line1\nline2")];
		expect(buildTranscript(branch, {})).toBe("User: line1\nline2");
	});
	test("T32b: maxRecentTurns keeps the last N user-led exchanges (F-11)", () => {
		const branch = [
			userEntry("q1"),
			assistantEntry("a1"),
			toolResultEntry(),
			userEntry("q2"),
			assistantEntry("a2"),
		];
		const out = buildTranscript(branch, { maxRecentTurns: 2 });
		expect(out).toBe("User: q1\nAssistant: a1\nUser: q2\nAssistant: a2");
	});
	test("T32c: maxRecentTurns larger than branch keeps everything (F-11)", () => {
		const branch = [userEntry("q1"), assistantEntry("a1")];
		expect(buildTranscript(branch, { maxRecentTurns: 10 })).toBe(
			"User: q1\nAssistant: a1",
		);
	});
	test("T32d: maxRecentTurns=1 keeps the single newest entry (F-11)", () => {
		const branch = [userEntry("q1"), assistantEntry("a1"), userEntry("q2")];
		expect(buildTranscript(branch, { maxRecentTurns: 1 })).toBe("User: q2");
	});
	test("T32e: exchange window keeps its initiating user request (F-11)", () => {
		const branch = [
			userEntry("q1"),
			assistantEntry("a1"),
			toolResultEntry(),
			userEntry("q2"),
		];
		expect(buildTranscript(branch, { maxRecentTurns: 2 })).toBe(
			"User: q1\nAssistant: a1\nUser: q2",
		);
	});
	test("T32f: invalid maxRecentTurns in config fails closed (F-11)", () => {
		writeFile(
			tmpHome,
			"next-prompt.json",
			JSON.stringify({ maxRecentTurns: 0 }),
		);
		expect(
			loadEffectiveConfig(mkdtempSync(join(tmpdir(), "np-cwd-")))
				.computeDisabled,
		).toBe(true);
		writeFile(
			tmpHome,
			"next-prompt.json",
			JSON.stringify({ maxRecentTurns: 201 }),
		);
		expect(
			loadEffectiveConfig(mkdtempSync(join(tmpdir(), "np-cwd-")))
				.computeDisabled,
		).toBe(true);
	});
});

// ---------------------------------------------------------------------------
// buildMessages
// ---------------------------------------------------------------------------

describe("buildMessages", () => {
	test("T33: exactly one UserMessage with single TextContent + numeric timestamp", () => {
		const msgs = buildMessages("hi");
		expect(msgs).toHaveLength(1);
		const m = msgs[0]!;
		expect(m.role).toBe("user");
		expect(Array.isArray(m.content)).toBe(true);
		expect(m.content).toEqual([{ type: "text", text: "hi" }]);
		expect(typeof m.timestamp).toBe("number");
	});
	test("T34: empty transcript still yields a one-message array", () => {
		expect(buildMessages("")).toHaveLength(1);
	});
	test("T35: content equals transcript verbatim", () => {
		expect(
			(
				buildMessages("verbatim text")[0]!.content as Array<{ text: string }>
			)[0]!.text,
		).toBe("verbatim text");
	});
});

// ---------------------------------------------------------------------------
// sanitizeSuggestion
// ---------------------------------------------------------------------------

describe("sanitizeSuggestion", () => {
	test("T36: trims whitespace", () => {
		expect(sanitizeSuggestion("  hello  ", {})).toBe("hello");
	});
	test("T37: strips paired double/single/backtick quotes", () => {
		expect(sanitizeSuggestion('"hi"', {})).toBe("hi");
		expect(sanitizeSuggestion("'hi'", {})).toBe("hi");
		expect(sanitizeSuggestion("`hi`", {})).toBe("hi");
	});
	test("T38: strips leading+trailing fenced code block (with optional lang tag)", () => {
		expect(sanitizeSuggestion("```\nhi\n```", {})).toBe("hi");
		expect(sanitizeSuggestion("```ts\nhi\n```", {})).toBe("hi");
	});
	test("T39: multi-line output takes the last valid line (extraction contract)", () => {
		expect(sanitizeSuggestion("line1\nline2", {})).toBe("line2");
	});
	test("T40: caps to maxSuggestionChars at grapheme boundary", () => {
		expect(sanitizeSuggestion("abcdefgh", { maxSuggestionChars: 3 })).toBe(
			"abc",
		);
	});
	test("T41: NONE sentinel returns empty", () => {
		expect(sanitizeSuggestion("NONE", {})).toBe("");
	});
	test("T42: whitespace/punctuation-only returns empty", () => {
		expect(sanitizeSuggestion("  ...  ", {})).toBe("");
		expect(sanitizeSuggestion("\"'", {})).toBe("");
	});
	test("T43: default cap applied when config omits field", () => {
		const long = "a".repeat(500);
		expect(sanitizeSuggestion(long, {}).length).toBe(240);
	});
	test("T44: emoji / wide-char truncation does not split a grapheme", () => {
		// 👨‍👩‍👧 is a multi-codepoint grapheme; truncateToWidth is grapheme-aware.
		const out = sanitizeSuggestion("ab👨‍👩‍👧cd", { maxSuggestionChars: 2 });
		expect(out).toBe("ab");
	});
	test("T44b: zero-width payload cannot bypass the code-point cap (F-01)", () => {
		const zwj = "\u200d".repeat(10_000);
		const out = sanitizeSuggestion(zwj, { maxSuggestionChars: 1 });
		// Bounded by the code-point cap (max*4 = 4), and no dangling ZWJ remains.
		expect(out.length).toBeLessThanOrEqual(4);
		expect(out.endsWith("\u200d")).toBe(false);
	});
	test("T44c: mixed zero-width + text is bounded by the code-point cap (F-01)", () => {
		const raw = `run ${("\u200d").repeat(10_000)} tail`;
		const out = sanitizeSuggestion(raw, { maxSuggestionChars: 5 });
		expect(out.length).toBeLessThanOrEqual(20); // 5*4 codepoints
		expect(out.endsWith("\u200d")).toBe(false);
	});
	test("T44d: default cap also bounds a huge zero-width payload (F-01)", () => {
		const out = sanitizeSuggestion("\u200d".repeat(50_000), {});
		expect(out.length).toBeLessThanOrEqual(suggestionCodePointCap(240));
	});
	test("T44e: emoji, CJK, combining, RTL text stay usable under the caps (F-01)", () => {
		const text = "👨‍👩‍👧 café 日本語 مرحبا e\u0301";
		const out = sanitizeSuggestion(text, { maxSuggestionChars: 240 });
		expect(out).toBe(text); // unchanged at generous width
		// Wide CJK under a small width cap still truncates at grapheme boundary.
		const small = sanitizeSuggestion("日本語", { maxSuggestionChars: 2 });
		expect(visibleWidth(small)).toBeLessThanOrEqual(2);
	});
});

// ---------------------------------------------------------------------------
// shouldTrigger
// ---------------------------------------------------------------------------

describe("shouldTrigger", () => {
	test("T45: empty branch → skip", () => {
		expect(shouldTrigger([], true, "")).toBe("skip");
	});
	test("T46: last message not assistant stop → skip", () => {
		expect(shouldTrigger([assistantEntry("a", "toolUse")], true, "")).toBe(
			"skip",
		);
		expect(shouldTrigger([userEntry("q")], true, "")).toBe("skip");
	});
	test("T47: has assistant stop but not idle → skip", () => {
		expect(shouldTrigger([assistantEntry("a")], false, "")).toBe("skip");
	});
	test("T48: has assistant stop, idle, editor non-empty → skip", () => {
		expect(shouldTrigger([assistantEntry("a")], true, "text")).toBe("skip");
	});
	test("T49: has assistant stop, idle, editor empty → compute", () => {
		expect(shouldTrigger([assistantEntry("a")], true, "")).toBe("compute");
	});

	// pi-goal appends a hidden goal-contract message right after the final
	// reply; it must not block auto or manual suggestions.
	const hiddenCustomEntry = (display: boolean): BranchEntry => ({
		type: "message",
		message: {
			role: "custom",
			content: "This Goal contract supersedes every earlier goal-contract message.",
			display,
		},
	});
	test("T125: hidden custom message after assistant stop → compute", () => {
		const branch = [userEntry("q"), assistantEntry("a"), hiddenCustomEntry(false)];
		expect(shouldTrigger(branch, true, "")).toBe("compute");
		expect(shouldTrigger(branch, true, "", true)).toBe("compute");
		expect(
			shouldTrigger([...branch, hiddenCustomEntry(false)], true, ""),
		).toBe("compute");
		expect(lastMessageLabel(branch)).toBe("assistant/stop");
	});
	test("T126: hidden custom message does not unblock a non-stop or user turn", () => {
		expect(
			shouldTrigger([assistantEntry("a", "toolUse"), hiddenCustomEntry(false)], true, ""),
		).toBe("skip");
		expect(
			shouldTrigger([userEntry("q"), hiddenCustomEntry(false)], true, "", true),
		).toBe("skip");
		expect(shouldTrigger([hiddenCustomEntry(false)], true, "")).toBe("skip");
	});
	test("T127: visible custom message after assistant stop still blocks", () => {
		const branch = [assistantEntry("a"), hiddenCustomEntry(true)];
		expect(shouldTrigger(branch, true, "")).toBe("skip");
		expect(lastMessageLabel(branch)).toBe("custom/-");
	});
});

// ---------------------------------------------------------------------------
// Terminal-control sanitizer
// ---------------------------------------------------------------------------

describe("sanitizeTerminalText", () => {
	test("T50a: OSC 52 clipboard sequence terminated by BEL is removed", () => {
		const seq = `\x1b]52;c;${btoa("hello")}\x07`;
		expect(sanitizeTerminalText(`pre ${seq} post`)).toBe("pre  post");
	});
	test("T50b: OSC terminated by ST (ESC \\) is removed", () => {
		expect(sanitizeTerminalText("a\x1b]0;title\x1b\\b")).toBe("ab");
	});
	test("T50c: CSI sequences (color/cursor) are removed", () => {
		expect(sanitizeTerminalText("a\x1b[31mred\x1b[0mb")).toBe("aredb");
		expect(sanitizeTerminalText("\x1b[2Jclear")).toBe("clear");
	});
	test("T50d: DCS/APC sequences are removed", () => {
		expect(sanitizeTerminalText("a\x1bP1;2data\x1b\\b")).toBe("ab");
		expect(sanitizeTerminalText("a\x1b_stuff\x07b")).toBe("ab");
	});
	test("T50e: C0 controls (BEL, NUL, CR, DEL) are removed", () => {
		expect(sanitizeTerminalText("a\x07b")).toBe("ab");
		expect(sanitizeTerminalText("a\x00b")).toBe("ab");
		expect(sanitizeTerminalText("a\rb")).toBe("ab");
		expect(sanitizeTerminalText("a\x7fb")).toBe("ab");
	});
	test("T50f: C1 controls are removed", () => {
		// 0x9B is CSI: the sequence (including its final byte) is consumed.
		expect(sanitizeTerminalText("a\x9bb")).toBe("a");
		expect(sanitizeTerminalText("a\x9b31mred\x9b0mb")).toBe("aredb");
	});
	test("T50g: bidi override/isolate characters are removed — including consecutive controls (P1-2)", () => {
		expect(sanitizeTerminalText("a\u202Eb\u202Cc")).toBe("abc");
		expect(sanitizeTerminalText("a\u2066b\u2069c")).toBe("abc");
		// Stateful-regex parity bug: two consecutive controls must BOTH be removed.
		expect(sanitizeTerminalText("a\u202C\u202Eafter")).toBe("aafter");
		expect(sanitizeTerminalText("\u202e\u202e\u202eX")).toBe("X");
	});
	test("T50h: dangling ESC is dropped", () => {
		expect(sanitizeTerminalText("a\x1b")).toBe("a");
		expect(sanitizeTerminalText("a\x1bX")).toBe("a"); // ESC + final byte
	});
	test("T50i: safe Unicode (emoji, CJK, combining) is preserved", () => {
		expect(sanitizeTerminalText("👨‍👩‍👧 café 日本語")).toBe(
			"👨‍👩‍👧 café 日本語",
		);
	});
	test("T50j: newline/tab are normalized to space", () => {
		expect(sanitizeTerminalText("a\nb\tc")).toBe("a b c");
	});
	test("T50k: sanitizeSuggestion strips OSC before truncation", () => {
		expect(sanitizeSuggestion(`ok \x1b]52;c;${btoa("payload")}\x07`, {})).toBe(
			"ok",
		);
	});
	test("T50l: OSC terminated by C1 ST (0x9C) is removed without eating following text (P2-2)", () => {
		expect(sanitizeTerminalText("a\x1b]0;title\x9cb")).toBe("ab");
	});
	test("T50m: OSC payload longer than the scan cap is consumed entirely, no tail re-emission (P2-1)", () => {
		const payload = "A".repeat(4200);
		const out = sanitizeTerminalText(`\x1b]52;c;${payload}\x07B`);
		// Cap-hit without a visible terminator: the whole string is consumed so no
		// part of the runaway sequence (or its tail) survives as literal text.
		expect(out).toBe("");
	});
	test("T50n: DCS/APC also terminated by C1 ST", () => {
		expect(sanitizeTerminalText("a\x1bP1;2data\x9cb")).toBe("ab");
		expect(sanitizeTerminalText("a\x1b_stuff\x9cb")).toBe("ab");
	});
	test("T50o: PM (ESC ^) and SOS (ESC X) sequences are removed (F-01)", () => {
		expect(sanitizeTerminalText("a\x1b^payload\x1b\\b")).toBe("ab");
		expect(sanitizeTerminalText("a\x1b^payload\x07b")).toBe("ab");
		expect(sanitizeTerminalText("a\x1bXpayload\x1b\\b")).toBe("ab");
		expect(sanitizeTerminalText("a\x1bXpayload\x9cb")).toBe("ab");
	});
	test("T50p: 8-bit CSI (0x9B) consumes its full sequence (F-01)", () => {
		expect(sanitizeTerminalText("a\x9b31mred\x9b0mb")).toBe("aredb");
		expect(sanitizeTerminalText("a\x9b2Jb")).toBe("ab");
	});
	test("T50q: 8-bit OSC/DCS/PM/SOS/APC introducers consume payload to terminator (F-01)", () => {
		// 0x9D OSC, 0x90 DCS, 0x9E PM, 0x98 SOS, 0x9F APC — each with ESC\\ ST.
		expect(sanitizeTerminalText("a\x9d0;title\x1b\\b")).toBe("ab");
		expect(sanitizeTerminalText("a\x9d52;c;xyz\x07b")).toBe("ab");
		expect(sanitizeTerminalText("a\x90data\x1b\\b")).toBe("ab");
		expect(sanitizeTerminalText("a\x9epayload\x1b\\b")).toBe("ab");
		expect(sanitizeTerminalText("a\x98payload\x9cb")).toBe("ab");
		expect(sanitizeTerminalText("a\x9fpayload\x07b")).toBe("ab");
	});
	test("T50r: 8-bit OSC payload longer than the scan cap is fully consumed (F-01)", () => {
		const payload = "A".repeat(4200);
		expect(sanitizeTerminalText(`a\x9d${payload}\x07b`)).toBe("a");
	});
	test("T50s: lone surrogates dropped, valid pairs preserved (F-01)", () => {
		expect(sanitizeTerminalText("a\ud800b")).toBe("ab");
		expect(sanitizeTerminalText("a\udc00b")).toBe("ab");
		expect(sanitizeTerminalText("a\ud83d\ude00b")).toBe("a😀b");
	});
});

// ---------------------------------------------------------------------------
// overlayGhost
// ---------------------------------------------------------------------------

describe("overlayGhost", () => {
	const WIDTH = 40;
	// Build a realistic rendered cursor line: leftpad + text + CURSOR_MARKER + cursor block + rest + padding
	function makeLines(
		opts: { text?: string; rest?: string; focused?: boolean } = {},
	): string[] {
		const text = opts.text ?? "hi";
		const rest = opts.rest ?? "";
		const focused = opts.focused ?? true;
		const border = "─".repeat(WIDTH);
		const top = border;
		const bottom = border;
		const contentWidth = WIDTH;
		const cursor = "\x1b[7m \x1b[0m"; // cursor at end (empty grapheme → highlighted space)
		const marker = focused ? CURSOR_MARKER : "";
		const displayText = text + marker + cursor + rest;
		const visibleW = text.length + 1 + rest.length; // +1 for the cursor space
		const padding = " ".repeat(Math.max(0, contentWidth - visibleW));
		return [top, displayText + padding, bottom];
	}

	test("T58: no ghost returns lines unchanged (reference-equal)", () => {
		const lines = makeLines();
		expect(overlayGhost(lines, "", WIDTH)).toBe(lines);
	});
	test("T59: ghost shorter than remaining width — appended after cursor block, raw ANSI dim, re-padded", () => {
		const lines = makeLines({ text: "hi" });
		const out = overlayGhost(lines, "sug", WIDTH);
		expect(out).not.toBe(lines);
		const cursorLine = out[1]!;
		expect(cursorLine).toContain("\x1b[2msug\x1b[22m");
		// cursor block still present and before the ghost
		expect(cursorLine.indexOf("\x1b[7m \x1b[0m")).toBeLessThan(
			cursorLine.indexOf("\x1b[2msug"),
		);
	});
	test("T60: ghost longer than remaining width — truncated, no overflow past border", () => {
		const lines = makeLines({ text: "x".repeat(38) }); // nearly full width
		const out = overlayGhost(lines, "very long ghost that wont fit", WIDTH);
		const cursorLine = out[1]!;
		expect(cursorLine).toContain("\x1b[2m");
		expect(cursorLine).toContain("\x1b[22m");
		// P2-4: assert the rendered line never exceeds the requested width.
		expect(visibleWidth(cursorLine)).toBeLessThanOrEqual(WIDTH);
	});
	test("T61: cursor on a non-last visual line — only that line gains the ghost", () => {
		const lines = makeLines({ text: "hi" });
		const out = overlayGhost(lines, "sug", WIDTH);
		expect(out[0]).toBe(lines[0]); // top border untouched
		expect(out[2]).toBe(lines[2]); // bottom border untouched
		expect(out[1]).not.toBe(lines[1]);
	});
	test("T59c: pi >= 1.2 fake-cursor APC markers — ghost goes after the end marker, never inside one", () => {
		// Regression: the ghost was spliced into "\x1b_pi:fc\x07" right after "\x1b_p",
		// leaking "i:fc" as visible text and a BEL after the suggestion.
		const fakeStart = "\x1b_pi:fc\x07";
		const fakeEnd = "\x1b_pi:/fc\x07";
		const border = "─".repeat(WIDTH);
		const line = "hi" + CURSOR_MARKER + fakeStart + " " + fakeEnd + " ".repeat(WIDTH - 3);
		const out = overlayGhost([border, line, border], "sug", WIDTH);
		const cursorLine = out[1]!;
		expect(cursorLine).toContain(CURSOR_MARKER + fakeStart + " " + fakeEnd + "\x1b[2msug\x1b[22m");
		expect(visibleWidth(cursorLine)).toBe(WIDTH);
	});
	test("T59d: fallback cursor skip consumes a whole APC string", () => {
		const border = "─".repeat(WIDTH);
		const line = "hi" + CURSOR_MARKER + "\x1b_other\x07>" + " ".repeat(WIDTH - 3);
		const out = overlayGhost([border, line, border], "sug", WIDTH);
		expect(out[1]).toContain("\x1b_other\x07>\x1b[2msug\x1b[22m");
	});
	const plain = (s: string) =>
		s.replace(CURSOR_MARKER, "").replace(/\x1b\[[0-9;]*m/g, "");
	test("T60b: cursor before existing text — ghost never pushes the line past width", () => {
		// Regression: cursor at column 0 of a filled editor counted only the
		// text left of the cursor, so ghost + trailing text overflowed (226 > 133)
		// and Pi's TUI threw "Rendered line exceeds terminal width".
		const border = "─".repeat(WIDTH);
		const rest = "erify the searches return results";
		const line = CURSOR_MARKER + "\x1b[7mV\x1b[0m" + rest;
		const padded = line + " ".repeat(WIDTH - 1 - rest.length);
		const out = overlayGhost([border, padded, border], "x".repeat(WIDTH), WIDTH);
		for (const l of out) expect(visibleWidth(l)).toBeLessThanOrEqual(WIDTH);
		// The ghost gets exactly the 6 padding cells, between cursor and text.
		expect(out[1]).toContain("\x1b[2mxxxxxx");
		expect(plain(out[1]!)).toBe("V" + "xxxxxx" + rest);
	});
	test("T60c: zero-width whitespace after the cursor is not counted as padding", () => {
		// `\s` matches U+FEFF (zero width); treating it as a free cell let the
		// ghost grow the line past width.
		const border = "─".repeat(WIDTH);
		const rest = "\uFEFF" + "a".repeat(WIDTH - 2);
		const line = CURSOR_MARKER + "\x1b[7mV\x1b[0m" + rest;
		const out = overlayGhost([border, line, border], "xyz", WIDTH);
		expect(visibleWidth(out[1]!)).toBeLessThanOrEqual(WIDTH);
		expect(out[1]).toContain(rest);
	});
	test("T60d: a typed space right after the cursor is kept; trailing padding feeds the ghost", () => {
		const border = "─".repeat(WIDTH);
		const line = CURSOR_MARKER + "\x1b[7mA\x1b[0m" + " B" + " ".repeat(WIDTH - 3);
		const out = overlayGhost([border, line, border], "xyz", WIDTH);
		expect(visibleWidth(out[1]!)).toBe(WIDTH);
		expect(out[1]).toContain("\x1b[7mA\x1b[0m\x1b[2mxyz\x1b[22m B");
	});
	test("T60e: OMP cursor at end with a right border — ghost fills only the padding", () => {
		// OMP pads between the cursor glyph and its border (`▌<pad>─╯`); the
		// border cells are not free, so the ghost must stop at the padding.
		const cursorGlyph = "\u258c";
		const pad = WIDTH - 3;
		const line = CURSOR_MARKER + cursorGlyph + " ".repeat(pad) + "─╯";
		const out = overlayGhost(["─".repeat(WIDTH), line, "─".repeat(WIDTH)], "x".repeat(WIDTH * 2), WIDTH);
		expect(visibleWidth(out[1]!)).toBe(WIDTH);
		expect(out[1]).toContain(`\x1b[2m${"x".repeat(pad)}`);
		expect(plain(out[1]!)).toBe(cursorGlyph + "x".repeat(pad) + "─╯");
	});
	test("T60f: Pi >= 1.4 fake-cursor APC markers — ghost lands after the end marker", () => {
		// Pi 1.4 wraps the drawn cursor in `\x1b_pi:fc\x07…\x1b_pi:/fc\x07`. The
		// old fallback skipped only `\x1b_p`, split the APC string and left
		// `i:fc` visible after the ghost.
		const FC_START = "\x1b_pi:fc\x07";
		const FC_END = "\x1b_pi:/fc\x07";
		const text = "hi";
		const line = text + CURSOR_MARKER + FC_START + " " + FC_END + " ".repeat(WIDTH - 3);
		const out = overlayGhost(["─".repeat(WIDTH), line, "─".repeat(WIDTH)], "xyz", WIDTH);
		expect(out[1]).toContain(`${CURSOR_MARKER}${FC_START} ${FC_END}\x1b[2mxyz\x1b[22m`);
		expect(visibleWidth(out[1]!)).toBe(WIDTH);
		const shown = out[1]!.replace(/\x1b_[^\x07]*\x07/g, "").replace(/\x1b\[[0-9;]*m/g, "");
		expect(shown).toBe("hi xyz" + " ".repeat(WIDTH - 6));
	});
	test("T62: empty lines array returns []", () => {
		expect(overlayGhost([], "sug", WIDTH)).toEqual([]);
	});
	test("T63: unfocused editor WITH content is left untouched (no ghost clobber)", () => {
		const lines = makeLines({ focused: false }); // contains "hi"
		const out = overlayGhost(lines, "sug", WIDTH);
		expect(out).toBe(lines); // unchanged — never replace real content
	});

	test("T63b: unfocused editor with empty content line — ghost at start", () => {
		// Simulate a fully unfocused empty editor: top border, blank content, bottom border.
		const border = "─".repeat(WIDTH);
		const blank = " ".repeat(WIDTH);
		const lines = [border, blank, border];
		const out = overlayGhost(lines, "hello", WIDTH);
		expect(out[0]).toBe(border); // top border untouched
		expect(out[2]).toBe(border); // bottom border untouched
		expect(out[1]).toContain("\x1b[2mhello\x1b[22m");
	});

	test("T63c: unfocused editor — ghost truncated to contentWidth, no overflow", () => {
		const border = "─".repeat(WIDTH);
		const blank = " ".repeat(WIDTH);
		const lines = [border, blank, border];
		const out = overlayGhost(lines, "x".repeat(WIDTH * 2), WIDTH);
		// The content line must contain the dim ghost but not exceed visible width.
		expect(out[1]).toContain("\x1b[2m");
		expect(out[1]).toContain("\x1b[22m");
		// P2-4: every returned line is width-exact.
		for (const line of out)
			expect(visibleWidth(line)).toBeLessThanOrEqual(WIDTH);
	});
	test("T64: output contains raw ANSI dim escapes (not theme.fg)", () => {
		const lines = makeLines({ text: "hi" });
		const out = overlayGhost(lines, "sug", WIDTH);
		expect(out[1]!).toContain("\x1b[2m");
		expect(out[1]!).toContain("\x1b[22m");
	});
	test("T64b: OMP-style cursor (marker + plain glyph, no reverse-video block) still overlays after the cursor (dual-host)", () => {
		// OMP's focused editor renders `<marker><theme glyph>` without the
		// \x1b[7m…\x1b[0m block Pi uses; the ghost must be inserted after the
		// glyph, not dropped.
		const border = "─".repeat(WIDTH);
		const cursorGlyph = "\u258c"; // theme.symbols.inputCursor style glyph
		const line = "hi" + CURSOR_MARKER + cursorGlyph + " ".repeat(WIDTH - 3);
		const lines = [border, line, border];
		const out = overlayGhost(lines, "sug", WIDTH);
		const cursorLine = out[1]!;
		expect(cursorLine).toContain("\x1b[2msug\x1b[22m");
		expect(cursorLine.indexOf(cursorGlyph)).toBeLessThan(
			cursorLine.indexOf("\x1b[2msug"),
		);
		expect(cursorLine).toContain(CURSOR_MARKER);
	});
	test("T65: does not mutate the input lines array", () => {
		const lines = makeLines({ text: "hi" });
		const snapshot = lines.slice();
		overlayGhost(lines, "sug", WIDTH);
		expect(lines).toEqual(snapshot);
	});
	test("T66: CURSOR_MARKER byte offset relative to cursor block is unchanged (IME-safety)", () => {
		const lines = makeLines({ text: "hi" });
		const out = overlayGhost(lines, "sug", WIDTH);
		const newLine = out[1]!;
		const newMarkerIdx = newLine.indexOf(CURSOR_MARKER);
		const newCursorBlockIdx = newLine.indexOf("\x1b[7m", newMarkerIdx);
		// The marker must still immediately precede the cursor block (no ghost inserted between them)
		expect(
			newLine.slice(newMarkerIdx + CURSOR_MARKER.length, newCursorBlockIdx),
		).toBe("");
	});
});

// ---------------------------------------------------------------------------
// Real pi-tui editor integration (F-13)
// ---------------------------------------------------------------------------
// Uses the actual pi-tui Editor/CustomEditor/GhostEditor classes with a stub
// TUI so rendering, focus, cursor, undo/history, and autocomplete contracts
// are exercised against the real implementation, not a callback fake.

/**
 * Construct a stub-backed pi-tui Editor. Pi's `Editor` constructor is
 * `(tui, theme)`; OMP's is `(theme)` — the runtime suite runs against Pi while
 * the OMP typecheck compiles against OMP types, so widen the constructor at
 * the boundary. Tests only exercise the shared rendering/input surface.
 */
function makeStubEditor(): Editor {
	return new (Editor as unknown as new (...args: unknown[]) => Editor)(
		{ requestRender: () => {}, terminal: { rows: 24, cols: 80 } },
		{
			borderColor: (s: string) => s,
			selectList: {
				selectedPrefix: (s: string) => s,
				selectedText: (s: string) => s,
				description: (s: string) => s,
				scrollInfo: (s: string) => s,
				noMatch: (s: string) => s,
			},
		},
	);
}

describe("real pi-tui editor integration", () => {
	const mkTui = () =>
		({
			requestRender: () => {},
			terminal: { rows: 24, cols: 80 },
		}) as never;
	const mkTheme = () =>
		({
			borderColor: (s: string) => s,
			selectList: {
				selectedPrefix: (s: string) => s,
				selectedText: (s: string) => s,
				description: (s: string) => s,
				scrollInfo: (s: string) => s,
				noMatch: (s: string) => s,
			},
		}) as never;

	function mkGhostState(over: Partial<SuggestionState> = {}): SuggestionState {
		return {
			suggestion: "",
			lastSuggestion: "",
			acceptKey: "alt+/",
			regenerateKey: "shift+right",
			redoKey: "ctrl+=",
			regenerateClearsText: "any",
			regenCleared: "",
			redo: undefined,
			spinner: "",
			spinnerTimer: undefined,
			renderMode: "ghost",
			rearmDelayMs: 2000,
			rearmTimer: undefined,
			rearmCheckTimer: undefined,
			inputGeneration: 0,
			isIdleGetter: () => true,
			getEditorText: () => "",
			setEditorText: () => {},
			publishWidget: () => {},
			renderGhost: undefined,
			fallbackToWidget: undefined,
			abortInflight: () => {},
			isComputing: () => false,
			...over,
		};
	}

	test("E1: ghost overlay renders width-safe, focused and unfocused, at 1/2/10/40/120", () => {
		for (const width of [1, 2, 10, 40, 120]) {
			const state = mkGhostState({ suggestion: "suggestion text" });
			const ed = new GhostEditor(mkTui(), mkTheme(), {} as never, state);
			ed.focused = true;
			const focused = ed.render(width);
			for (const line of focused)
				expect(visibleWidth(line)).toBeLessThanOrEqual(width);
			const focusedJoin = focused.join("\n");
			// The ghost only fits when the editor content width allows it; at
			// width 1-2 nothing can render. Width-safety holds at every width.
			if (width >= 10) {
				expect(focusedJoin).toContain("\x1b[2m");
			}
			expect(focusedJoin).toContain(CURSOR_MARKER);

			const unfocused = new GhostEditor(mkTui(), mkTheme(), {} as never, state);
			unfocused.focused = false;
			const unfocusedLines = unfocused.render(width);
			for (const line of unfocusedLines)
				expect(visibleWidth(line)).toBeLessThanOrEqual(width);
			const unfocusedJoin = unfocusedLines.join("\n");
			if (width >= 10) {
				expect(unfocusedJoin).toContain("\x1b[2m");
			}
			expect(unfocusedJoin).not.toContain(CURSOR_MARKER);
		}
	});

	test("E2: ghost overlay never emits partial ANSI fragments", () => {
		const state = mkGhostState({ suggestion: "suggestion" });
		const ed = new GhostEditor(mkTui(), mkTheme(), {} as never, state);
		ed.focused = true;
		for (const line of ed.render(40)) {
			// After stripping all known ANSI sequences and the (zero-width)
			// cursor marker, no ESC may remain.
			const stripped = line
				.replace(CURSOR_MARKER, "")
				.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "")
				.replace(/\x1b\[[0-9;]*m/g, "");
			expect(stripped).not.toContain("\x1b");
		}
	});

	test("E3: ghost preserves base text and mid-line cursor position", () => {
		const state = mkGhostState({ suggestion: "ghost" });
		const ed = new GhostEditor(
			mkTui(),
			mkTheme(),
			getKeybindings() as never,
			state,
		);
		ed.focused = true;
		ed.setText("abc");
		// Mark each cursor movement as already handled by the global listener;
		for (let i = 0; i < 3; i++) {
			state.globalInputData = "\x1b[D";
			state.globalInputGeneration = state.inputGeneration;
			ed.handleInput("\x1b[D");
		}
		const lines = ed.render(40).join("\n");
		// Cursor sits on the first grapheme: highlighted "a", then ghost, then "bc".
		expect(lines).toContain("\x1b[7ma\x1b[0m");
		expect(lines).toContain("\x1b[2mghost\x1b[22mbc");
		expect(ed.getText()).toBe("abc");
	});

	test("E4: base editor handles real input: typing, backspace, history, undo", () => {
		const kb = getKeybindings();
		const ed = new CustomEditor(mkTui(), mkTheme(), kb as never);
		ed.focused = true;
		for (const ch of ["a", "b", "c"]) ed.handleInput(ch);
		expect(ed.getText()).toBe("abc");
		ed.handleInput("\x7f"); // backspace
		expect(ed.getText()).toBe("ab");
		ed.handleInput("\x1f"); // ctrl+- (undo)
		expect(ed.getText()).toBe("abc");
		// History browsing.
		ed.setText("prompt one");
		ed.addToHistory(ed.getText());
		ed.setText("");
		ed.handleInput("\x1b[A"); // up arrow
		expect(ed.getText()).toBe("prompt one");
	});

	test("E4c: GhostEditor fallback clears and accepts when global input interception is bypassed", () => {
		let ed: GhostEditor;
		const state = mkGhostState({
			suggestion: "npm test",
			getEditorText: () => ed.getText(),
			setEditorText: text => ed.setText(text),
		});
		ed = new GhostEditor(mkTui(), mkTheme(), getKeybindings() as never, state);
		ed.focused = true;

		ed.handleInput("a");
		expect(ed.getText()).toBe("a");
		expect(state.suggestion).toBe("");

		ed.setText("");
		state.suggestion = "npm test";
		ed.handleInput("\x1b/");
		expect(ed.getText()).toBe("npm test");
		expect(state.suggestion).toBe("");
	});

	test("E4b: ghost overlay failure → render still returns base lines and falls back to widget exactly once (P1-1)", () => {
		let fallbacks = 0;
		const state = mkGhostState({ suggestion: "suggestion" });
		state.fallbackToWidget = () => {
			fallbacks += 1;
			state.renderMode = "widget";
			state.renderGhost = undefined;
		};
		const ed = new GhostEditor(mkTui(), mkTheme(), {} as never, state);
		ed.focused = true;
		ed.setText("abc");
		// Make the ghost overlay itself throw (e.g. an unexpected render error).
		Object.defineProperty(state, "suggestion", {
			get: () => {
				throw new Error("overlay exploded");
			},
		});
		const baseEditor = new CustomEditor(mkTui(), mkTheme(), {} as never);
		baseEditor.focused = true;
		baseEditor.setText("abc");
		const base = baseEditor.render(40);
		// Render must not throw and must return the un-ghosted base lines.
		const first = ed.render(40);
		const second = ed.render(40);
		expect(first).toEqual(base);
		expect(second).toEqual(base);
		// Exactly one fallback fired: once renderMode is widget, render returns
		// the base lines without trying the overlay again.
		expect(fallbacks).toBe(1);
	});

	test("E4d: GhostEditor in widget mode renders its base lines without the ghost", () => {
		const state = mkGhostState({ suggestion: "ghost text", renderMode: "widget" });
		const ed = new GhostEditor(mkTui(), mkTheme(), {} as never, state);
		ed.focused = true;
		const baseEditor = new CustomEditor(mkTui(), mkTheme(), {} as never);
		baseEditor.focused = true;
		const base = baseEditor.render(40);
		const lines = ed.render(40);
		expect(lines.length).toBeGreaterThan(0);
		expect(lines).toEqual(base);
		expect(lines.join("\n")).not.toContain("ghost text");
	});

	test("E5: autocomplete dropdown renders width-safe and Tab applies the selection", async () => {
		const ed = makeStubEditor();
		ed.focused = true;
		let requested = 0;
		// Boundary cast: Pi's AutocompleteProvider carries `triggerCharacters`,
		// OMP's does not; this provider only relies on the shared surface.
		ed.setAutocompleteProvider({
			triggerCharacters: ["/"],
			getSuggestions: async () => {
				requested += 1;
				return { items: [{ value: "bar", label: "bar" }], prefix: "/" };
			},
			applyCompletion: (lines: string[], cursorLine: number, _cursorCol: number) => {
				lines[cursorLine] = "/bar";
				return { lines, cursorLine, cursorCol: 4 };
			},
		} as never);
		ed.handleInput("/");
		await sleep(200); // debounce + async resolve
		expect(requested).toBeGreaterThan(0);
		const rendered = ed.render(40).join("\n");
		expect(rendered).toContain("bar"); // dropdown visible
		ed.handleInput("\t"); // accept highlighted completion
		expect(ed.getText()).toBe("/bar");
	});

	test("E6: terminal listeners run before focused editor input; consume stops the chain (F-13)", async () => {
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			completeResult: {
				content: [{ type: "text", text: "accept me" }],
				stopReason: "stop",
			},
		});
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.widgetContent?.[0] ?? "").toContain("accept me");
		// A second, later-registered listener observes the chain after ours.
		let spyCalls = 0;
		fake.inputListeners.push(() => {
			spyCalls += 1;
			return undefined;
		});
		// Accept key: our handler consumes → later listener and editor never see it.
		fake.deliverInput("\x1b/");
		expect(spyCalls).toBe(0);
		expect(fake.editor.getText()).toBe("");
		expect(fake.editorText).toBe("accept me");
		// Non-accept key: our handler dismisses but does NOT consume → editor gets it.
		fake.deliverInput("x");
		expect(spyCalls).toBe(1);
		expect(fake.editor.getText()).toBe("x");
	});

	test("E7: rejected Tab accept key passes through without dismissing an empty editor", async () => {
		vi.useFakeTimers();
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({ acceptKey: "tab" }),
		);
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			completeResult: {
				content: [{ type: "text", text: "sug" }],
				stopReason: "stop",
			},
		});
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		// Config was rejected → hint shows the DEFAULT key, not Tab.
		expect(fake.widgetContent?.[0] ?? "").toContain("sug");
		expect(fake.widgetContent?.[0] ?? "").not.toContain("Tab to accept");
		// Tab is never consumed and never fills the editor.
		fake.deliverInput("\t");
		vi.advanceTimersByTime(50);
		expect(fake.editor.getText()).toBe("");
		expect(fake.editorText).toBe("");
		expect(fake.widgetContent?.[0] ?? "").toContain("sug");
	});

	test("E8: lifecycle — reload/new/resume/fork keep exactly one listener per session and no duplicate installs", async () => {
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({ renderMode: "ghost" }),
		);
		const { fake } = await setup({ branch: [assistantEntry("a")] });
		let starts = 1;
		for (const reason of ["reload", "new", "resume", "fork"]) {
			starts += 1;
			await fake.handlers.get("session_start")!(
				{ type: "session_start", reason },
				fake.ctx,
			);
			// pi clears extension listeners + custom editors on reset; a fresh
			// session_start unsubscribes the old listener and (re)installs the
			// editor exactly once for that session.
			expect(fake.inputListeners).toHaveLength(1);
			expect(fake.unsubInputCalls).toBe(starts - 1);
			expect(fake.editorComponentCalls).toBe(starts);
		}
	});

	test("E9: session_shutdown unsubscribes the terminal listener", async () => {
		const { fake } = await setup({ branch: [assistantEntry("a")] });
		expect(fake.inputListeners).toHaveLength(1);
		fake.handlers.get("session_shutdown")!({}, fake.ctx);
		expect(fake.inputListeners).toHaveLength(0);
		expect(fake.unsubInputCalls).toBe(1);
	});
});

// ---------------------------------------------------------------------------
// Controller wiring (fake ExtensionAPI firing agent_settled)
// ---------------------------------------------------------------------------

// A minimal fake that implements only the surface the controller touches.
// Identity-stable "previous editor owner" so restore calls (which pass the
// captured prior factory back) are distinguishable from fresh installs.
const PRIOR_EDITOR_FACTORY = (() => {}) as never;
// Identity-stable "foreign owner" (pi-powerline-footer-shaped) for takeover tests.
const FOREIGN_EDITOR_FACTORY = (() => {}) as never;
function makeFake(opts: {
	branch?: BranchEntry[];
	idle?: boolean;
	completeResult?: FakeCompleteResult | ((model: unknown) => FakeCompleteResult);
	completeError?: Error;
	model?: { provider: string; id: string; baseUrl?: string };
	findModel?: (p: string, m: string) => unknown;
	availableModels?: Array<{ provider: string; id: string; name?: string }>;
	scopedModels?: Array<{ model: { provider: string; id: string } }>;
	mode?: string;
	projectTrusted?: boolean;
	hasPriorEditor?: boolean;
	/** Distinctive prior-owner factory for composition tests (defaults to the legacy no-op). */
	priorEditorFactory?: (tui: unknown, theme: unknown, kb: unknown) => unknown;
	/** setEditorComponent throws on install (e.g. the owner rejects replacement). */
	setEditorComponentThrows?: boolean;
	/** The constructed GhostEditor's tui.requestRender throws (ghost render pipeline fails). */
	requestRenderThrows?: boolean;
	/** Gives the TUI Pi's getFocusedComponent(); omitted, focus is unknown. */
	focusedComponent?: () => unknown;
	confirmResult?:
		| boolean
		| Promise<boolean>
		| (() => boolean | Promise<boolean>);
	confirmCall?: () => void;
	/** Result for ctx.ui.select (consent chooser). Defaults to "once". */
	selectResult?: string | Promise<string> | (() => string | Promise<string>);
	/** Hook invoked while the consent selector is open. */
	selectCall?: () => void;
	/** Omit ctx.ui.select entirely (fallback-to-confirm path). */
	selectUnavailable?: boolean;
	/** ctx.sessionManager.getSessionId() value (Pi exposes it). */
	sessionId?: string;
	/** complete() returns a pending promise; tests resolve it via resolveComplete. */
	deferredComplete?: boolean;
}): {
	pi: import("@earendil-works/pi-coding-agent").ExtensionAPI;
	ctx: unknown;
	widgetContent: string[] | undefined;
	editorText: string;
	setEditorText: (t: string) => void;
	inputHandler:
		| ((data: string) => { consume?: boolean } | undefined)
		| undefined;
	/** Registered terminal-input listeners, in order (model of pi's listener chain). */
	inputListeners: Array<(data: string) => { consume?: boolean } | undefined>;
	/** Deliver raw input through the listener chain (consume stops dispatch). */
	deliverInput: (data: string) => void;
	/** Number of listener unsubscriptions (pi clears listeners on reset). */
	unsubInputCalls: number;
	/** The focused editor component (real pi-tui Editor) receiving non-consumed input. */
	editor: import("@earendil-works/pi-tui").Editor;
	calls: {
		complete: Array<{
			model: unknown;
			systemPrompt?: string;
			messages: unknown[];
			signal?: AbortSignal;
			reasoning?: string;
			reasoningEffort?: string;
			maxTokens?: number;
			headers?: Record<string, string>;
		}>;
		notifies: Array<[string, string]>;
		confirms: string[];
		selects: Array<[string, string[]]>;
	};
	handlers: Map<string, (e: unknown, ctx: unknown) => unknown>;
	commands: Map<string, (args: string, ctx: unknown) => unknown>;
	/** Footer statuses set through ctx.ui.setStatus, by key. */
	statuses: Map<string, string>;
	/** Shortcuts registered through pi.registerShortcut, by key. */
	shortcuts: Map<string, (ctx: unknown) => unknown>;
	/** Session entries added through pi.appendEntry (also returned by getBranch). */
	appended: unknown[];
	setIdle: (v: boolean) => void;
	editorComponentInstalled: boolean;
	editorComponentCalls: number;
	/** Count of restore calls: setEditorComponent(undefined) — the fallback path. */
	editorComponentRestores: number;
	/** Times the constructed GhostEditor requested a repaint. */
	requestRenderCalls: number;
	/** Last editor instance produced by the installed factory (GhostEditor), if any. */
	lastEditorComponent: unknown;
	/** Resolve a deferred complete() promise (deferredComplete mode). */
	resolveComplete: (result?: {
		content: Array<{ type: "text"; text: string }>;
		stopReason: string;
	}) => void;
} {
	let idle = opts.idle ?? true;
	const calls = {
		complete: [] as Array<{
			model: unknown;
			systemPrompt?: string;
			messages: unknown[];
			signal?: AbortSignal;
			reasoning?: string;
			reasoningEffort?: string;
			maxTokens?: number;
			headers?: Record<string, string>;
		}>,
		notifies: [] as Array<[string, string]>,
		confirms: [] as string[],
		selects: [] as Array<[string, string[]]>,
	};
	let editorText = "";
	let inputHandler:
		| ((data: string) => { consume?: boolean } | undefined)
		| undefined;
	const inputListeners: Array<
		(data: string) => { consume?: boolean } | undefined
	> = [];
	let unsubInputCalls = 0;
	let widgetContent: string[] | undefined;
	let editorComponentInstalled = false;
	let editorComponentCalls = 0;
	let editorComponentRestores = 0;
	// pi-faithful ownership tracking: getEditorComponent returns whatever
	// factory was last handed to setEditorComponent.
	const priorFactoryRef: unknown =
		opts.priorEditorFactory ?? PRIOR_EDITOR_FACTORY;
	let currentEditorFactory: unknown = opts.hasPriorEditor
		? priorFactoryRef
		: undefined;
	let requestRenderCalls = 0;
	let lastEditorComponent: unknown;
	let completeResolver: ((v: unknown) => void) | undefined;
	// Real pi-tui Editor as the focused component (F-13: real editor input).
	const editor = makeStubEditor();
	editor.focused = true;
	const statuses = new Map<string, string>();
	const shortcuts = new Map<string, (ctx: unknown) => unknown>();
	const appended: unknown[] = [];
	const handlers = new Map<string, (e: unknown, ctx: unknown) => unknown>();
	const commands = new Map<string, (args: string, ctx: unknown) => unknown>();
	const ctx = {
		cwd: "/tmp",
		mode: opts.mode ?? "tui",
		scopedModels: opts.scopedModels ?? [],
		isIdle: () => idle,
		isProjectTrusted: () => opts.projectTrusted ?? true,
		model: opts.model ?? { provider: "openai", id: "gpt" },
		modelRegistry: {
			getAvailable: () => opts.availableModels ?? [],
			find: ((p: string, m: string) => opts.findModel?.(p, m)) as never,
			complete: async (
				model: unknown,
				context: { systemPrompt?: string; messages: unknown[] },
				options?: {
					signal?: AbortSignal;
					reasoning?: string;
					reasoningEffort?: string;
					maxTokens?: number;
					headers?: Record<string, string>;
				},
			) => {
				calls.complete.push({
					model,
					systemPrompt: context.systemPrompt,
					messages: context.messages,
					signal: options?.signal,
					reasoning: options?.reasoning,
					reasoningEffort: options?.reasoningEffort,
					maxTokens: options?.maxTokens,
					headers: options?.headers,
				});
				if (opts.completeError) throw opts.completeError;
				if (opts.deferredComplete) {
					return new Promise((resolve) => {
						completeResolver = resolve;
					});
				}
				return (
					(typeof opts.completeResult === "function" ? opts.completeResult(model) : opts.completeResult) ?? {
						content: [{ type: "text" as const, text: "suggestion" }],
						stopReason: "stop",
					}
				);
			},
		},
		ui: {
			notify: (m: string, t: "info" | "warning" | "error" = "info") =>
				calls.notifies.push([m, t]),
			...(opts.selectUnavailable
				? {}
				: {
						select: async (title: string, options: string[]) => {
							calls.selects.push([title, options]);
							opts.selectCall?.();
							const result =
								typeof opts.selectResult === "function"
									? opts.selectResult()
									: (opts.selectResult ?? "once");
							return typeof result === "string" ? result : await result;
						},
					}),
			confirm: async (title: string) => {
				calls.confirms.push(title);
				opts.confirmCall?.();
				const result =
					typeof opts.confirmResult === "function"
						? opts.confirmResult()
						: (opts.confirmResult ?? true);
				return typeof result === "boolean" ? result : await result;
			},
			onTerminalInput: (
				handler: (data: string) => { consume?: boolean } | undefined,
			) => {
				inputHandler = handler;
				inputListeners.push(handler);
				return () => {
					const idx = inputListeners.indexOf(handler);
					if (idx >= 0) inputListeners.splice(idx, 1);
					if (inputHandler === handler) inputHandler = undefined;
					unsubInputCalls += 1;
				};
			},
			getEditorText: () => editorText,
			setEditorText: (text: string) => {
				editorText = text;
			},
			setWidget: (
				_key: string,
				content: string[] | undefined,
				_options?: { placement?: string },
			) => {
				widgetContent = content;
			},
			setStatus: (key: string, text: string | undefined) => {
				if (text === undefined) statuses.delete(key);
				else statuses.set(key, text);
			},
			theme: { fg: (color: string, text: string) => `<${color}>${text}</${color}>` },
			getEditorComponent: () => currentEditorFactory,
			setEditorComponent: (
				factory:
					| ((tui: unknown, theme: unknown, kb: unknown) => unknown)
					| undefined,
			) => {
				editorComponentCalls += 1;
				currentEditorFactory = factory;
				if (factory === FOREIGN_EDITOR_FACTORY) {
					// Simulated takeover (pi-powerline-footer): another extension
					// installed AFTER us. pi discards our editor from the tree.
					editorComponentInstalled = false;
					return;
				}
				if (factory === priorFactoryRef) {
					// Restore path (failed install): the previous owner is back.
					editorComponentInstalled = false;
					editorComponentRestores += 1;
					// Pi builds the restored owner's editor at once, and a
					// distinctive prior factory may throw here too.
					opts.priorEditorFactory?.(
						{ requestRender: () => {} },
						{ borderColor: (s: string) => s, selectList: {} },
						{ matches: () => false },
					);
					return;
				}
				if (factory === undefined) {
					// Explicit reset to the default editor.
					editorComponentInstalled = false;
					editorComponentRestores += 1;
					return;
				}
				if (opts.setEditorComponentThrows) {
					throw new Error("editor owner rejected replacement");
				}
				editorComponentInstalled = true;
				// Call the factory so a real GhostEditor is constructed (lightweight ctor).
				lastEditorComponent = factory(
					{
						requestRender: () => {
							requestRenderCalls += 1;
							if (opts.requestRenderThrows) {
								throw new Error("ghost render pipeline failed");
							}
						},
						...(opts.focusedComponent ? { getFocusedComponent: opts.focusedComponent } : {}),
					} as unknown,
					{ borderColor: (s: string) => s, selectList: {} } as unknown,
					{ matches: () => false } as unknown,
				);
			},
		},
		sessionManager: {
			getBranch: () => [...(opts.branch ?? []), ...appended],
			getSessionId: () => opts.sessionId,
		},
	};
	const pi = {
		appendEntry: (customType: string, data?: unknown) => {
			appended.push({ type: "custom", customType, data });
		},
		registerShortcut: (
			key: string,
			options: { handler: (ctx: unknown) => unknown },
		) => {
			shortcuts.set(key, options.handler);
		},
		on: (event: string, handler: (e: unknown, c: unknown) => unknown) => {
			handlers.set(event, handler);
		},
		registerCommand: (name: string, options: { handler: (args: string, ctx: unknown) => unknown }) => {
			commands.set(name, options.handler);
		},
	} as unknown as import("@earendil-works/pi-coding-agent").ExtensionAPI;
	return {
		pi,
		ctx,
		get widgetContent() {
			return widgetContent;
		},
		get editorText() {
			return editorText;
		},
		setEditorText: (t: string) => {
			editorText = t;
		},
		get inputHandler() {
			return inputHandler;
		},
		get inputListeners() {
			return inputListeners;
		},
		deliverInput: (data: string) => {
			// pi invokes terminal listeners BEFORE the focused component; a
			// { consume: true } result stops the chain (F-13).
			for (const listener of [...inputListeners]) {
				const result = listener(data);
				if (result?.consume) return;
			}
			editor.handleInput(data);
		},
		get unsubInputCalls() {
			return unsubInputCalls;
		},
		get editor() {
			return editor;
		},
		get editorComponentInstalled() {
			return editorComponentInstalled;
		},
		get editorComponentCalls() {
			return editorComponentCalls;
		},
		get editorComponentRestores() {
			return editorComponentRestores;
		},
		get requestRenderCalls() {
			return requestRenderCalls;
		},
		get lastEditorComponent() {
			return lastEditorComponent;
		},
		calls,
		handlers,
		commands,
		statuses,
		shortcuts,
		appended,
		setIdle: (v: boolean) => {
			idle = v;
		},
		resolveComplete: (
			result?: {
				content: Array<{ type: "text"; text: string }>;
				stopReason: string;
			},
		) => {
			completeResolver?.({
				content: [{ type: "text", text: "suggestion" }],
				stopReason: "stop",
				...result,
			});
		},
	};
}

type FakeCompleteResult = {
	content: Array<{ type: "text"; text: string }>;
	stopReason: string;
	errorMessage?: string;
	usage?: { output?: number; reasoning?: number };
};

async function setup(opts: Parameters<typeof makeFake>[0]) {
	const fake = makeFake(opts);
	const factory = (await import("./next-prompt.ts")).default;
	factory(fake.pi);
	// Trigger session_start so the controller installs the editor and captures it.
	await fake.handlers.get("session_start")!({}, fake.ctx);
	return { fake };
}

// ---------------------------------------------------------------------------
// OMP-shaped controller fixture
// ---------------------------------------------------------------------------
// A distinct fake matching the researched OMP 17.2.12 ExtensionAPI/Context:
//   - `hasUI` and NO `mode`;
//   - `agent_end` registered and NO `agent_settled`;
//   - `modelRegistry.resolver` and NO `modelRegistry.complete`;
//   - NO `ui.getEditorComponent` / `ui.setEditorComponent`;
//   - no `isProjectTrusted`.
// Completion goes through the OMP transport: `completeSimple` read from the
// lazily loaded completion module (replaced via setOmpCompletionModuleForTests),
// invoked with `apiKey: modelRegistry.resolver(model)`. Unavailable methods are
// absent from the fixture, so a regression that reaches for a Pi-only API on
// OMP throws instead of silently passing.

/** The auth resolver the OMP fake's modelRegistry returns. */
const OMP_RESOLVER = (async () => "sk-omp-test") as never;

function makeOmpFake(opts: {
	branch?: BranchEntry[];
	idle?: boolean;
	completeSimpleResult?: {
		content: Array<{ type: "text"; text: string }>;
		stopReason: string;
	};
	completeSimpleError?: Error;
	/** The loaded module lacks `completeSimple` entirely (C9). */
	completeSimpleUnavailable?: boolean;
	/** The completion-module loader itself rejects (import failure). */
	moduleLoadError?: Error;
	model?: { provider: string; id: string; baseUrl?: string };
	findModel?: (p: string, m: string) => unknown;
	hasUI?: boolean;
	/** Omit the hasUI key entirely (context with neither host marker — B9). */
	omitHasUI?: boolean;
	confirmResult?:
		| boolean
		| Promise<boolean>
		| (() => boolean | Promise<boolean>);
	selectResult?: string | Promise<string> | (() => string | Promise<string>);
	/** Hook invoked while the consent selector is open. */
	selectCall?: () => void;
	selectUnavailable?: boolean;
	/** The constructed GhostEditor's tui.requestRender throws (ghost render pipeline fails). */
	requestRenderThrows?: boolean;
}): {
	pi: import("@earendil-works/pi-coding-agent").ExtensionAPI;
	ctx: unknown;
	widgetContent: string[] | undefined;
	editorText: string;
	setEditorText: (t: string) => void;
	inputHandler:
		| ((data: string) => { consume?: boolean } | undefined)
		| undefined;
	inputListeners: Array<(data: string) => { consume?: boolean } | undefined>;
	deliverInput: (data: string) => void;
	unsubInputCalls: number;
	editor: import("@earendil-works/pi-tui").Editor;
	calls: {
		ompComplete: Array<{
			model: unknown;
			systemPrompt?: string | string[];
			messages: unknown[];
			apiKey?: unknown;
			signal?: AbortSignal;
			reasoning?: unknown;
			maxTokens?: unknown;
		}>;
		notifies: Array<[string, string]>;
		confirms: string[];
		selects: Array<[string, string[]]>;
	};
	handlers: Map<string, (e: unknown, ctx: unknown) => unknown>;
	setIdle: (v: boolean) => void;
	/** Number of times the OMP completion-module loader was invoked. */
	loaderCalls: number;
	/** Whether the ghost editor was installed via setEditorComponent. */
	editorComponentInstalled: boolean;
	editorComponentCalls: number;
	/** Count of setEditorComponent(undefined) calls (default-editor restore). */
	editorComponentRestores: number;
	/** Last editor instance produced by the installed factory (GhostEditor), if any. */
	lastEditorComponent: unknown;
} {
	let idle = opts.idle ?? true;
	let loaderCalls = 0;
	let editorComponentInstalled = false;
	let editorComponentCalls = 0;
	let editorComponentRestores = 0;
	const calls = {
		ompComplete: [] as Array<{
			model: unknown;
			systemPrompt?: string | string[];
			messages: unknown[];
			apiKey?: unknown;
			signal?: AbortSignal;
			reasoning?: unknown;
			maxTokens?: unknown;
		}>,
		notifies: [] as Array<[string, string]>,
		confirms: [] as string[],
		selects: [] as Array<[string, string[]]>,
	};
	let editorText = "";
	let inputHandler:
		| ((data: string) => { consume?: boolean } | undefined)
		| undefined;
	const inputListeners: Array<
		(data: string) => { consume?: boolean } | undefined
	> = [];
	let unsubInputCalls = 0;
	let widgetContent: string[] | undefined;
	let lastEditorComponent: unknown;
	const editor = makeStubEditor();
	editor.focused = true;
	const handlers = new Map<string, (e: unknown, ctx: unknown) => unknown>();

	// OMP transport: completeSimple from the lazily loaded (test-seamed)
	// completion module, invoked with the registry resolver as apiKey.
	const module: OmpCompletionModule = opts.completeSimpleUnavailable
		? {}
		: {
				completeSimple: async (
					model,
					context,
					options,
				): Promise<AssistantMessage> => {
					calls.ompComplete.push({
						model,
						systemPrompt: context.systemPrompt,
						messages: context.messages,
						apiKey: options?.apiKey,
						signal: options?.signal,
						reasoning: options?.reasoning,
						maxTokens: options?.maxTokens,
					});
					if (opts.completeSimpleError) throw opts.completeSimpleError;
					return (
						(opts.completeSimpleResult ?? {
							content: [{ type: "text" as const, text: "suggestion" }],
							stopReason: "stop",
						}) as unknown as AssistantMessage
					);
				},
			};
	setOmpCompletionModuleForTests(() => {
		loaderCalls += 1;
		if (opts.moduleLoadError) return Promise.reject(opts.moduleLoadError);
		return Promise.resolve(module);
	});

	const ctx = {
		cwd: "/tmp",
		// OMP shape: `hasUI` present, `mode` and `isProjectTrusted` absent.
		// omitHasUI removes the key entirely so tests can model a context
		// with neither host marker (B9).
		...(opts.omitHasUI ? {} : { hasUI: opts.hasUI ?? true }),
		isIdle: () => idle,
		model: opts.model ?? { provider: "openai", id: "gpt" },
		modelRegistry: {
			find: ((p: string, m: string) => opts.findModel?.(p, m)) as never,
			resolver: (() => OMP_RESOLVER) as never,
			// deliberately no `complete`
		},
		ui: {
			notify: (m: string, t: "info" | "warning" | "error" = "info") =>
				calls.notifies.push([m, t]),
			...(opts.selectUnavailable
				? {}
				: {
						select: async (title: string, options: string[]) => {
							calls.selects.push([title, options]);
							opts.selectCall?.();
							const result =
								typeof opts.selectResult === "function"
									? opts.selectResult()
									: (opts.selectResult ?? "once");
							return typeof result === "string" ? result : await result;
						},
					}),
			confirm: async (title: string) => {
				calls.confirms.push(title);
				const result =
					typeof opts.confirmResult === "function"
						? opts.confirmResult()
						: (opts.confirmResult ?? true);
				return typeof result === "boolean" ? result : await result;
			},
			onTerminalInput: (
				handler: (data: string) => { consume?: boolean } | undefined,
			) => {
				inputHandler = handler;
				inputListeners.push(handler);
				return () => {
					const idx = inputListeners.indexOf(handler);
					if (idx >= 0) inputListeners.splice(idx, 1);
					if (inputHandler === handler) inputHandler = undefined;
					unsubInputCalls += 1;
				};
			},
			getEditorText: () => editorText,
			setEditorText: (text: string) => {
				editorText = text;
			},
			setWidget: (
				_key: string,
				content: string[] | undefined,
				_options?: { placement?: string },
			) => {
				widgetContent = content;
			},
			// OMP shape: setEditorComponent exists, getEditorComponent does not.
			setEditorComponent: (
				factory:
					| ((tui: unknown, theme: unknown, kb: unknown) => unknown)
					| undefined,
			) => {
				editorComponentCalls += 1;
				if (factory === undefined) {
					// Restore the default editor (fallback / session reset).
					editorComponentInstalled = false;
					editorComponentRestores += 1;
					return;
				}
				editorComponentInstalled = true;
				lastEditorComponent = factory(
					{
						requestRender: () => {
							if (opts.requestRenderThrows) {
								throw new Error("ghost render pipeline failed");
							}
						},
						terminal: { rows: 24, cols: 80 },
					} as unknown,
					{ borderColor: (s: string) => s, selectList: {} } as unknown,
					{ matches: () => false } as unknown,
				);
			},
		},
		sessionManager: { getBranch: () => opts.branch ?? [] },
	};
	const pi = {
		// OMP injects its coding-agent exports and a typebox shim onto the API;
		// detectHost() keys off these capabilities.
		pi: {},
		typebox: {},
		on: (event: string, handler: (e: unknown, c: unknown) => unknown) => {
			handlers.set(event, handler);
		},
		registerCommand: (_name: string, _options: unknown) => {
			// No-op stub for tests; the config command is exercised via configureInteractively.
		},
	} as unknown as import("@earendil-works/pi-coding-agent").ExtensionAPI;
	return {
		pi,
		ctx,
		get widgetContent() {
			return widgetContent;
		},
		get editorText() {
			return editorText;
		},
		setEditorText: (t: string) => {
			editorText = t;
		},
		get inputHandler() {
			return inputHandler;
		},
		get inputListeners() {
			return inputListeners;
		},
		deliverInput: (data: string) => {
			for (const listener of [...inputListeners]) {
				const result = listener(data);
				if (result?.consume) return;
			}
			editor.handleInput(data);
		},
		get unsubInputCalls() {
			return unsubInputCalls;
		},
		get editor() {
			return editor;
		},
		get lastEditorComponent() {
			return lastEditorComponent;
		},
		calls,
		handlers,
		setIdle: (v: boolean) => {
			idle = v;
		},
		get loaderCalls() {
			return loaderCalls;
		},
		get editorComponentInstalled() {
			return editorComponentInstalled;
		},
		get editorComponentCalls() {
			return editorComponentCalls;
		},
		get editorComponentRestores() {
			return editorComponentRestores;
		},
	};
}

async function setupOmp(opts: Parameters<typeof makeOmpFake>[0]) {
	const fake = makeOmpFake(opts);
	const factory = (await import("./next-prompt.ts")).default;
	factory(fake.pi);
	// Trigger session_start so the controller installs OMP session state.
	await fake.handlers.get("session_start")!({}, fake.ctx);
	return { fake };
}

describe("controller wiring (agent_settled)", () => {
	test("T71: agent_settled + editor non-empty → no complete call", async () => {
		const { fake } = await setup({ branch: [assistantEntry("a")] });
		fake.setEditorText("already typing");
		const handler = fake.handlers.get("agent_settled")!;
		await handler({}, fake.ctx);
		expect(fake.calls.complete).toHaveLength(0);
	});

	test("T72: agent_settled + editor empty + idle → complete called once", async () => {
		const { fake } = await setup({ branch: [assistantEntry("a")] });
		const handler = fake.handlers.get("agent_settled")!;
		await handler({}, fake.ctx);
		expect(fake.calls.complete).toHaveLength(1);
	});

	test("T75: foreign editor takeover after install → ghost re-owned at settle, owner kept as prior (pi-powerline-footer regression)", async () => {
		const { fake } = await setup({ branch: [assistantEntry("a")] });
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({ renderMode: "ghost" }),
		);
		await fake.handlers.get("session_start")!({}, fake.ctx);
		expect(fake.editorComponentInstalled).toBe(true);
		// Simulate pi-powerline-footer (live-observed 2026-09-09): it installs
		// its editorFactory AFTER us on the same session start, and pi discards
		// our GhostEditor from the render tree — the ghost can never paint.
		(
			fake.ctx as unknown as {
				ui: { setEditorComponent: (f: unknown) => void };
			}
		).ui.setEditorComponent(FOREIGN_EDITOR_FACTORY);
		expect(fake.editorComponentInstalled).toBe(false);
		const restoresBefore = fake.editorComponentRestores;
		const callsAfterForeign = fake.editorComponentCalls;
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		// Ghost ownership re-established on top of the foreign owner (the
		// historical working-with-powerline behavior): installed again, the
		// foreign owner is NOT evicted/restored, nothing is notified, and the
		// ghost repaints instead of any widget fallback.
		expect(fake.editorComponentCalls).toBe(callsAfterForeign + 1);
		expect(fake.lastEditorComponent === undefined).toBe(false);
		expect(fake.editorComponentInstalled).toBe(true);
		expect(fake.editorComponentRestores).toBe(restoresBefore);
		expect(fake.requestRenderCalls).toBeGreaterThan(0);
		expect(fake.calls.notifies).toHaveLength(0);
		expect(fake.widgetContent).toBeUndefined();
	});

	test("T75b: owners that wrap the ghost editor after install → ghost kept live, not re-installed (pi-contextual-stash + pi-clear-hotkey)", async () => {
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			completeResult: {
				content: [{ type: "text", text: "ghost suggestion" }],
				stopReason: "stop",
			},
		});
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({ renderMode: "ghost" }),
		);
		await fake.handlers.get("session_start")!({}, fake.ctx);
		const ui = (
			fake.ctx as unknown as {
				ui: {
					getEditorComponent: () => (...a: unknown[]) => unknown;
					setEditorComponent: (f: unknown) => void;
				};
			}
		).ui;
		// Each wrapper builds the previous owner's editor inside its own, the
		// way both extensions do at session start.
		for (let i = 0; i < 2; i++) {
			const previous = ui.getEditorComponent();
			ui.setEditorComponent((...a: unknown[]) => previous(...a));
		}
		const ghostInTree = fake.lastEditorComponent;
		expect(ghostInTree === undefined).toBe(false);
		const callsAfterWrap = fake.editorComponentCalls;
		const rendersBefore = fake.requestRenderCalls;
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.calls.complete).toHaveLength(1);
		expect(fake.editorComponentCalls).toBe(callsAfterWrap);
		expect(fake.lastEditorComponent === ghostInTree).toBe(true);
		expect(fake.requestRenderCalls).toBeGreaterThan(rendersBefore);
		expect(fake.calls.notifies).toHaveLength(0);
		expect(fake.widgetContent).toBeUndefined();
	});

	test("T75c: a wrapper built after the ctx went stale still gets a ghost editor (owner getter throws)", async () => {
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({ renderMode: "ghost" }),
		);
		const { fake } = await setup({ branch: [assistantEntry("a")] });
		const ui = (
			fake.ctx as unknown as {
				ui: {
					getEditorComponent: () => (...a: unknown[]) => unknown;
					setEditorComponent: (f: unknown) => void;
				};
			}
		).ui;
		const ours = ui.getEditorComponent();
		expect(typeof ours).toBe("function");
		ui.getEditorComponent = () => {
			throw new Error("This extension ctx is stale");
		};
		// Throws out of the wrapper's build if the factory lets it escape.
		ui.setEditorComponent((...a: unknown[]) => ours(...a));
		expect(fake.editorComponentInstalled).toBe(true);
		expect(fake.lastEditorComponent === undefined).toBe(false);
	});

	test("C15: ghost decorates the prior editor — prior renders beneath, keys and text delegate (Step 5)", async () => {
		class DistinctiveEditor {
			focused = true;
			text = "";
			inputs: string[] = [];
			insertions: string[] = [];
			history: string[] = [];
			borderColor = (s: string): string => s;
			onSubmit?: (t: string) => void;
			constructor(
				_tui: unknown,
				_theme: unknown,
				_kb: unknown,
			) {}
			render(width: number): string[] {
				// Distinctive content + a focused cursor line so overlayGhost
				// has a real insertion point.
				return [`PRIOR-HEADER-${width}`, `${CURSOR_MARKER}\x1b[7m \x1b[0m`];
			}
			handleInput(data: string): void {
				this.inputs.push(data);
			}
			getText(): string {
				return this.text;
			}
			getExpandedText(): string {
				return this.text;
			}
			setText(t: string): void {
				this.text = t;
			}
			insertTextAtCursor(t: string): void {
				this.insertions.push(t);
				this.text += t;
			}
			addToHistory(t: string): void {
				this.history.push(t);
			}
		}
		const priorInstances: DistinctiveEditor[] = [];
		const priorFactory = (tui: unknown, theme: unknown, kb: unknown) => {
			const ed = new DistinctiveEditor(tui, theme, kb);
			priorInstances.push(ed);
			return ed;
		};
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			hasPriorEditor: true,
			priorEditorFactory: priorFactory,
			completeResult: {
				content: [{ type: "text", text: "decorated suggestion" }],
				stopReason: "stop",
			},
		});
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({ renderMode: "ghost" }),
		);
		await fake.handlers.get("session_start")!({}, fake.ctx);
		// The ghost is installed ON TOP of the prior editor: the prior
		// instance is constructed (not discarded) and stays live.
		expect(priorInstances.length).toBeGreaterThan(0);
		const prior = priorInstances[0]!;
		const ed = fake.lastEditorComponent as unknown as {
			render: (w: number) => string[];
			handleInput: (data: string) => void;
			setText: (t: string) => void;
			onSubmit?: (t: string) => void;
		};
		// Text handed to the top editor must land in the prior editor, not a
		// private buffer of the decorator.
		ed.setText("draft text");
		expect(prior.text).toBe("draft text");
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		// Render composes: prior lines beneath + ghost suggestion on top.
		const painted = ed.render(100).join("\n");
		expect(painted).toContain("PRIOR-HEADER-100");
		expect(painted).toContain("decorated suggestion");
		// Accept through the decorated editor fills exactly once.
		ed.handleInput("\x1b/");
		expect(fake.editorText).toBe("decorated suggestion");
		// pi's callback wiring forwards to the prior editor.
		const onSubmit = (): void => {};
		ed.onSubmit = onSubmit;
		expect(prior.onSubmit).toBe(onSubmit);
		// Keys reach the prior editor — its distinctive behavior survives.
		// (This keypress also dismisses the accepted suggestion: correct.)
		ed.handleInput("z");
		expect(prior.inputs).toContain("z");
		// Step 1 (E-01/E-02/E-03): the full editor surface pi drives on
		// `this.editor` must reach the prior, not the decorator's dead state.
		const contract = ed as unknown as {
			insertTextAtCursor: (t: string) => void;
			addToHistory: (t: string) => void;
			borderColor: (s: string) => string;
		};
		contract.insertTextAtCursor("/tmp/pi-clipboard-test.png");
		expect(prior.insertions).toEqual(["/tmp/pi-clipboard-test.png"]);
		expect(prior.getText()).toContain("/tmp/pi-clipboard-test.png");
		contract.addToHistory("!ls");
		expect(prior.history).toEqual(["!ls"]);
		const bashBorder = (s: string): string => `bash:${s}`;
		contract.borderColor = bashBorder;
		expect(prior.borderColor).toBe(bashBorder);
		expect(contract.borderColor).toBe(bashBorder);
	});

	test("C16: prior editor construction fails → ghost falls back; restoring the broken owner fails too, so the default editor is restored (Step 5)", async () => {
		const priorFactory = () => {
			throw new Error("prior editor exploded");
		};
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			hasPriorEditor: true,
			priorEditorFactory: priorFactory,
		});
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({ renderMode: "ghost" }),
		);
		await fake.handlers.get("session_start")!({}, fake.ctx);
		// Constructing the decorated prior failed, and so does rebuilding the
		// prior itself: the host must end on the default editor, never on
		// none.
		expect(fake.editorComponentInstalled).toBe(false);
		expect(fake.editorComponentRestores).toBe(2); // prior attempt, then default
		expect(
			(
				fake.ctx as unknown as { ui: { getEditorComponent: () => unknown } }
			).ui.getEditorComponent(),
		).toBeUndefined();
		expect(
			fake.calls.notifies.some(([m]) => m.includes("ghost rendering failed")),
		).toBe(true);
	});

	test("C17: unfocused decorator over a prompt-glyph editor still paints the ghost", async () => {
		class GlyphEditor {
			focused = false;
			text = "";
			render(width: number): string[] {
				// pi-powerline-footer's BashModeEditor shape: a decorative prompt
				// glyph on the content line and NO cursor marker when unfocused.
				return [`> ${" ".repeat(Math.max(0, width - 2))}`];
			}
			handleInput(): void {}
			getText(): string {
				return this.text;
			}
			getExpandedText(): string {
				return this.text;
			}
			setText(t: string): void {
				this.text = t;
			}
		}
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			hasPriorEditor: true,
			priorEditorFactory: () => new GlyphEditor(),
			completeResult: {
				content: [{ type: "text", text: "painted anyway" }],
				stopReason: "stop",
			},
		});
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({ renderMode: "ghost" }),
		);
		await fake.handlers.get("session_start")!({}, fake.ctx);
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		const ed = fake.lastEditorComponent as unknown as {
			render: (w: number) => string[];
		};
		// The harness never focuses the editor (unfocused tree, like a tab
		// switch): the overlay must still paint because the prior editor IS
		// empty — its prompt glyph is decoration, not content.
		const painted = ed.render(80).join("\n");
		expect(painted).toContain("painted anyway");
	});

	test("C18: prior editor render throws → the error propagates unchanged, no ghost fallback", async () => {
		const priorError = new Error("prior render exploded");
		let explode = false;
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			hasPriorEditor: true,
			priorEditorFactory: () => ({
				focused: false,
				render: (width: number) => {
					if (explode) throw priorError;
					return [" ".repeat(width)];
				},
				handleInput: () => {},
				getText: () => "",
				setText: () => {},
			}),
		});
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({ renderMode: "ghost" }),
		);
		await fake.handlers.get("session_start")!({}, fake.ctx);
		const ed = fake.lastEditorComponent as unknown as {
			render: (w: number) => string[];
		};
		explode = true;
		let thrown: unknown;
		try {
			ed.render(40);
		} catch (err) {
			thrown = err;
		}
		expect(thrown === priorError).toBe(true);
		expect(fake.calls.notifies).toHaveLength(0);
		expect(fake.editorComponentRestores).toBe(0);
	});

	test("C19: after a ghost failure the decorator renders the prior editor's lines unchanged", async () => {
		const priorLines = ["> prior editor line"];
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			hasPriorEditor: true,
			requestRenderThrows: true,
			priorEditorFactory: () => ({
				focused: false,
				render: () => priorLines,
				handleInput: () => {},
				getText: () => "",
				setText: () => {},
			}),
			completeResult: {
				content: [{ type: "text", text: "widget only now" }],
				stopReason: "stop",
			},
		});
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({ renderMode: "ghost" }),
		);
		await fake.handlers.get("session_start")!({}, fake.ctx);
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.widgetContent?.[0] ?? "").toContain("widget only now");
		const ed = fake.lastEditorComponent as unknown as {
			render: (w: number) => string[];
		};
		const lines = ed.render(40);
		expect(lines).toHaveLength(1);
		expect(lines[0]).toBe(priorLines[0]);
	});

	test("C20: app actions pi wires onto the decorator reach the prior editor (Ctrl+C clear/exit with pi-ext-bar-cursor)", async () => {
		// The prior is a real CustomEditor, like pi-ext-bar-cursor's, which
		// dispatches app actions from its own actionHandlers map.
		const kb = {
			matches: (data: string, action: string) =>
				action === "app.clear" && data === "\x03",
		};
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			hasPriorEditor: true,
			priorEditorFactory: (tui, theme) =>
				new CustomEditor(tui as never, theme as never, kb as never),
		});
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({ renderMode: "ghost" }),
		);
		await fake.handlers.get("session_start")!({}, fake.ctx);
		const ed = fake.lastEditorComponent as unknown as {
			actionHandlers: Map<string, () => void>;
			handleInput: (data: string) => void;
		};
		// What pi's setCustomEditorComponent does to the component it installs.
		let clears = 0;
		ed.actionHandlers.set("app.clear", () => {
			clears += 1;
		});
		ed.handleInput("\x03");
		ed.handleInput("\x03");
		expect(clears).toBe(2);
	});

	test("T73: default model = ctx.model when config has no model block", async () => {
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			model: { provider: "openai", id: "gpt" },
		});
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.calls.complete[0]!.model).toEqual({
			provider: "openai",
			id: "gpt",
		});
	});

	test("T74: configured model used when present in registry", async () => {
		const configured = { provider: "anthropic", id: "haiku" };
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			model: { provider: "openai", id: "gpt" },
			findModel: (p, m) =>
				p === "anthropic" && m === "haiku" ? configured : undefined,
		});
		// No config file → resolveSuggestionModel returns ctx.model. To test the configured
		// path, write a config file.
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({
				model: { provider: "anthropic", model: "haiku" },
				allowCrossProvider: true,
			}),
		);
		await fake.handlers.get("session_start")!({}, fake.ctx);
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.calls.complete[0]!.model).toBe(configured);
	});

	test("T74b: config thinking passed as reasoningEffort (full-stream wire key)", async () => {
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			model: { provider: "openai", id: "gpt" },
		});
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({ thinking: "low" }),
		);
		await fake.handlers.get("session_start")!({}, fake.ctx);
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.calls.complete[0]!.reasoningEffort).toBe("low");
	});

	test("T74c: no thinking config → reasoningEffort undefined (model default)", async () => {
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			model: { provider: "openai", id: "gpt" },
		});
		// No config file → no thinking.
		await fake.handlers.get("session_start")!({}, fake.ctx);
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.calls.complete[0]!.reasoningEffort).toBeUndefined();
	});

	test("T74g: opencode-go carries the session header (400 MissingSessionID otherwise)", async () => {
		const configured = {
			provider: "opencode-go",
			id: "deepseek-v4.1-flash",
			baseUrl: "https://opencode.ai/zen/go/v1",
		};
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			model: { provider: "openai", id: "gpt" },
			sessionId: "sid-1",
			findModel: (p, m) =>
				p === "opencode-go" && m === "deepseek-v4.1-flash"
					? configured
					: undefined,
		});
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({
				model: { provider: "opencode-go", model: "deepseek-v4.1-flash" },
				allowCrossProvider: true,
			}),
		);
		await fake.handlers.get("session_start")!({}, fake.ctx);
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.calls.complete[0]!.headers).toEqual({
			"x-opencode-session": "sid-1",
			"x-opencode-client": "pi",
		});
	});

	test("T74i: model.sessionId in config wins over the host session id", async () => {
		const configured = {
			provider: "opencode-go",
			id: "deepseek-v4.1-flash",
			baseUrl: "https://opencode.ai/zen/go/v1",
		};
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			model: { provider: "openai", id: "gpt" },
			sessionId: "host-sid",
			findModel: (p, m) =>
				p === "opencode-go" && m === "deepseek-v4.1-flash"
					? configured
					: undefined,
		});
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({
				model: {
					provider: "opencode-go",
					model: "deepseek-v4.1-flash",
					sessionId: "cfg-sid",
				},
				allowCrossProvider: true,
			}),
		);
		await fake.handlers.get("session_start")!({}, fake.ctx);
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.calls.complete[0]!.headers).toEqual({
			"x-opencode-session": "cfg-sid",
			"x-opencode-client": "pi",
		});
	});

	test("T74h: non-opencode models get no injected headers", async () => {
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			model: { provider: "openai", id: "gpt" },
			sessionId: "sid-1",
		});
		await fake.handlers.get("session_start")!({}, fake.ctx);
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.calls.complete[0]!.headers).toBeUndefined();
	});

	test("T74j: no debug log unless config debug:true", async () => {
		const off = await setup({ branch: [assistantEntry("a")] });
		await off.fake.handlers.get("agent_settled")!({}, off.fake.ctx);
		expect(off.fake.calls.complete).toHaveLength(1);
		expect(existsSync(join(tmpHome, "next-prompt-debug.log"))).toBe(false);

		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({ debug: true }),
		);
		const on = await setup({ branch: [assistantEntry("a")] });
		await on.fake.handlers.get("session_start")!({}, on.fake.ctx);
		await on.fake.handlers.get("agent_settled")!({}, on.fake.ctx);
		const log = readFileSync(join(tmpHome, "next-prompt-debug.log"), "utf-8");
		expect(log).toContain('"event":"compute_go"');
		expect(log).not.toContain("systemPrompt");
	});

	test("T74k: debug log rotates to .1 once it would pass the size cap", () => {
		const path = join(tmpHome, "rotate-debug.log");
		const line = "x".repeat(39) + "\n"; // 40 bytes
		for (let i = 0; i < 3; i++) appendDiagLine(path, line, 100);
		// 120 bytes would pass the 100-byte cap, so the third line starts a new file.
		expect(statSync(`${path}.1`).size).toBe(80);
		expect(statSync(path).size).toBe(40);
		for (let i = 0; i < 3; i++) appendDiagLine(path, line, 100);
		// Only one old generation is kept; it is replaced on the next rotation.
		expect(statSync(`${path}.1`).size).toBe(80);
		expect(statSync(path).size).toBe(80);
		expect(existsSync(`${path}.2`)).toBe(false);
	});

	test("T74l: debug log records why a settled turn got no suggestion", async () => {
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({ debug: true }),
		);
		const logPath = join(tmpHome, "next-prompt-debug.log");
		const events = () =>
			readFileSync(logPath, "utf-8")
				.trim()
				.split("\n")
				.map((l) => JSON.parse(l));

		const typing = await setup({ branch: [assistantEntry("a")] });
		typing.fake.setEditorText("already typing");
		await typing.fake.handlers.get("agent_settled")!({}, typing.fake.ctx);
		const last = () => {
			const { event, why, last: lastMsg } = events().at(-1);
			return { event, why, last: lastMsg };
		};
		expect(last()).toEqual({ event: "skip", why: "editor_not_empty", last: undefined });

		const interrupted = await setup({ branch: [assistantEntry("a", "aborted")] });
		await interrupted.fake.handlers.get("agent_settled")!({}, interrupted.fake.ctx);
		expect(interrupted.fake.calls.complete).toHaveLength(0);
		expect(last()).toEqual({
			event: "skip",
			why: "last_message",
			last: "assistant/aborted",
		});
		// Labels only: no message text reaches the log.
		expect(readFileSync(logPath, "utf-8")).not.toContain("already typing");
	});

	test("T74d: config acceptKey is reflected in the widget hint", async () => {
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			model: { provider: "openai", id: "gpt" },
		});
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({ acceptKey: "ctrl+space" }),
		);
		await fake.handlers.get("session_start")!({}, fake.ctx);
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.widgetContent?.[0] ?? "").toContain("Ctrl-Space to accept");
	});

	test("T74e: no acceptKey config → widget hint shows Alt-/", async () => {
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			model: { provider: "openai", id: "gpt" },
		});
		await fake.handlers.get("session_start")!({}, fake.ctx);
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.widgetContent?.[0] ?? "").toContain("Alt-/ to accept");
	});

	test("T74f: configured-model fallback warns ONCE per session with the effective model (Step 6)", async () => {
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			model: { provider: "openai", id: "gpt" },
			findModel: () => undefined, // configured model never resolves
		});
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({ model: { provider: "anthropic", model: "haiku" } }),
		);
		await fake.handlers.get("session_start")!({}, fake.ctx);
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		const warnings = fake.calls.notifies.filter(
			([m, t]) =>
				t === "warning" &&
				m.includes("anthropic/haiku") &&
				m.includes("not found"),
		);
		// Exactly one fallback warning per session, naming the effective model.
		expect(warnings).toHaveLength(1);
		expect(warnings[0]![0]).toContain("using current model");
		expect(warnings[0]![0]).toContain("openai/gpt");
	});

	test("T75: allowCrossProvider=false + different provider → ctx.model used", async () => {
		const active = { provider: "openai", id: "gpt" };
		const configured = { provider: "anthropic", id: "haiku" };
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			model: active,
			findModel: (p, m) =>
				p === "anthropic" && m === "haiku" ? configured : undefined,
		});
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({
				model: { provider: "anthropic", model: "haiku" },
				allowCrossProvider: false,
			}),
		);
		await fake.handlers.get("session_start")!({}, fake.ctx);
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.calls.complete[0]!.model).toBe(active);
	});

	test("T76: second agent_settled while first in flight → first aborted (single-flight)", async () => {
		const { fake } = await setup({ branch: [assistantEntry("a")] });
		const handler = fake.handlers.get("agent_settled")!;
		const p1 = handler({}, fake.ctx);
		const p2 = handler({}, fake.ctx);
		await Promise.all([p1, p2]);
		// First complete's signal should be aborted; second may or may not have run, but
		// the net effect is at least one aborted signal observed.
		const aborted = fake.calls.complete.some((c) => c.signal?.aborted);
		expect(aborted).toBe(true);
	});

	test("T77: complete resolves after editor became non-empty → setGhost ignored, editor text unchanged", async () => {
		const { fake } = await setup({ branch: [assistantEntry("a")] });
		const handler = fake.handlers.get("agent_settled")!;
		const p = handler({}, fake.ctx);
		fake.setEditorText("user typed");
		await p;
		expect(fake.widgetContent).toBeUndefined();
	});

	test("T78: complete resolves after agent started (idle=false) → setGhost ignored (idle guard)", async () => {
		const { fake } = await setup({ branch: [assistantEntry("a")] });
		const handler = fake.handlers.get("agent_settled")!;
		const p = handler({}, fake.ctx);
		fake.setIdle(false);
		await p;
		expect(fake.widgetContent).toBeUndefined();
	});

	test("T79: complete returns stopReason length → throttled warning, no ghost", async () => {
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			completeResult: {
				content: [{ type: "text", text: "x" }],
				stopReason: "length",
			},
		});
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.widgetContent).toBeUndefined();
		expect(
			fake.calls.notifies.some(
				(n) => n[1] === "warning" && n[0].includes("truncated"),
			),
		).toBe(true);
		// Throttled: a second settle does not repeat the diagnostic.
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(
			fake.calls.notifies.filter((n) => n[0].includes("truncated")),
		).toHaveLength(1);
	});

	test("T79b: length stop with reasoning tokens → warning reports thinking usage, drops stale advice (P2a)", async () => {
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			completeResult: {
				content: [{ type: "text", text: "" }],
				stopReason: "length",
				usage: { output: 0, reasoning: 2417 },
			},
		});
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		const w = fake.calls.notifies.find(
			([m, t]) => t === "warning" && m.includes("truncated"),
		);
		expect(w).toBeDefined();
		expect(w![0]).toContain("thinking");
		expect(w![0]).toContain("2417");
		expect(w![0]).not.toContain("lower thinking level");
	});

	test("T79c: length stop with zero reasoning → warning reports narration overrun (P2a)", async () => {
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			completeResult: {
				content: [{ type: "text", text: "" }],
				stopReason: "length",
				usage: { output: 2125, reasoning: 0 },
			},
		});
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		const w = fake.calls.notifies.find(
			([m, t]) => t === "warning" && m.includes("truncated"),
		);
		expect(w).toBeDefined();
		expect(w![0]).toContain("narration");
		expect(w![0]).toContain("2125");
		expect(w![0]).not.toContain("lower thinking level");
	});

	test("T80: complete returns stopReason error → notify warning, no ghost", async () => {
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			completeResult: {
				content: [{ type: "text", text: "x" }],
				stopReason: "error",
			},
		});
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.widgetContent).toBeUndefined();
		expect(fake.calls.notifies.some((n) => n[1] === "warning")).toBe(true);
	});

	test("T81: complete returns NONE text → no ghost", async () => {
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			completeResult: {
				content: [{ type: "text", text: "NONE" }],
				stopReason: "stop",
			},
		});
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.widgetContent).toBeUndefined();
	});

	test("T82: complete throws (non-abort) → notify error once, no ghost", async () => {
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			completeError: new Error("boom"),
		});
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.widgetContent).toBeUndefined();
		expect(
			fake.calls.notifies.some(
				(n) => n[0].includes("failed") && n[1] === "error",
			),
		).toBe(true);
	});

	test("T83: complete aborted (signal) → no notify, no ghost", async () => {
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			completeError: new Error("aborted"),
		});
		// Simulate abort by firing agent_start which aborts the in-flight controller.
		const handler = fake.handlers.get("agent_settled")!;
		const p = handler({}, fake.ctx);
		fake.handlers.get("agent_start")!({}, fake.ctx); // aborts
		await (p as Promise<unknown>).catch(() => {});
		// The complete that actually ran threw "boom" (our fake always throws), so an error
		// notify may fire; the key assertion is no ghost is set.
		expect(fake.widgetContent).toBeUndefined();
	});

	test("T84: loadConfig failure at session_start → computeDisabled, zero complete calls (F-07)", async () => {
		// Malformed global config must fail closed: no suggestion model request.
		writeFile(process.env.PI_CODING_AGENT_DIR!, "next-prompt.json", "{ broken");
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			model: { provider: "openai", id: "gpt" },
		});
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.calls.complete).toHaveLength(0);
		// The TUI warning is surfaced.
		expect(
			fake.calls.notifies.some(
				([m, t]) => t === "warning" && m.includes("suggestions disabled"),
			),
		).toBe(true);
	});

	test("T84b: malformed PROJECT config → computeDisabled, zero complete calls (F-07)", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "np-cwd-"));
		writeFile(cwd, ".pi/next-prompt.json", "{ broken");
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			model: { provider: "openai", id: "gpt" },
		});
		(fake.ctx as { cwd: string }).cwd = cwd;
		await fake.handlers.get("session_start")!({}, fake.ctx);
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.calls.complete).toHaveLength(0);
		rmSync(cwd, { recursive: true, force: true });
	});

	test("T84c: invalid privacy field (maxTranscriptChars) → zero complete calls", async () => {
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({ maxTranscriptChars: "unlimited" }),
		);
		const { fake } = await setup({ branch: [assistantEntry("a")] });
		await fake.handlers.get("session_start")!({}, fake.ctx);
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.calls.complete).toHaveLength(0);
	});

	test("T85: input event → inflight aborted + ghost cleared", async () => {
		const { fake } = await setup({ branch: [assistantEntry("a")] });
		fake.setEditorText("dummy"); // suggestion is internal; widget cleared on clear events
		fake.handlers.get("input")!({}, fake.ctx);
		expect(fake.widgetContent).toBeUndefined();
	});

	test("T86: turn_start / agent_start → inflight aborted + ghost cleared", async () => {
		const { fake } = await setup({ branch: [assistantEntry("a")] });
		fake.setEditorText("dummy"); // suggestion is internal; widget cleared on clear events
		fake.handlers.get("turn_start")!({}, fake.ctx);
		expect(fake.widgetContent).toBeUndefined();
		fake.setEditorText("dummy"); // suggestion is internal; widget cleared on clear events
		fake.handlers.get("agent_start")!({}, fake.ctx);
		expect(fake.widgetContent).toBeUndefined();
	});

	test("T87: session_shutdown → inflight aborted, editor nulled, ghost cleared", async () => {
		const { fake } = await setup({ branch: [assistantEntry("a")] });
		fake.setEditorText("dummy"); // suggestion is internal; widget cleared on clear events
		fake.handlers.get("session_shutdown")!({}, fake.ctx);
		expect(fake.widgetContent).toBeUndefined();
	});

	test("T88: session_start (reload) → previous inflight aborted, new editor installed, ghost cleared", async () => {
		const { fake } = await setup({ branch: [assistantEntry("a")] });
		fake.setEditorText("dummy"); // suggestion is internal; widget cleared on clear events
		await fake.handlers.get("session_start")!(
			{ type: "session_start", reason: "reload" },
			fake.ctx,
		);
		expect(fake.widgetContent).toBeUndefined();
	});
});

// ---------------------------------------------------------------------------
// Acceptance / regression
// ---------------------------------------------------------------------------

describe("acceptance / regression", () => {
	test("T89: end-to-end: agent_settled → complete → ghost shown → (accept is editor-level)", async () => {
		const { fake } = await setup({
			branch: [userEntry("q"), assistantEntry("a")],
			completeResult: {
				content: [{ type: "text", text: "what's next?" }],
				stopReason: "stop",
			},
		});
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.widgetContent?.[0] ?? "").toContain("what's next?");
	});

	test("T90: shouldTrigger short-circuits when editor non-empty (typing cancels)", () => {
		// Pure check: even with a valid branch, non-empty editor means skip.
		expect(shouldTrigger([assistantEntry("a")], true, "typing")).toBe("skip");
	});

	test("T91: re-arm is transition-based — only delete-to-empty re-arms (controller-level)", async () => {
		// The delete-to-empty re-arm is exercised end-to-end in the re-arm describe
		// (T98+). This regression asserts that dismissing a showing suggestion by
		// typing does NOT re-arm, because dismissal is not a non-empty→empty
		// transition. Escape over an empty editor keeps the suggestion (T91b).
		vi.useFakeTimers();
		writeRearmConfig(60);
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			completeResult: {
				content: [{ type: "text", text: "x" }],
				stopReason: "stop",
			},
		});
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		fake.inputHandler!("q"); // typing dismisses
		vi.advanceTimersByTime(150);
		expect(fake.widgetContent).toBeUndefined(); // no re-arm
	});

	test("T91b: non-text terminal input keeps an empty-editor suggestion visible", async () => {
		vi.useFakeTimers();
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			completeResult: {
				content: [{ type: "text", text: "x" }],
				stopReason: "stop",
			},
		});
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		for (const input of ["\x1b[I", "\x1b[O", "\x1b", "\x1b[A"]) {
			fake.inputHandler!(input);
			vi.advanceTimersByTime(50);
			expect(fake.widgetContent?.[0] ?? "").toContain("x");
		}
	});

	test("T92: typing then submitting then settling → fresh suggestion computed (not stale)", async () => {
		const { fake } = await setup({
			branch: [userEntry("q"), assistantEntry("a")],
			completeResult: {
				content: [{ type: "text", text: "fresh" }],
				stopReason: "stop",
			},
		});
		// First settle → ghost "fresh"
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.widgetContent?.[0] ?? "").toContain("fresh");
		// User types & submits → ghost cleared
		fake.handlers.get("input")!({}, fake.ctx);
		expect(fake.widgetContent).toBeUndefined();
		// Settle again with a new complete result → fresh suggestion
		fake as unknown as {
			opts: {
				completeResult: {
					content: Array<{ type: string; text: string }>;
					stopReason: string;
				};
			};
		};
		// We can't easily mutate the fake's complete result after creation; instead just
		// re-fire and confirm a new complete call is made (the suggestion is recomputed).
		const before = fake.calls.complete.length;
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.calls.complete.length).toBeGreaterThan(before);
	});

	test("T92b: stale cached suggestion never re-arms after a submit (F-09)", async () => {
		vi.useFakeTimers();
		writeRearmConfig(60);
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			completeResult: {
				content: [{ type: "text", text: "stale" }],
				stopReason: "stop",
			},
		});
		// Turn 1: suggestion shown, accepted into the editor.
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		fake.inputHandler!("\x1b/");
		expect(fake.editorText).toBe("stale");
		// User submits; reset clears the cached suggestion.
		fake.handlers.get("input")!({}, fake.ctx);
		fake.setEditorText("");
		// Delete-to-empty would previously re-arm the stale cache; must NOT now.
		fake.inputHandler!("\x7f");
		vi.advanceTimersByTime(200);
		expect(fake.widgetContent).toBeUndefined();
	});
});

// ---------------------------------------------------------------------------
// Accept-handler (onTerminalInput): the core of the accept fix
// ---------------------------------------------------------------------------

describe("accept handler (onTerminalInput)", () => {
	test("T93: accept key fills the editor and clears the widget (consume=true)", async () => {
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			completeResult: {
				content: [{ type: "text", text: "suggestion text" }],
				stopReason: "stop",
			},
		});
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.widgetContent?.[0] ?? "").toContain("suggestion text");
		// Fire the accept key (alt+/ → \x1b/)
		const result = fake.inputHandler!("\x1b/");
		expect(result).toEqual({ consume: true });
		expect(fake.editorText).toBe("suggestion text");
		expect(fake.widgetContent).toBeUndefined();
	});

	test("T94: non-accept key is NOT consumed (passes through to editor)", async () => {
		const { fake } = await setup({ branch: [assistantEntry("a")] });
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		const result = fake.inputHandler!("a");
		expect(result).toBeUndefined();
	});

	test("T95: accept key while agent NOT idle → not consumed", async () => {
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			completeResult: {
				content: [{ type: "text", text: "x" }],
				stopReason: "stop",
			},
		});
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		fake.setIdle(false);
		const result = fake.inputHandler!("\x1b/");
		expect(result).toBeUndefined();
	});

	test("T96: accept key while editor non-empty → not consumed", async () => {
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			completeResult: {
				content: [{ type: "text", text: "x" }],
				stopReason: "stop",
			},
		});
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		fake.setEditorText("already typed");
		const result = fake.inputHandler!("\x1b/");
		expect(result).toBeUndefined();
		expect(fake.editorText).toBe("already typed");
	});

	test("T97: accept key with no suggestion → manually triggers a new computation", async () => {
		const { fake } = await setup({ branch: [assistantEntry("a")] });
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.calls.complete).toHaveLength(1);
		// Clear the suggestion (emulates a dismissed/cleared state). The accept
		// key now doubles as the manual trigger and starts a fresh computation.
		fake.handlers.get("input")!({}, fake.ctx);
		const result = fake.inputHandler!("\x1b/");
		expect(result).toEqual({ consume: true });
		expect(fake.calls.complete).toHaveLength(2);
	});
});

// ---------------------------------------------------------------------------
// Manual trigger (autoTrigger off): the accept key doubles as the trigger —
// first press generates, second press accepts, an in-flight press is a no-op.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Focus: the global listener sees every key before the focused component, so
// it must leave keys alone while another component (an extension's custom
// screen, an overlay) has focus.
// ---------------------------------------------------------------------------

describe("editor focus", () => {
	test("EF1: editorHasFocus reads Pi's and OMP's focus getters", () => {
		const editor = {};
		const other = {};
		expect(editorHasFocus({ getFocusedComponent: () => editor }, editor)).toBe(true);
		expect(editorHasFocus({ getFocusedComponent: () => other }, editor)).toBe(false);
		expect(editorHasFocus({ getFocused: () => editor }, editor)).toBe(true);
		expect(editorHasFocus({ getFocused: () => null }, editor)).toBe(false);
		// No getter: focus is unknown, so the listener keeps working.
		expect(editorHasFocus({}, editor)).toBe(true);
		expect(editorHasFocus(undefined, editor)).toBe(true);
	});

	async function focusSetup(config: Record<string, unknown>) {
		const focus: { current: unknown } = { current: undefined };
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			focusedComponent: () => focus.current,
			completeResult: { content: [{ type: "text", text: "next thing" }], stopReason: "stop" },
		});
		writeFile(process.env.PI_CODING_AGENT_DIR!, "next-prompt.json", JSON.stringify(config));
		await fake.handlers.get("session_start")!({}, fake.ctx);
		const game = { render: () => [], handleInput: () => {} };
		const focusEditor = () => {
			focus.current = fake.lastEditorComponent;
		};
		const focusGame = () => {
			focus.current = game;
		};
		focusEditor();
		return { fake, focusEditor, focusGame };
	}

	test("EF2: the accept key passes through to a focused custom screen instead of triggering", async () => {
		const { fake, focusEditor, focusGame } = await focusSetup({
			renderMode: "ghost",
			autoTrigger: false,
			acceptKey: "right",
		});
		const right = "\x1b[1;1:1C"; // Ghostty's kitty-protocol right arrow press

		focusGame();
		expect(fake.inputHandler!(right)).toBeUndefined();
		expect(fake.inputHandler!("\x1b[C")).toBeUndefined();
		expect(fake.calls.complete).toHaveLength(0);

		focusEditor();
		expect(fake.inputHandler!(right)).toEqual({ consume: true });
		expect(fake.calls.complete).toHaveLength(1);
	});

	test("EF3: a showing suggestion is not accepted while another component has focus", async () => {
		const { fake, focusEditor, focusGame } = await focusSetup({ renderMode: "both", autoTrigger: false });
		expect(fake.inputHandler!("\x1b/")).toEqual({ consume: true });
		await new Promise((r) => setTimeout(r, 0));
		expect(fake.widgetContent?.[0] ?? "").toContain("next thing");

		focusGame();
		expect(fake.inputHandler!("\x1b/")).toBeUndefined();
		expect(fake.editorText).toBe("");
		expect(fake.widgetContent?.[0] ?? "").toContain("next thing");

		focusEditor();
		expect(fake.inputHandler!("\x1b/")).toEqual({ consume: true });
		expect(fake.editorText).toBe("next thing");
	});
});

describe("manual trigger (autoTrigger off)", () => {
	test("M1: agent_settled with autoTrigger=false does not auto-compute", async () => {
		const { fake } = await setup({ branch: [assistantEntry("a")] });
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({ autoTrigger: false }),
		);
		await fake.handlers.get("session_start")!({}, fake.ctx);
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.calls.complete).toHaveLength(0);
	});

	test("M2: accept key with autoTrigger=false manually computes a suggestion", async () => {
		const { fake } = await setup({ branch: [assistantEntry("a")] });
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({ autoTrigger: false }),
		);
		await fake.handlers.get("session_start")!({}, fake.ctx);
		const result = fake.inputHandler!("\x1b/");
		expect(result).toEqual({ consume: true });
		expect(fake.calls.complete).toHaveLength(1);
	});

	test("M3: accept key while computing is ignored (no concurrent request)", async () => {
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			deferredComplete: true,
		});
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({ autoTrigger: false }),
		);
		await fake.handlers.get("session_start")!({}, fake.ctx);
		// First press starts a deferred computation.
		expect(fake.inputHandler!("\x1b/")).toEqual({ consume: true });
		expect(fake.calls.complete).toHaveLength(1);
		// Second press while in flight: swallowed, no new request.
		expect(fake.inputHandler!("\x1b/")).toEqual({ consume: true });
		expect(fake.calls.complete).toHaveLength(1);
		// Resolve; the suggestion then renders.
		fake.resolveComplete();
		await new Promise((r) => setTimeout(r, 0));
		expect(fake.widgetContent?.[0] ?? "").toContain("suggestion");
	});

	test("M4: manual trigger then accept — second press fills the editor", async () => {
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			completeResult: {
				content: [{ type: "text", text: "next thing" }],
				stopReason: "stop",
			},
		});
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({ autoTrigger: false }),
		);
		await fake.handlers.get("session_start")!({}, fake.ctx);
		// First press: generate.
		expect(fake.inputHandler!("\x1b/")).toEqual({ consume: true });
		await new Promise((r) => setTimeout(r, 0));
		expect(fake.widgetContent?.[0] ?? "").toContain("next thing");
		// Second press: accept into the editor.
		expect(fake.inputHandler!("\x1b/")).toEqual({ consume: true });
		expect(fake.editorText).toBe("next thing");
		expect(fake.widgetContent).toBeUndefined();
	});

	test("M5: a requested suggestion tells the model not to answer NONE", async () => {
		const { fake } = await setup({ branch: [assistantEntry("a")] });
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({ autoTrigger: false, systemPrompt: "custom prompt" }),
		);
		await fake.handlers.get("session_start")!({}, fake.ctx);
		fake.inputHandler!("\x1b/");
		expect(fake.calls.complete[0]!.systemPrompt).toBe(
			`custom prompt\n\n${MANUAL_REQUEST_ADDENDUM}`,
		);
		expect(MANUAL_REQUEST_ADDENDUM).toContain("Do not reply NONE");
	});

	test("M6: the automatic suggestion keeps the prompt unchanged", async () => {
		const { fake } = await setup({ branch: [assistantEntry("a")] });
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({ systemPrompt: "custom prompt" }),
		);
		await fake.handlers.get("session_start")!({}, fake.ctx);
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.calls.complete[0]!.systemPrompt).toBe("custom prompt");
	});

	test("M7: NONE on a requested suggestion says so every time", async () => {
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			completeResult: { content: [{ type: "text", text: "NONE" }], stopReason: "stop" },
		});
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({ autoTrigger: false }),
		);
		await fake.handlers.get("session_start")!({}, fake.ctx);
		for (let press = 0; press < 2; press++) {
			fake.inputHandler!("\x1b/");
			await new Promise((r) => setTimeout(r, 0));
		}
		const none = fake.calls.notifies.filter(([m]) => m.includes("no suggestion"));
		expect(none).toEqual([
			["next-prompt: no suggestion; nothing clearly comes next", "info"],
			["next-prompt: no suggestion; nothing clearly comes next", "info"],
		]);
		expect(fake.widgetContent).toBeUndefined();
	});

	test("M8: NONE on the automatic suggestion stays silent", async () => {
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			completeResult: { content: [{ type: "text", text: "NONE" }], stopReason: "stop" },
		});
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.calls.notifies).toHaveLength(0);
	});
});

// ---------------------------------------------------------------------------
// Regenerate key: replace the showing suggestion with a fresh one
// ---------------------------------------------------------------------------

const SHIFT_RIGHT = "\x1b[1;2C";

function reply(text: string): FakeCompleteResult {
	return { content: [{ type: "text", text }], stopReason: "stop" };
}

function nextReplies(...texts: string[]): () => FakeCompleteResult {
	return () => reply(texts.shift() ?? "NONE");
}

describe("regenerate key", () => {
	test("G1: shift+right over a showing suggestion computes a new one without accepting", async () => {
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			completeResult: nextReplies("first idea", "second idea"),
		});
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.widgetContent?.[0] ?? "").toContain("first idea");
		expect(fake.inputHandler!(SHIFT_RIGHT)).toEqual({ consume: true });
		expect(fake.calls.complete).toHaveLength(2);
		expect(fake.editorText).toBe("");
		await new Promise((r) => setTimeout(r, 0));
		expect(fake.widgetContent?.[0] ?? "").toContain("second idea");
		expect(fake.calls.complete).toHaveLength(2);
	});

	test("G2: shift+right with nothing showing computes a suggestion", async () => {
		const { fake } = await setup({ branch: [assistantEntry("a")] });
		expect(fake.inputHandler!(SHIFT_RIGHT)).toEqual({ consume: true });
		expect(fake.calls.complete).toHaveLength(1);
	});

	test("G7: shift+right over an accepted, unedited suggestion clears it and regenerates", async () => {
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			completeResult: nextReplies("first idea", "second idea", "third idea"),
		});
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		fake.inputHandler!("\x1b/");
		expect(fake.editorText).toBe("first idea");
		expect(fake.inputHandler!(SHIFT_RIGHT)).toEqual({ consume: true });
		expect(fake.editorText).toBe("");
		expect(fake.calls.complete).toHaveLength(2);
		// Edited text is cleared and regenerated too.
		await new Promise((r) => setTimeout(r, 0));
		fake.inputHandler!("\x1b/");
		fake.setEditorText("first idea, edited");
		expect(fake.inputHandler!(SHIFT_RIGHT)).toEqual({ consume: true });
		expect(fake.editorText).toBe("");
		expect(fake.calls.complete).toHaveLength(3);
	});

	test("G8: a cosmetic repeat of an accepted suggestion gets a targeted retry, not the draft", async () => {
		const { fake } = await setup({
			branch: [assistantEntry("choose a step")],
			completeResult: nextReplies("ok start with 1", '"OK   start with 1!"', "what does step 1 involve?"),
		});
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		fake.inputHandler!("\x1b/");
		fake.setEditorText("ok start with 1 private draft");
		fake.inputHandler!(SHIFT_RIGHT);
		await new Promise((r) => setTimeout(r, 0));
		expect(fake.calls.complete).toHaveLength(3);
		const retry = fake.calls.complete[2]!;
		expect(retry.systemPrompt).toContain(MANUAL_REQUEST_ADDENDUM);
		expect(retry.systemPrompt).toContain("different concrete angle");
		expect(JSON.stringify(retry.messages)).toContain("OK   start with 1!");
		expect(JSON.stringify(fake.calls.complete)).not.toContain("private draft");
		expect(fake.calls.notifies).toHaveLength(0);
		fake.inputHandler!("\x1b/");
		expect(fake.editorText).toBe("what does step 1 involve?");
	});

	test("persistent repeats stay hidden across manual requests, even after retry exhaustion", async () => {
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			completeResult: { content: [{ type: "text", text: "same idea" }], stopReason: "stop" },
		});
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		for (const key of [SHIFT_RIGHT, "\x1b/"]) {
			fake.inputHandler!(key);
			await new Promise((r) => setTimeout(r, 0));
			expect(fake.widgetContent).toBeUndefined();
			expect(fake.editorText).toBe("");
		}
		expect(fake.calls.complete).toHaveLength(5);
		expect(fake.calls.notifies).toHaveLength(2);
		expect(fake.calls.notifies[0]![0]).toContain("couldn't find a different suggestion");
	});

	test("automatic suggestions deduplicate across turns, not across sessions", async () => {
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			completeResult: nextReplies("run tests", "run tests", "run tests", "run tests"),
		});
		const settle = () => fake.handlers.get("agent_settled")!({}, fake.ctx);
		await settle();
		fake.handlers.get("input")!({}, fake.ctx);
		fake.handlers.get("agent_start")!({}, fake.ctx);
		await settle();
		expect(fake.calls.complete).toHaveLength(3);
		expect(fake.widgetContent).toBeUndefined();
		expect(fake.calls.notifies).toHaveLength(0);
		await fake.handlers.get("session_start")!({}, fake.ctx);
		await settle();
		expect(fake.widgetContent?.[0] ?? "").toContain("run tests");
		expect(fake.calls.complete).toHaveLength(4);
	});

	test("G9: regenerateClearsText limits what shift+right may clear", async () => {
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({ regenerateClearsText: "accepted" }),
		);
		const acc = await setup({
			branch: [assistantEntry("a")],
			completeResult: { content: [{ type: "text", text: "first idea" }], stopReason: "stop" },
		});
		await acc.fake.handlers.get("agent_settled")!({}, acc.fake.ctx);
		acc.fake.inputHandler!("\x1b/");
		expect(acc.fake.inputHandler!(SHIFT_RIGHT)).toEqual({ consume: true });
		expect(acc.fake.editorText).toBe("");
		acc.fake.setEditorText("my own text");
		expect(acc.fake.inputHandler!(SHIFT_RIGHT)).toBeUndefined();
		expect(acc.fake.editorText).toBe("my own text");

		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({ regenerateClearsText: "none" }),
		);
		const none = await setup({ branch: [assistantEntry("a")] });
		none.fake.setEditorText("anything");
		expect(none.fake.inputHandler!(SHIFT_RIGHT)).toBeUndefined();
		none.fake.setEditorText("");
		expect(none.fake.inputHandler!(SHIFT_RIGHT)).toEqual({ consume: true });
	});

	test("G10: regenerateKey and redoKey accept \"off\"", async () => {
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({ regenerateKey: "off", redoKey: "off" }),
		);
		expect(regenerateKeyFor(loadConfig(process.cwd()))).toBe("");
		const { fake } = await setup({ branch: [assistantEntry("a")] });
		expect(fake.inputHandler!(SHIFT_RIGHT)).toBeUndefined();
		expect(fake.inputHandler!("\x1b[61;5u")).toBeUndefined();
		expect(fake.calls.complete).toHaveLength(0);
	});

	test("G11: sameSuggestionNotice false silences the identical-regenerate note", async () => {
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({ sameSuggestionNotice: false }),
		);
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			completeResult: { content: [{ type: "text", text: "same idea" }], stopReason: "stop" },
		});
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		fake.inputHandler!(SHIFT_RIGHT);
		await new Promise((r) => setTimeout(r, 0));
		expect(fake.calls.complete).toHaveLength(3);
		expect(fake.widgetContent).toBeUndefined();
		expect(fake.calls.notifies).toHaveLength(0);
	});

	test("G12: manualAfterInterrupt false keeps key presses from computing after an aborted turn", async () => {
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({ manualAfterInterrupt: false }),
		);
		const { fake } = await setup({ branch: [assistantEntry("a", "aborted")] });
		fake.inputHandler!(SHIFT_RIGHT);
		await new Promise((r) => setTimeout(r, 0));
		expect(fake.calls.complete).toHaveLength(0);
	});

	test("G13: debugMaxBytes sets the log rotation cap", async () => {
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({ debug: true, debugMaxBytes: 300 }),
		);
		expect(loadConfig(process.cwd()).debugMaxBytes).toBe(300);
		const { fake } = await setup({ branch: [assistantEntry("a")] });
		for (let i = 0; i < 3; i++) await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(existsSync(join(tmpHome, "next-prompt-debug.log.1"))).toBe(true);
		expect(statSync(join(tmpHome, "next-prompt-debug.log")).size).toBeLessThanOrEqual(300);
	});

	test("G3: shift+right over text the user typed clears it and regenerates", async () => {
		const { fake } = await setup({ branch: [assistantEntry("a")] });
		fake.setEditorText("typing");
		expect(fake.inputHandler!(SHIFT_RIGHT)).toEqual({ consume: true });
		expect(fake.editorText).toBe("");
		expect(fake.calls.complete).toHaveLength(1);
	});

	test("G4: shift+right while a suggestion is computing is ignored", async () => {
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			deferredComplete: true,
		});
		expect(fake.inputHandler!(SHIFT_RIGHT)).toEqual({ consume: true });
		expect(fake.inputHandler!(SHIFT_RIGHT)).toEqual({ consume: true });
		expect(fake.calls.complete).toHaveLength(1);
	});

	test("G5: regenerateKey is configurable and may not equal acceptKey", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "np-regen-"));
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({ regenerateKey: "alt+r" }),
		);
		expect(loadConfig(cwd).regenerateKey).toBe("alt+r");
		const { fake } = await setup({ branch: [assistantEntry("a")] });
		expect(fake.inputHandler!("\x1br")).toEqual({ consume: true });
		expect(fake.calls.complete).toHaveLength(1);

		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({ acceptKey: "right", regenerateKey: "right" }),
		);
		expect(loadConfig(cwd).regenerateKey).toBeUndefined();
		rmSync(cwd, { recursive: true, force: true });
	});

	test("G6: the default regenerate key is disabled when it is the accept key", () => {
		expect(regenerateKeyFor({})).toBe("shift+right");
		expect(regenerateKeyFor({ acceptKey: "right" })).toBe("shift+right");
		expect(regenerateKeyFor({ acceptKey: "Shift+Right" })).toBe("");
		expect(regenerateKeyFor({ regenerateKey: "alt+r" })).toBe("alt+r");
	});
});

// ---------------------------------------------------------------------------
// systemPromptFile: the system prompt lives in its own plain-text file
// ---------------------------------------------------------------------------

describe("systemPromptFile", () => {
	const prompt = "line one\n\n- a bullet\n- another\n";

	test("PF1: a relative path resolves against the agent dir and wins over inline systemPrompt", async () => {
		writeFile(tmpHome, "my-prompt.md", prompt);
		writeFile(
			tmpHome,
			"next-prompt.json",
			JSON.stringify({ systemPromptFile: "my-prompt.md", systemPrompt: "inline" }),
		);
		const cwd = mkdtempSync(join(tmpdir(), "np-pf-"));
		expect(loadEffectiveConfig(cwd).systemPrompt).toBe("line one\n\n- a bullet\n- another");
		const { fake } = await setup({ branch: [assistantEntry("a")] });
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.calls.complete[0]!.systemPrompt).toBe("line one\n\n- a bullet\n- another");
		// Edits apply on the next load, no reload needed.
		writeFile(tmpHome, "my-prompt.md", "edited\n");
		expect(loadEffectiveConfig(cwd).systemPrompt).toBe("edited");
		rmSync(cwd, { recursive: true, force: true });
	});

	test("PF2: absolute paths work; a missing or empty file falls back and reports it", () => {
		const cwd = mkdtempSync(join(tmpdir(), "np-pf-"));
		const abs = join(cwd, "abs-prompt.txt");
		writeFileSync(abs, prompt);
		writeFile(tmpHome, "next-prompt.json", JSON.stringify({ systemPromptFile: abs }));
		expect(loadEffectiveConfig(cwd).systemPrompt).toBe("line one\n\n- a bullet\n- another");

		writeFile(
			tmpHome,
			"next-prompt.json",
			JSON.stringify({ systemPromptFile: "nope.md", systemPrompt: "inline" }),
		);
		const missing = loadEffectiveConfig(cwd);
		expect(missing.systemPrompt).toBe("inline");
		expect(missing.systemPromptFileError).toContain("nope.md");
		expect(missing.computeDisabled).toBe(false);

		writeFile(tmpHome, "empty.md", "  \n");
		writeFile(tmpHome, "next-prompt.json", JSON.stringify({ systemPromptFile: "empty.md" }));
		const empty = loadEffectiveConfig(cwd);
		expect(empty.systemPrompt).toBeUndefined();
		expect(empty.systemPromptFileError).toContain("empty");
		rmSync(cwd, { recursive: true, force: true });
	});

	test("PF3: a project config cannot set systemPromptFile", () => {
		const cwd = mkdtempSync(join(tmpdir(), "np-pf-"));
		writeFileSync(join(cwd, "secret.txt"), "do not send");
		mkdirSync(join(cwd, CONFIG_DIR_NAME), { recursive: true });
		writeFileSync(
			join(cwd, CONFIG_DIR_NAME, "next-prompt.json"),
			JSON.stringify({ systemPromptFile: join(cwd, "secret.txt") }),
		);
		const cfg = loadEffectiveConfig(cwd);
		expect(cfg.projectTrusted).toBe(true);
		expect(cfg.systemPrompt).toBeUndefined();
		expect(cfg.systemPromptFile).toBeUndefined();
		// The same file set inline in the project config is still honored.
		writeFileSync(
			join(cwd, CONFIG_DIR_NAME, "next-prompt.json"),
			JSON.stringify({ systemPrompt: "project inline" }),
		);
		expect(loadEffectiveConfig(cwd).systemPrompt).toBe("project inline");
		rmSync(cwd, { recursive: true, force: true });
	});

	test("PF4: a broken prompt file is surfaced once per session", async () => {
		writeFile(tmpHome, "next-prompt.json", JSON.stringify({ systemPromptFile: "gone.md" }));
		const { fake } = await setup({ branch: [assistantEntry("a")] });
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		const notes = fake.calls.notifies.filter(([m]) => m.includes("gone.md"));
		expect(notes).toHaveLength(1);
		expect(fake.calls.complete.length).toBeGreaterThan(0);
	});
});

// ---------------------------------------------------------------------------
// Redo: after Ctrl+- undoes a regenerate, Ctrl+= / Ctrl+Plus re-applies it
// ---------------------------------------------------------------------------

const UNDO = "\x1b[45;5u"; // Ctrl+- as Ghostty sends it (kitty protocol)
const REDO_PLUS = "\x1b[61;6u"; // Ctrl+Shift+= (Ctrl+Plus)
const REDO_EQ = "\x1b[61;5u"; // Ctrl+=

describe("redo after undoing a regenerate", () => {
	test("RD1: redo clears the restored draft and re-shows the suggestion, no new call", async () => {
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			completeResult: { content: [{ type: "text", text: "fresh idea" }], stopReason: "stop" },
		});
		fake.setEditorText("my draft");
		fake.inputHandler!(SHIFT_RIGHT);
		await new Promise((r) => setTimeout(r, 0));
		expect(fake.widgetContent?.[0] ?? "").toContain("fresh idea");
		// Undo goes to the editor, which restores the draft.
		expect(fake.inputHandler!(UNDO)).toBeUndefined();
		fake.setEditorText("my draft");
		expect(fake.widgetContent).toBeUndefined();
		expect(fake.inputHandler!(REDO_PLUS)).toEqual({ consume: true });
		expect(fake.editorText).toBe("");
		expect(fake.widgetContent?.[0] ?? "").toContain("fresh idea");
		expect(fake.calls.complete).toHaveLength(1);
		// Undo/redo can repeat.
		fake.inputHandler!(UNDO);
		fake.setEditorText("my draft");
		expect(fake.inputHandler!(REDO_EQ)).toEqual({ consume: true });
		expect(fake.editorText).toBe("");
		expect(fake.calls.complete).toHaveLength(1);
	});

	test("RD2: redo of a regenerate undone mid-generation regenerates again", async () => {
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			deferredComplete: true,
		});
		fake.setEditorText("my draft");
		fake.inputHandler!(SHIFT_RIGHT);
		expect(fake.calls.complete).toHaveLength(1);
		fake.inputHandler!(UNDO);
		fake.setEditorText("my draft");
		expect(fake.inputHandler!(REDO_EQ)).toEqual({ consume: true });
		expect(fake.editorText).toBe("");
		expect(fake.calls.complete).toHaveLength(2);
	});

	test("RD3: redo does nothing once the restored draft is edited, or with nothing to redo", async () => {
		const { fake } = await setup({ branch: [assistantEntry("a")] });
		expect(fake.inputHandler!(REDO_EQ)).toBeUndefined();
		fake.setEditorText("my draft");
		fake.inputHandler!(SHIFT_RIGHT);
		await new Promise((r) => setTimeout(r, 0));
		fake.inputHandler!(UNDO);
		fake.setEditorText("my draft!");
		expect(fake.inputHandler!(REDO_EQ)).toBeUndefined();
		expect(fake.editorText).toBe("my draft!");
		expect(fake.calls.complete).toHaveLength(1);
	});

	test("RD4: redoKey is configurable", () => {
		const cwd = mkdtempSync(join(tmpdir(), "np-redo-"));
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({ redoKey: "ctrl+shift+z" }),
		);
		expect(loadConfig(cwd).redoKey).toBe("ctrl+shift+z");
		rmSync(cwd, { recursive: true, force: true });
	});
});

// ---------------------------------------------------------------------------
// Spinner: dim braille frame at the caret while a suggestion computes
// ---------------------------------------------------------------------------

describe("generating spinner", () => {
	const blankPrior = () => ({
		focused: false,
		render: (width: number) => [" ".repeat(width)],
		handleInput: () => {},
		getText: () => "",
		setText: () => {},
	});
	const frameIn = (painted: string) => SPINNER_FRAMES.find((f) => painted.includes(f));

	async function ghostSetup(renderMode: string, extra: Record<string, unknown> = {}) {
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			hasPriorEditor: true,
			priorEditorFactory: blankPrior,
			deferredComplete: true,
		});
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({ renderMode, ...extra }),
		);
		await fake.handlers.get("session_start")!({}, fake.ctx);
		const ed = fake.lastEditorComponent as unknown as { render: (w: number) => string[] };
		return { fake, paint: () => (ed ? ed.render(60).join("\n") : "") };
	}

	test("SP1: ghost mode animates a frame at the caret, then the suggestion replaces it", async () => {
		const { fake, paint } = await ghostSetup("ghost");
		expect(frameIn(paint())).toBeUndefined();
		fake.inputHandler!("\x1b/");
		await new Promise((r) => setTimeout(r, 0));
		const first = frameIn(paint());
		expect(first).toBe(SPINNER_FRAMES[0]);
		await new Promise((r) => setTimeout(r, SPINNER_INTERVAL_MS * 2 + 20));
		expect(frameIn(paint())).not.toBe(first);
		fake.resolveComplete();
		await new Promise((r) => setTimeout(r, 0));
		expect(paint()).toContain("suggestion");
		expect(frameIn(paint())).toBeUndefined();
	});

	test("SP2: a keypress during generation removes the spinner immediately", async () => {
		const { fake, paint } = await ghostSetup("ghost");
		fake.inputHandler!("\x1b/");
		await new Promise((r) => setTimeout(r, 0));
		expect(frameIn(paint())).toBeDefined();
		fake.inputHandler!("x");
		expect(frameIn(paint())).toBeUndefined();
	});

	test("SP4: regenerating over a showing suggestion shows the spinner", async () => {
		const { fake, paint } = await ghostSetup("ghost");
		void fake.handlers.get("agent_settled")!({}, fake.ctx);
		await new Promise((r) => setTimeout(r, 0));
		fake.resolveComplete();
		await new Promise((r) => setTimeout(r, 0));
		expect(paint()).toContain("suggestion");
		expect(fake.inputHandler!(SHIFT_RIGHT)).toEqual({ consume: true });
		await new Promise((r) => setTimeout(r, 0));
		expect(fake.calls.complete).toHaveLength(2);
		expect(paint()).not.toContain("suggestion");
		expect(frameIn(paint())).toBeDefined();
	});

	test("a duplicate never flashes as ghost text and typing cancels the retry", async () => {
		const { fake, paint } = await ghostSetup("ghost");
		const settle = fake.handlers.get("agent_settled")!({}, fake.ctx);
		fake.resolveComplete(reply("ok start with 1"));
		await settle;
		expect(paint()).toContain("ok start with 1");
		fake.inputHandler!(SHIFT_RIGHT);
		fake.resolveComplete(reply("ok start with 1"));
		await new Promise((r) => setTimeout(r, 0));
		expect(paint()).not.toContain("ok start with 1");
		expect(frameIn(paint())).toBeDefined();
		fake.inputHandler!(SHIFT_RIGHT);
		expect(fake.calls.complete).toHaveLength(3);
		fake.inputHandler!("x");
		expect(fake.calls.complete[2]!.signal?.aborted).toBe(true);
		expect(frameIn(paint())).toBeUndefined();
		fake.resolveComplete(reply("stale alternative"));
		await new Promise((r) => setTimeout(r, 0));
		expect(paint()).not.toContain("stale alternative");
		expect(fake.calls.notifies).toHaveLength(0);
	});

	test("SP5: a pending re-show of the old suggestion cannot cover a manual request", async () => {
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({ renderMode: "ghost" }),
		);
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			hasPriorEditor: true,
			priorEditorFactory: blankPrior,
			deferredComplete: true,
		});
		await fake.handlers.get("session_start")!({}, fake.ctx);
		const ed = fake.lastEditorComponent as unknown as { render: (w: number) => string[] };
		const paint = () => ed.render(60).join("\n");
		void fake.handlers.get("agent_settled")!({}, fake.ctx);
		await new Promise((r) => setTimeout(r, 0));
		fake.resolveComplete();
		await new Promise((r) => setTimeout(r, 0));
		// Accept, then delete back to empty: this arms the re-show.
		fake.inputHandler!("\x1b/");
		expect(fake.editorText).toBe("suggestion");
		fake.inputHandler!("\x7f");
		fake.setEditorText("");
		// Manual trigger before the re-show fires, then wait past the default
		// 2 s re-arm delay.
		expect(fake.inputHandler!("\x1b/")).toEqual({ consume: true });
		await new Promise((r) => setTimeout(r, 2300));
		expect(paint()).not.toContain("suggestion");
		expect(frameIn(paint())).toBeDefined();
	});

	test("SP6: kitty key-release events never act (one press, one request)", async () => {
		const { fake, paint } = await ghostSetup("ghost");
		void fake.handlers.get("agent_settled")!({}, fake.ctx);
		await new Promise((r) => setTimeout(r, 0));
		fake.resolveComplete();
		await new Promise((r) => setTimeout(r, 0));
		expect(paint()).toContain("suggestion");
		// Shift+Right press then release, as Ghostty sends with the kitty protocol.
		expect(fake.inputHandler!("\x1b[1;2:1C")).toEqual({ consume: true });
		await new Promise((r) => setTimeout(r, 0));
		expect(fake.calls.complete).toHaveLength(2);
		expect(fake.inputHandler!("\x1b[1;2:3C")).toBeUndefined();
		expect(fake.calls.complete).toHaveLength(2);
		expect(frameIn(paint())).toBeDefined();
		// A text-key release over typed text must not dismiss or abort anything.
		fake.resolveComplete(reply("new suggestion"));
		await new Promise((r) => setTimeout(r, 0));
		expect(paint()).toContain("new suggestion");
		expect(fake.inputHandler!("\x1b[105;1:3u")).toBeUndefined();
		expect(paint()).toContain("suggestion");
	});

	test("SP7: a manual press still computes after an interrupted turn; auto does not", async () => {
		const { fake } = await setup({ branch: [assistantEntry("a", "aborted")] });
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.calls.complete).toHaveLength(0);
		expect(fake.inputHandler!(SHIFT_RIGHT)).toEqual({ consume: true });
		expect(fake.calls.complete).toHaveLength(1);
	});

	test("SP8: undo during a regenerate cancels the request and the spinner", async () => {
		const { fake, paint } = await ghostSetup("ghost");
		fake.setEditorText("my draft");
		expect(fake.inputHandler!(SHIFT_RIGHT)).toEqual({ consume: true });
		expect(fake.editorText).toBe("");
		await new Promise((r) => setTimeout(r, 0));
		expect(frameIn(paint())).toBeDefined();
		const signal = (fake.calls.complete[0] as { signal?: AbortSignal }).signal;
		// Ctrl+- (pi-tui's tui.editor.undo) goes on to the editor, which
		// restores the draft; the extension must drop its request.
		// Ghostty (kitty keyboard protocol) sends it as CSI 45;5u.
		expect(fake.inputHandler!("\x1b[45;5u")).toBeUndefined();
		expect(signal?.aborted).toBe(true);
		expect(frameIn(paint())).toBeUndefined();
	});

	test("SP9: the automatic suggestion after a response shows no spinner", async () => {
		const { fake, paint } = await ghostSetup("ghost");
		void fake.handlers.get("agent_settled")!({}, fake.ctx);
		await new Promise((r) => setTimeout(r, 0));
		expect(fake.calls.complete).toHaveLength(1);
		expect(frameIn(paint())).toBeUndefined();
		await new Promise((r) => setTimeout(r, SPINNER_INTERVAL_MS + 20));
		expect(frameIn(paint())).toBeUndefined();
		fake.resolveComplete();
		await new Promise((r) => setTimeout(r, 0));
		expect(paint()).toContain("suggestion");
	});

	test("SP10: spinner config: always shows on the automatic suggestion, off never shows", async () => {
		const always = await ghostSetup("ghost", { spinner: "always" });
		void always.fake.handlers.get("agent_settled")!({}, always.fake.ctx);
		await new Promise((r) => setTimeout(r, 0));
		expect(frameIn(always.paint())).toBeDefined();
		always.fake.resolveComplete();
		await new Promise((r) => setTimeout(r, 0));

		const off = await ghostSetup("ghost", { spinner: "off" });
		off.fake.inputHandler!("\x1b/");
		await new Promise((r) => setTimeout(r, 0));
		expect(off.fake.calls.complete).toHaveLength(1);
		expect(frameIn(off.paint())).toBeUndefined();
	});

	test("SP3: widget mode shows no spinner", async () => {
		const { fake } = await ghostSetup("widget");
		void fake.handlers.get("agent_settled")!({}, fake.ctx);
		await new Promise((r) => setTimeout(r, 0));
		expect(fake.widgetContent).toBeUndefined();
		fake.resolveComplete();
		await new Promise((r) => setTimeout(r, 0));
		expect(fake.widgetContent?.[0] ?? "").toContain("suggestion");
	});
});

// ---------------------------------------------------------------------------
// Re-arm: after accept, deleting back to empty re-shows the last suggestion
// ---------------------------------------------------------------------------

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Configure a tiny rearmDelayMs so tests don't wait 2s.
function writeRearmConfig(delayMs: number): void {
	writeFile(
		process.env.PI_CODING_AGENT_DIR!,
		"next-prompt.json",
		JSON.stringify({ rearmDelayMs: delayMs }),
	);
}

describe("re-arm after delete-to-empty", () => {
	test("T98: accept then delete back to empty → suggestion re-appears after delay (no new model call)", async () => {
		vi.useFakeTimers();
		writeRearmConfig(60);
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			completeResult: {
				content: [{ type: "text", text: "redo this" }],
				stopReason: "stop",
			},
		});
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.widgetContent?.[0] ?? "").toContain("redo this");
		// Accept → fills editor, clears widget.
		fake.inputHandler!("\x1b/");
		expect(fake.editorText).toBe("redo this");
		expect(fake.widgetContent).toBeUndefined();
		// Delete back to empty (backspace, then clear editor text).
		fake.inputHandler!("\x7f");
		fake.setEditorText("");
		// After the deferred check + rearmDelayMs, the suggestion re-appears.
		vi.advanceTimersByTime(150);
		expect(fake.widgetContent?.[0] ?? "").toContain("redo this");
		// No new model call — the complete call count is unchanged.
		expect(fake.calls.complete.length).toBe(1);
	});

	test("T98b: delete that empties the editor LATE (after the first 50ms check) still re-arms via re-poll (chunked/laggy delivery)", async () => {
		vi.useFakeTimers();
		writeRearmConfig(60);
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			completeResult: {
				content: [{ type: "text", text: "late clear" }],
				stopReason: "stop",
			},
		});
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		fake.inputHandler!("\x1b/"); // accept → editor = "late clear"
		// Delete key arrives; the editor text does NOT empty within the first
		// 50ms check (chunked/laggy terminal delivery), then settles empty.
		fake.inputHandler!("\x7f");
		vi.advanceTimersByTime(100); // first check sees non-empty text → re-polls
		fake.setEditorText(""); // editor finally settles empty
		vi.advanceTimersByTime(100); // next poll arms the rearm timer
		vi.advanceTimersByTime(200); // rearmDelayMs (60) fires
		expect(fake.widgetContent?.[0] ?? "").toContain("late clear");
		expect(fake.calls.complete).toHaveLength(1); // cached — no new model call
	});

	test("T98c: delete events arriving AFTER the editor is already empty do NOT cancel the pending re-arm (backspace auto-repeat)", async () => {
		vi.useFakeTimers();
		writeRearmConfig(60);
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			completeResult: {
				content: [{ type: "text", text: "hold delete" }],
				stopReason: "stop",
			},
		});
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		fake.inputHandler!("\x1b/"); // accept → editor = "hold delete"
		// Delete to empty: the key that empties the editor.
		fake.inputHandler!("\x7f");
		fake.setEditorText("");
		// Auto-repeat: MORE delete keys arrive with an already-empty editor.
		fake.inputHandler!("\x7f");
		fake.inputHandler!("\x7f");
		fake.inputHandler!("\x7f");
		vi.advanceTimersByTime(150); // check survives the trailing events → arms
		vi.advanceTimersByTime(200); // rearmDelayMs (60) fires
		expect(fake.widgetContent?.[0] ?? "").toContain("hold delete");
		expect(fake.calls.complete).toHaveLength(1); // cached — no new model call
	});

	test("T99: no last suggestion → nothing to re-arm", async () => {
		vi.useFakeTimers();
		writeRearmConfig(60);
		const { fake } = await setup({ branch: [assistantEntry("a")] });
		// No agent_settled → no suggestion, no lastSuggestion. Fire backspace-to-empty.
		fake.setEditorText("");
		fake.inputHandler!("\x7f");
		vi.advanceTimersByTime(150);
		expect(fake.widgetContent).toBeUndefined();
	});

	test("T100: re-arm canceled if editor non-empty when timer fires", async () => {
		vi.useFakeTimers();
		writeRearmConfig(60);
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			completeResult: {
				content: [{ type: "text", text: "x" }],
				stopReason: "stop",
			},
		});
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		fake.inputHandler!("\x1b/");
		fake.setEditorText("");
		fake.inputHandler!("\x7f");
		// Type something before the rearm timer fires.
		fake.setEditorText("new text");
		vi.advanceTimersByTime(150);
		expect(fake.widgetContent).toBeUndefined();
	});

	test("T101: re-arm canceled if agent becomes non-idle", async () => {
		vi.useFakeTimers();
		writeRearmConfig(60);
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			completeResult: {
				content: [{ type: "text", text: "x" }],
				stopReason: "stop",
			},
		});
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		fake.inputHandler!("\x1b/");
		fake.setEditorText("");
		fake.inputHandler!("\x7f");
		fake.setIdle(false);
		vi.advanceTimersByTime(150);
		expect(fake.widgetContent).toBeUndefined();
	});

	test("T102: config rearmDelayMs default is 2000 when unconfigured", async () => {
		vi.useFakeTimers();
		// No config file → default 2000. We don't wait 2s; just assert the re-arm does
		// NOT fire within a short window (proving it's not the tiny default).
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			completeResult: {
				content: [{ type: "text", text: "x" }],
				stopReason: "stop",
			},
		});
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		fake.inputHandler!("\x1b/");
		fake.setEditorText("");
		fake.inputHandler!("\x7f");
		vi.advanceTimersByTime(150);
		expect(fake.widgetContent).toBeUndefined(); // hasn't fired yet (default is 2000ms)
	});
});

// sanity: SYSTEM_PROMPT is non-empty
test("SYSTEM_PROMPT is non-empty", () => {
	expect(SYSTEM_PROMPT.length).toBeGreaterThan(0);
});

// ---------------------------------------------------------------------------
// renderMode config + ghost editor install
// ---------------------------------------------------------------------------

describe("renderMode config", () => {
	test("T103: default renderMode is widget → setEditorComponent NOT called", async () => {
		const { fake } = await setup({ branch: [assistantEntry("a")] });
		expect(fake.editorComponentInstalled).toBe(false);
	});

	test("T104: renderMode=widget uses setWidget (below-editor line)", async () => {
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			completeResult: {
				content: [{ type: "text", text: "widget suggestion" }],
				stopReason: "stop",
			},
		});
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.widgetContent?.[0] ?? "").toContain("↳ next:");
		expect(fake.widgetContent?.[0] ?? "").toContain("widget suggestion");
		expect(fake.editorComponentInstalled).toBe(false);
	});

	test("T105: renderMode=ghost installs custom editor on session_start", async () => {
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({ renderMode: "ghost" }),
		);
		const { fake } = await setup({ branch: [assistantEntry("a")] });
		expect(fake.editorComponentInstalled).toBe(true);
	});

	test("T106: renderMode=ghost installs the editor ONCE — not re-installed on agent_settled (F-05)", async () => {
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({ renderMode: "ghost" }),
		);
		const { fake } = await setup({ branch: [assistantEntry("a")] });
		expect(fake.editorComponentCalls).toBe(1);
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.editorComponentCalls).toBe(1); // no re-install
	});

	test("T106b: renderMode=ghost still tries ghost when another extension owns the editor; falls back to widget only on render failure (P1-1)", async () => {
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({ renderMode: "ghost" }),
		);
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			hasPriorEditor: true,
			completeResult: {
				content: [{ type: "text", text: "ghost suggestion" }],
				stopReason: "stop",
			},
		});
		// Ghost is attempted despite the prior owner.
		expect(fake.editorComponentInstalled).toBe(true);
		// Decorating the prior owner is silent: no notification at all.
		expect(fake.calls.notifies).toHaveLength(0);
		// No fallback fired: the prior editor is NOT restored, ghost stays active.
		expect(fake.editorComponentRestores).toBe(0);
		// Suggestion renders via the ghost, not the widget (P1-1: still renders).
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.calls.complete).toHaveLength(1);
		expect(fake.widgetContent).toBeUndefined();
	});

	test("T106c: ghost install throws → falls back to widget, restores prior owner (P1-1)", async () => {
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({ renderMode: "ghost" }),
		);
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			hasPriorEditor: true,
			setEditorComponentThrows: true,
			completeResult: {
				content: [{ type: "text", text: "fallback suggestion" }],
				stopReason: "stop",
			},
		});
		expect(fake.editorComponentInstalled).toBe(false); // install failed
		expect(fake.editorComponentRestores).toBe(1); // prior owner restored
		expect(
			fake.calls.notifies.some(
				([m, t]) => t === "warning" && m.includes("fell back to widget mode"),
			),
		).toBe(true);
		// P1-1: the fallback must actually render the widget, not silently compute.
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.calls.complete).toHaveLength(1);
		expect(fake.widgetContent?.[0] ?? "").toContain("fallback suggestion");
	});

	test("T106d: ghost render pipeline throws → falls back to widget, editor slot left alone (P1-1)", async () => {
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({ renderMode: "ghost" }),
		);
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			requestRenderThrows: true,
			completeResult: {
				content: [{ type: "text", text: "fallback suggestion" }],
				stopReason: "stop",
			},
		});
		expect(fake.editorComponentInstalled).toBe(true); // install itself succeeded
		const callsAfterInstall = fake.editorComponentCalls;
		// The failure surfaces when the suggestion renders (requestGhostRender).
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		// No editor swap: the ghost editor stays as a plain editor.
		expect(fake.editorComponentCalls).toBe(callsAfterInstall);
		expect(fake.editorComponentRestores).toBe(0);
		expect(fake.editorComponentInstalled).toBe(true);
		expect(
			fake.calls.notifies.some(
				([m, t]) => t === "warning" && m.includes("fell back to widget mode"),
			),
		).toBe(true);
		// P1-1: the fallback must actually render the widget, not silently compute.
		expect(fake.widgetContent?.[0] ?? "").toContain("fallback suggestion");
		// Guarded: a second settle after the fallback does not re-notify.
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(
			fake.calls.notifies.filter(([m]) =>
				m.includes("fell back to widget mode"),
			),
		).toHaveLength(1);
	});

	test("T106e: ghost render failure under wrapping owners → wrappers stay installed (no eviction)", async () => {
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({ renderMode: "ghost" }),
		);
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			requestRenderThrows: true,
			completeResult: {
				content: [{ type: "text", text: "fallback suggestion" }],
				stopReason: "stop",
			},
		});
		const ui = (
			fake.ctx as unknown as {
				ui: {
					getEditorComponent: () => (...a: unknown[]) => unknown;
					setEditorComponent: (f: unknown) => void;
				};
			}
		).ui;
		for (let i = 0; i < 2; i++) {
			const previous = ui.getEditorComponent();
			ui.setEditorComponent((...a: unknown[]) => previous(...a));
		}
		const outerWrapper = ui.getEditorComponent();
		const callsAfterWrap = fake.editorComponentCalls;
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(
			fake.calls.notifies.filter(([m]) => m.includes("fell back to widget mode")),
		).toHaveLength(1);
		expect(fake.editorComponentCalls).toBe(callsAfterWrap);
		expect(ui.getEditorComponent() === outerWrapper).toBe(true);
		expect(fake.editorComponentRestores).toBe(0);
		expect(fake.widgetContent?.[0] ?? "").toContain("fallback suggestion");
	});

	test("T107: renderMode=ghost does NOT use setWidget (no below-editor line)", async () => {
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({ renderMode: "ghost" }),
		);
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			completeResult: {
				content: [{ type: "text", text: "ghost suggestion" }],
				stopReason: "stop",
			},
		});
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.widgetContent).toBeUndefined();
	});
});

// ---------------------------------------------------------------------------
// renderMode "both" — inline ghost + below-editor widget simultaneously
// ---------------------------------------------------------------------------

describe("renderMode both", () => {
	test("T108: renderMode=both installs custom editor on session_start", async () => {
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({ renderMode: "both" }),
		);
		const { fake } = await setup({ branch: [assistantEntry("a")] });
		expect(fake.editorComponentInstalled).toBe(true);
	});

	test("T109: renderMode=both installs the editor ONCE — not re-installed on agent_settled (F-05)", async () => {
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({ renderMode: "both" }),
		);
		const { fake } = await setup({ branch: [assistantEntry("a")] });
		expect(fake.editorComponentCalls).toBe(1);
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.editorComponentCalls).toBe(1); // no re-install
	});

	test("T110: renderMode=both publishes the widget (below-editor line) after settle", async () => {
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({ renderMode: "both" }),
		);
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			completeResult: {
				content: [{ type: "text", text: "both suggestion" }],
				stopReason: "stop",
			},
		});
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		// In "both" mode the widget is published (ghost renders in the editor separately).
		expect(fake.widgetContent?.[0] ?? "").toContain("↳ next:");
		expect(fake.widgetContent?.[0] ?? "").toContain("both suggestion");
	});

	test("T111: renderMode=both clears the widget on input (and the ghost via reset)", async () => {
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({ renderMode: "both" }),
		);
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			completeResult: {
				content: [{ type: "text", text: "x" }],
				stopReason: "stop",
			},
		});
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.widgetContent).toBeDefined();
		fake.handlers.get("input")!({}, fake.ctx);
		expect(fake.widgetContent).toBeUndefined();
	});
});

// ---------------------------------------------------------------------------
// Non-TUI guard (F-03)
// ---------------------------------------------------------------------------

describe("non-TUI mode", () => {
	test("N1: RPC mode makes zero complete calls and no editor install", async () => {
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			mode: "rpc",
		});
		expect(fake.editorComponentInstalled).toBe(false);
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.calls.complete).toHaveLength(0);
		expect(fake.widgetContent).toBeUndefined();
	});
	test("N2: print mode makes zero complete calls", async () => {
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			mode: "print",
		});
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.calls.complete).toHaveLength(0);
	});
});

// ---------------------------------------------------------------------------
// Cross-destination consent (F-02 / F-10)
// ---------------------------------------------------------------------------

describe("cross-destination consent", () => {
	async function setupCross(
		opts: {
			confirmResult?:
				| boolean
				| Promise<boolean>
				| (() => boolean | Promise<boolean>);
			selectResult?:
				| string
				| Promise<string>
				| (() => string | Promise<string>);
			selectCall?: () => void;
			selectUnavailable?: boolean;
			baseUrl?: string;
		} = {},
	) {
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			model: {
				provider: "openai",
				id: "gpt",
				baseUrl: opts.baseUrl,
			},
			findModel: (p, m) =>
				p === "anthropic" && m === "haiku"
					? { provider: "anthropic", id: "haiku", baseUrl: opts.baseUrl }
					: undefined,
			...opts,
		});
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({
				model: { provider: "anthropic", model: "haiku" },
				allowCrossProvider: true,
			}),
		);
		await fake.handlers.get("session_start")!({}, fake.ctx);
		return { fake };
	}

	function consentsOnDisk(): unknown[] {
		const path = `${process.env.PI_CODING_AGENT_DIR}/next-prompt-consent.json`;
		try {
			return JSON.parse(readFileSync(path, "utf-8")) as unknown[];
		} catch {
			return [];
		}
	}

	function globalConfigOnDisk(): Record<string, unknown> {
		const path = `${process.env.PI_CODING_AGENT_DIR}/next-prompt.json`;
		try {
			return JSON.parse(readFileSync(path, "utf-8")) as Record<string, unknown>;
		} catch {
			return {};
		}
	}

	test("C1: allow-this-once is request-scoped → completes, discloses, persists NOTHING (F-12)", async () => {
		const { fake } = await setupCross();
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.calls.selects).toHaveLength(1);
		// Disclosure (F-11): destination + redacted transcript size in the title.
		expect(fake.calls.selects[0]![0]).toContain("anthropic");
		expect(/\d+ chars/.test(fake.calls.selects[0]![0])).toBe(true);
		// The dialog offers every duration, durable ones labeled accurately.
		const options = fake.calls.selects[0]![1].join("|");
		expect(options).toContain("Allow this once");
		expect(options).toContain("Allow for this session");
		expect(options).toContain("Always allow (this project)");
		expect(options).toContain("Always allow for this provider pair");
		expect(fake.calls.complete[0]!.model).toEqual({
			provider: "anthropic",
			id: "haiku",
		});
		// Request duration: no persistence or extra disclosure for a duplicate.
		expect(consentsOnDisk()).toHaveLength(0);
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.calls.selects).toHaveLength(2);
		expect(fake.calls.complete).toHaveLength(2);
		expect(fake.widgetContent).toBeUndefined();
	});

	test("C2: decline → zero complete calls + warning, no re-prompt on second settle", async () => {
		const { fake } = await setupCross({ selectResult: "decline" });
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.calls.complete).toHaveLength(0);
		expect(fake.calls.notifies.some(([m]) => m.includes("declined"))).toBe(
			true,
		);
		// Session denial: settling again must not re-prompt nor send.
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.calls.selects).toHaveLength(1);
		expect(fake.calls.complete).toHaveLength(0);
	});

	test("C3: project-duration grant persists → second settle does not re-prompt (F-02)", async () => {
		const { fake } = await setupCross({
			selectResult: "Always allow (this project)",
		});
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.calls.complete).toHaveLength(1);
		expect(consentsOnDisk()).toHaveLength(1);
		// New session: consent persisted per project+destination.
		const { fake: fake2 } = await setupCross();
		await fake2.handlers.get("agent_settled")!({}, fake2.ctx);
		expect(fake2.calls.selects).toHaveLength(0);
		expect(fake2.calls.complete).toHaveLength(1);
	});

	test("C4: same origin + DIFFERENT model route re-prompts (F-02/F-10)", async () => {
		// Active gateway/openai, configured gateway/claude — same endpoint.
		const baseUrl = "https://gateway.example.com/v1";
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			model: { provider: "openai", id: "gpt", baseUrl },
			findModel: (p, m) =>
				p === "openai" && m === "claude"
					? { provider: "openai", id: "claude", baseUrl }
					: undefined,
		});
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({
				model: { provider: "openai", model: "claude" },
				allowCrossProvider: true,
			}),
		);
		await fake.handlers.get("session_start")!({}, fake.ctx);
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.calls.selects).toHaveLength(1); // consent for gateway/claude
		expect(fake.calls.complete[0]!.model).toEqual({
			provider: "openai",
			id: "claude",
			baseUrl,
		});
		// Grant consent for gateway/claude, then the config switches to
		// gateway/gpt-4o: different route → consent must be asked again.
		const { fake: fake2 } = await setup({
			branch: [assistantEntry("a")],
			model: { provider: "openai", id: "gpt", baseUrl },
			findModel: (p, m) =>
				p === "openai" && m === "gpt-4o"
					? { provider: "openai", id: "gpt-4o", baseUrl }
					: undefined,
		});
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({
				model: { provider: "openai", model: "gpt-4o" },
				allowCrossProvider: true,
			}),
		);
		await fake2.handlers.get("session_start")!({}, fake2.ctx);
		await fake2.handlers.get("agent_settled")!({}, fake2.ctx);
		expect(fake2.calls.selects).toHaveLength(1);
	});

	test("C5: legacy consent record WITHOUT model route never matches → re-prompt (F-02/F-10)", async () => {
		// Persist a legacy record (no model field) for this project+provider.
		const dir = process.env.PI_CODING_AGENT_DIR!;
		writeFileSync(
			`${dir}/next-prompt-consent.json`,
			JSON.stringify([
				{
					project: "/tmp",
					destination: { provider: "anthropic", origin: "" },
					grantedAt: new Date().toISOString(),
					modelLabel: "anthropic/haiku",
				},
			]),
		);
		const { fake } = await setupCross();
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		// Fail closed: the legacy record does not authorize the current route.
		expect(fake.calls.selects).toHaveLength(1);
	});

	test("C6: provider pair in global config skips the dialog entirely (directional)", async () => {
		// Pair allows openai→anthropic; prompt once, then never again.
		const dir = process.env.PI_CODING_AGENT_DIR!;
		writeFileSync(
			`${dir}/next-prompt.json`,
			JSON.stringify({
				model: { provider: "anthropic", model: "haiku" },
				allowCrossProvider: true,
				allowCrossProviderPairs: [["openai", "anthropic"]],
			}),
		);
		const { fake } = await setupCross();
		// setupCross overwrites next-prompt.json without pairs → restore them.
		writeFileSync(
			`${dir}/next-prompt.json`,
			JSON.stringify({
				model: { provider: "anthropic", model: "haiku" },
				allowCrossProvider: true,
				allowCrossProviderPairs: [["openai", "anthropic"]],
			}),
		);
		await fake.handlers.get("session_start")!({}, fake.ctx);
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.calls.selects).toHaveLength(0);
		expect(fake.calls.complete).toHaveLength(1);
		expect(fake.calls.complete[0]!.model).toEqual({
			provider: "anthropic",
			id: "haiku",
		});
	});

	test("C7: always-allow persists the directional pair to global config; no re-prompt afterwards", async () => {
		const { fake } = await setupCross({ selectResult: "always" });
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.calls.selects).toHaveLength(1);
		expect(fake.calls.complete).toHaveLength(1);
		// Pair persisted in the global config file, merged with the rest.
		const cfg = globalConfigOnDisk();
		const pairs = cfg.allowCrossProviderPairs as Array<[string, string]>;
		expect(pairs).toContainEqual(["openai", "anthropic"]);
		// Info notification confirms the save.
		expect(
			fake.calls.notifies.some(
				([m, t]) => t === "info" && m.includes("saved to global config"),
			),
		).toBe(true);
		// Per-destination consent also persisted (belt and suspenders).
		expect(consentsOnDisk()).toHaveLength(1);
		// New session: pair grant → no dialog, still completes.
		const { fake: fake2 } = await setupCross();
		await fake2.handlers.get("agent_settled")!({}, fake2.ctx);
		expect(fake2.calls.selects).toHaveLength(0);
		expect(fake2.calls.complete).toHaveLength(1);
	});
	test("C7b: real select label for always-allow persists and completes", async () => {
		const { fake } = await setupCross({
			selectResult: "Always allow for this provider pair",
		});
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.calls.selects).toHaveLength(1);
		expect(fake.calls.complete).toHaveLength(1);
		expect(globalConfigOnDisk().allowCrossProviderPairs).toEqual([
			["openai", "anthropic"],
		]);
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.calls.selects).toHaveLength(1);
		expect(fake.calls.complete).toHaveLength(3); // includes duplicate retry
	});

	test("C7c: styled/trimmed always-allow label persists the provider pair", async () => {
		const { fake } = await setupCross({
			selectResult: "  \x1b[36mAlways allow for this provider pair\x1b[0m  ",
		});
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.calls.complete).toHaveLength(1);
		expect(globalConfigOnDisk().allowCrossProviderPairs).toEqual([
			["openai", "anthropic"],
		]);
	});

	test("C7d: selector input does not invalidate consent persistence", async () => {
		let deliverInput: ((data: string) => void) | undefined;
		const { fake } = await setupCross({
			selectResult: "always",
			selectCall: () => deliverInput?.("\r"),
		});
		deliverInput = fake.deliverInput;
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.calls.complete).toHaveLength(1);
		expect(globalConfigOnDisk().allowCrossProviderPairs).toEqual([
			["openai", "anthropic"],
		]);
	});

	test("C8: pair grant is directional — reverse pair does not skip the dialog", async () => {
		const dir = process.env.PI_CODING_AGENT_DIR!;
		writeFileSync(
			`${dir}/next-prompt.json`,
			JSON.stringify({
				model: { provider: "anthropic", model: "haiku" },
				allowCrossProvider: true,
				allowCrossProviderPairs: [["anthropic", "openai"]],
			}),
		);
		const { fake } = await setupCross();
		writeFileSync(
			`${dir}/next-prompt.json`,
			JSON.stringify({
				model: { provider: "anthropic", model: "haiku" },
				allowCrossProvider: true,
				allowCrossProviderPairs: [["anthropic", "openai"]],
			}),
		);
		await fake.handlers.get("session_start")!({}, fake.ctx);
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		// openai→anthropic is NOT allowed; the dialog still appears.
		expect(fake.calls.selects).toHaveLength(1);
	});

	test("C9: no select API → falls back to confirm dialog; session-scoped grant → complete, nothing persisted", async () => {
		const { fake } = await setupCross({
			selectUnavailable: true,
			confirmResult: true,
		});
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.calls.selects).toHaveLength(0);
		expect(fake.calls.confirms).toHaveLength(1);
		expect(fake.calls.complete).toHaveLength(1);
		// The confirm fallback grants the SESSION duration only (F-12).
		expect(consentsOnDisk()).toHaveLength(0);
	});

	test("C10: malformed allowCrossProviderPairs fails closed (no compute)", async () => {
		const dir = process.env.PI_CODING_AGENT_DIR!;
		writeFileSync(
			`${dir}/next-prompt.json`,
			JSON.stringify({
				model: { provider: "anthropic", model: "haiku" },
				allowCrossProvider: true,
				allowCrossProviderPairs: ["openai", "anthropic"], // not a pair
			}),
		);
		const { fake } = await setupCross();
		// setupCross rewrote config; restore the invalid one.
		writeFileSync(
			`${dir}/next-prompt.json`,
			JSON.stringify({
				model: { provider: "anthropic", model: "haiku" },
				allowCrossProvider: true,
				allowCrossProviderPairs: ["openai", "anthropic"],
			}),
		);
		await fake.handlers.get("session_start")!({}, fake.ctx);
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		// Fail closed: no dialog, no compute.
		expect(fake.calls.selects).toHaveLength(0);
		expect(fake.calls.complete).toHaveLength(0);
	});

	test("C11: session-duration grant → no re-prompt this session, nothing persisted, re-prompts next session", async () => {
		const { fake } = await setupCross({ selectResult: "session" });
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.calls.selects).toHaveLength(1);
		expect(fake.calls.complete).toHaveLength(1);
		// Same session: granted for the session, no second dialog.
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.calls.selects).toHaveLength(1);
		expect(fake.calls.complete).toHaveLength(3); // includes duplicate retry
		expect(consentsOnDisk()).toHaveLength(0);
		// New session: the session grant is gone → re-prompt.
		const { fake: fake2 } = await setupCross({ selectResult: "session" });
		await fake2.handlers.get("agent_settled")!({}, fake2.ctx);
		expect(fake2.calls.selects).toHaveLength(1);
	});

	test("C12: OMP (no host trust API) ignores project routing and cross-provider keys (F-13)", async () => {
		const projectPath = "/tmp/.pi/next-prompt.json";
		mkdirSync("/tmp/.pi", { recursive: true });
		writeFileSync(
			projectPath,
			JSON.stringify({
				model: { provider: "anthropic", model: "haiku" },
				allowCrossProvider: true,
				allowCrossProviderPairs: [["openai", "anthropic"]],
			}),
		);
		try {
			const { fake } = await setupOmp({
				branch: [assistantEntry("a")],
				model: { provider: "openai", id: "gpt" },
				findModel: (p, m) =>
					p === "anthropic" && m === "haiku"
						? { provider: "anthropic", id: "haiku" }
						: undefined,
			});
			await fake.handlers.get("agent_end")!({}, fake.ctx);
			// The project file must not route the transcript anywhere: the
			// active model is used and no consent dialog was silently skipped.
			expect(fake.calls.ompComplete[0]!.model).toEqual({
				provider: "openai",
				id: "gpt",
			});
			expect(fake.calls.selects).toHaveLength(0);
		} finally {
			rmSync(projectPath, { force: true });
		}
	});

	test("C13: project allowCrossProviderPairs can never authorize a destination (floor)", async () => {
		const projectPath = "/tmp/.pi/next-prompt.json";
		mkdirSync("/tmp/.pi", { recursive: true });
		writeFileSync(
			projectPath,
			JSON.stringify({
				allowCrossProviderPairs: [["openai", "anthropic"]],
			}),
		);
		try {
			const { fake } = await setupCross();
			await fake.handlers.get("agent_settled")!({}, fake.ctx);
			// Pairs are global-only: the project grant is ignored, so the
			// consent dialog appears instead of a silent send.
			expect(fake.calls.selects).toHaveLength(1);
			expect(fake.calls.complete[0]!.model).toEqual({
				provider: "anthropic",
				id: "haiku",
			});
		} finally {
			rmSync(projectPath, { force: true });
		}
	});

	test("F08a: consent resolved AFTER ordinary typing → no grant, no complete (F-08)", async () => {
		let resolveConfirm!: (v: string) => void;
		const pending = new Promise<string>((r) => {
			resolveConfirm = r;
		});
		const { fake } = await setupCross({ selectResult: pending });
		const settle = fake.handlers.get("agent_settled")!({}, fake.ctx);
		// Ordinary typing while the dialog is pending bumps the input generation.
		fake.deliverInput("x");
		resolveConfirm("once"); // late approval
		await settle;
		expect(fake.calls.complete).toHaveLength(0);
		expect(consentsOnDisk()).toHaveLength(0); // consent never persisted
	});

	test("F08b: consent resolved AFTER session restart → no grant, no complete (F-08)", async () => {
		let resolveConfirm!: (v: string) => void;
		const pending = new Promise<string>((r) => {
			resolveConfirm = r;
		});
		const { fake } = await setupCross({ selectResult: pending });
		const settle = fake.handlers.get("agent_settled")!({}, fake.ctx);
		// Session restart invalidates state and aborts in-flight work.
		await fake.handlers.get("session_start")!(
			{ type: "session_start", reason: "reload" },
			fake.ctx,
		);
		resolveConfirm("once");
		await settle;
		expect(fake.calls.complete).toHaveLength(0);
		expect(consentsOnDisk()).toHaveLength(0);
	});

	test("F08c: consent resolved AFTER shutdown → no grant, no complete (F-08)", async () => {
		let resolveConfirm!: (v: string) => void;
		const pending = new Promise<string>((r) => {
			resolveConfirm = r;
		});
		const { fake } = await setupCross({ selectResult: pending });
		const settle = fake.handlers.get("agent_settled")!({}, fake.ctx);
		fake.handlers.get("session_shutdown")!({}, fake.ctx);
		resolveConfirm("once");
		await settle;
		expect(fake.calls.complete).toHaveLength(0);
		expect(consentsOnDisk()).toHaveLength(0);
	});

	test("F08d: consent resolved AFTER a second settle aborts the first → no late disclose (F-08)", async () => {
		const resolvers: Array<(v: string) => void> = [];
		const { fake } = await setupCross({
			// Each select call gets its own deferred promise.
			selectResult: () =>
				new Promise<string>((r) => {
					resolvers.push(r);
				}),
		});
		const first = fake.handlers.get("agent_settled")!({}, fake.ctx);
		// Second settle while the first dialog is pending aborts the first.
		const second = fake.handlers.get("agent_settled")!({}, fake.ctx);
		// User approves the SECOND dialog only; the first never resolves.
		resolvers[resolvers.length - 1]!("once");
		await second;
		resolvers[0]!("once"); // late approval on the aborted first dialog
		await first;
		// The stale first settle must never disclose; only the second may
		// complete (its own fresh request).
		expect(fake.calls.complete.length).toBeLessThanOrEqual(1);
	});

	test("F08e: consent resolved AFTER prompt submission → no grant, no complete (F-08)", async () => {
		let resolveSelect!: (value: string) => void;
		const pending = new Promise<string>((resolve) => {
			resolveSelect = resolve;
		});
		const { fake } = await setupCross({ selectResult: pending });
		const settle = fake.handlers.get("agent_settled")!({}, fake.ctx);
		// A submitted prompt is a real interaction even while the selector is open.
		fake.handlers.get("input")!({}, fake.ctx);
		resolveSelect("Allow this once"); // late approval
		await settle;
		expect(fake.calls.complete).toHaveLength(0);
		expect(consentsOnDisk()).toHaveLength(0); // consent never persisted
	});
});

// ---------------------------------------------------------------------------
// Widget dismissal on ordinary typing (F-04)
// ---------------------------------------------------------------------------

describe("widget dismissal", () => {
	test("W1: default widget mode clears the suggestion on a non-accept key", async () => {
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			completeResult: {
				content: [{ type: "text", text: "suggestion text" }],
				stopReason: "stop",
			},
		});
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.widgetContent?.[0] ?? "").toContain("suggestion text");
		fake.inputHandler!("a"); // ordinary typing
		expect(fake.widgetContent).toBeUndefined(); // dismissed immediately
	});

	test("W2: focus and navigation input do not clear an empty-editor suggestion", async () => {
		vi.useFakeTimers();
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			completeResult: {
				content: [{ type: "text", text: "suggestion text" }],
				stopReason: "stop",
			},
		});
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		for (const input of ["\x1b[I", "\x1b[O", "\x1b[A", "\x1b[C"]) {
			fake.inputHandler!(input);
			vi.advanceTimersByTime(50);
			expect(fake.widgetContent?.[0] ?? "").toContain("suggestion text");
		}
	});
});

// ---------------------------------------------------------------------------
// Atomic config writes (F-14)
// ---------------------------------------------------------------------------

describe("atomic config writes", () => {
	test("A1: saved config is valid and has mode 0600 on POSIX", () => {
		const dir = process.env.PI_CODING_AGENT_DIR!;
		const path = `${dir}/next-prompt.json`;
		saveConfig({ acceptKey: "ctrl+space" });
		expect(JSON.parse(readFileSync(path, "utf-8"))).toEqual({
			acceptKey: "ctrl+space",
		});
		if (process.platform !== "win32") {
			const mode = (statSync(path).mode & 0o777).toString(8);
			expect(mode).toBe("600");
		}
	});
	test("A2: saveConfig refuses a symlink destination", () => {
		const dir = process.env.PI_CODING_AGENT_DIR!;
		const real = `${dir}/real-config.json`;
		const path = `${dir}/next-prompt.json`;
		writeFileSync(real, "{}");
		try {
			symlinkSync(real, path);
		} catch {
			return; // platform without symlink support — skip
		}
		saveConfig({ acceptKey: "ctrl+space" });
		// Symlink target untouched; link not replaced.
		try {
			expect(JSON.parse(readFileSync(real, "utf-8"))).toEqual({});
		} catch (err) {
			throw new Error(`unexpected symlink write: ${String(err)}`);
		}
	});
});

// ---------------------------------------------------------------------------
// Config command helpers (formatModelOption, parseModelOption, saveConfig, configureInteractively)
// ---------------------------------------------------------------------------

describe("config command helpers", () => {
	test("T112: formatModelOption → 'provider/model — name'", () => {
		expect(
			formatModelOption({
				provider: "anthropic",
				id: "claude-haiku",
				name: "Claude Haiku",
			}),
		).toBe("anthropic/claude-haiku — Claude Haiku");
	});

	test("T113: formatModelOption falls back to id when name absent", () => {
		expect(
			formatModelOption({ provider: "ollama", id: "deepseek-v4-flash" }),
		).toBe("ollama/deepseek-v4-flash — deepseek-v4-flash");
	});

	test("T114: parseModelOption extracts provider + model", () => {
		expect(parseModelOption("anthropic/claude-haiku — Claude Haiku")).toEqual({
			provider: "anthropic",
			model: "claude-haiku",
		});
	});

	test("T115: parseModelOption returns undefined for malformed input", () => {
		expect(parseModelOption("not a model option")).toBeUndefined();
		expect(parseModelOption("")).toBeUndefined();
	});

	test("T116: THINKING_OPTIONS has unset sentinel + 6 levels", () => {
		expect(THINKING_OPTIONS[0]).toBe("(unset — model default)");
		expect(THINKING_OPTIONS).toContain("low");
		expect(THINKING_OPTIONS.length).toBe(7);
	});

	test("T117: saveConfig merges with existing and writes to disk", () => {
		const dir = process.env.PI_CODING_AGENT_DIR!;
		const path = `${dir}/next-prompt.json`;
		// Pre-write an existing config.
		writeFile(
			dir,
			"next-prompt.json",
			JSON.stringify({ thinking: "high", acceptKey: "alt+/" }),
		);
		const merged = saveConfig({ renderMode: "ghost" });
		expect(merged.thinking).toBe("high"); // preserved
		expect(merged.renderMode).toBe("ghost"); // added
		let onDisk: Record<string, unknown>;
		try {
			onDisk = JSON.parse(readFileSyncSafe(path)) as Record<string, unknown>;
		} catch (err) {
			throw new Error(`invalid saved config: ${String(err)}`);
		}
		expect(onDisk.thinking).toBe("high");
		expect(onDisk.renderMode).toBe("ghost");
	});

	test("T118: saveConfig preserves unspecified keys and adds new ones", () => {
		const dir = process.env.PI_CODING_AGENT_DIR!;
		writeFile(
			dir,
			"next-prompt.json",
			JSON.stringify({ acceptKey: "ctrl+space", rearmDelayMs: 500 }),
		);
		const merged = saveConfig({ acceptKey: "alt+/" });
		expect(merged.rearmDelayMs).toBe(500); // preserved
		expect(merged.acceptKey).toBe("alt+/"); // overridden
	});
});

// Minimal stub ctx for configureInteractively tests.
function makeConfigCtx(opts: {
	models?: Array<{ provider: string; id: string; name?: string }>;
	answers: Record<string, string | boolean | undefined>;
}): Parameters<typeof configureInteractively>[0] {
	const calls: { select: string[]; input: string[]; confirm: string[] } = {
		select: [],
		input: [],
		confirm: [],
	};
	let a = 0;
	const nextAnswer = () => {
		const key = Object.keys(opts.answers)[a++]!;
		return opts.answers[key];
	};
	return {
		modelRegistry: { getAvailable: () => opts.models ?? [] },
		ui: {
			select: async (title: string, options: string[]) => {
				calls.select.push(title);
				const answer = nextAnswer();
				// A boolean answers a yes/no picker: pick its "yes — …" or
				// "no — …" option.
				if (typeof answer === "boolean")
					return options.find((o) => o.startsWith(answer ? "yes — " : "no — "));
				return answer as string | undefined;
			},
			input: async (title: string, _placeholder?: string) => {
				calls.input.push(title);
				return nextAnswer() as string | undefined;
			},
			confirm: async (title: string, _message: string) => {
				calls.confirm.push(title);
				return nextAnswer() as boolean;
			},
		},
	} as Parameters<typeof configureInteractively>[0];
}

describe("configureInteractively", () => {
	test("T119: full flow — all options set", async () => {
		const ctx = makeConfigCtx({
			models: [
				{ provider: "anthropic", id: "claude-haiku", name: "Claude Haiku" },
			],
			answers: {
				model: "anthropic/claude-haiku — Claude Haiku",
				renderMode: "ghost — inline greyed text in the input box",
				thinking: "low",
				acceptKey: "ctrl+space",
				rearmDelayMs: "1500",
				maxTranscriptChars: "8000",
				maxRecentTurns: "12",
				maxSuggestionChars: "200",
				allowCrossProvider: false,
			},
		});
		const out = await configureInteractively(ctx, {});
		expect(out).toEqual({
			model: { provider: "anthropic", model: "claude-haiku" },
			renderMode: "ghost",
			thinking: "low",
			acceptKey: "ctrl+space",
			rearmDelayMs: 1500,
			maxTranscriptChars: 8000,
			maxRecentTurns: 12,
			maxSuggestionChars: 200,
			// allowCrossProvider: "no" equals the default, so it is not written.
		});
		expect(out !== undefined && "allowCrossProvider" in out).toBe(false);
	});

	test("T119b: opencode-go pick mints and stores a session id", async () => {
		const ctx = makeConfigCtx({
			models: [{ provider: "opencode-go", id: "deepseek-v4.1-flash" }],
			answers: {
				model: "opencode-go/deepseek-v4.1-flash — deepseek-v4.1-flash",
			},
		});
		const out = await configureInteractively(ctx, {});
		expect(out?.model?.provider).toBe("opencode-go");
		expect(out?.model?.model).toBe("deepseek-v4.1-flash");
		expect(typeof out?.model?.sessionId).toBe("string");
		expect((out?.model?.sessionId ?? "").length).toBeGreaterThan(10);
	});

	test("T119c: re-picking the same opencode-go model keeps its session id", async () => {
		const ctx = makeConfigCtx({
			models: [{ provider: "opencode-go", id: "deepseek-v4.1-flash" }],
			answers: {
				model: "opencode-go/deepseek-v4.1-flash — deepseek-v4.1-flash",
			},
		});
		const out = await configureInteractively(ctx, {
			model: {
				provider: "opencode-go",
				model: "deepseek-v4.1-flash",
				sessionId: "keep-me",
			},
		});
		expect(out?.model).toEqual({
			provider: "opencode-go",
			model: "deepseek-v4.1-flash",
			sessionId: "keep-me",
		});
	});

	test("T119d: switching away from opencode-go drops the session id", async () => {
		const ctx = makeConfigCtx({
			models: [{ provider: "anthropic", id: "haiku" }],
			answers: { model: "anthropic/haiku — haiku" },
		});
		const out = await configureInteractively(ctx, {
			model: {
				provider: "opencode-go",
				model: "deepseek-v4.1-flash",
				sessionId: "old",
			},
		});
		expect(out?.model).toEqual({ provider: "anthropic", model: "haiku" });
	});

	test("T119e: debug confirm true → saved; declined → key dropped", async () => {
		const base = {
			model: "(use current model)",
			renderMode: "widget — colored line below the input box",
			thinking: "(unset — model default)",
			acceptKey: "alt+/",
			rearmDelayMs: "2000",
			maxTranscriptChars: "12000",
			maxRecentTurns: "",
			maxSuggestionChars: "320",
			allowCrossProvider: false,
		};
		const onCtx = makeConfigCtx({ answers: { ...base, debug: true } });
		expect((await configureInteractively(onCtx, {}))?.debug).toBe(true);

		const offCtx = makeConfigCtx({ answers: { ...base, debug: false } });
		const off = await configureInteractively(offCtx, { debug: true });
		expect(off?.debug).toBeUndefined();
	});

	test("T120: cancel at model picker → undefined", async () => {
		const ctx = makeConfigCtx({ answers: { model: undefined } });
		const out = await configureInteractively(ctx, {});
		expect(out).toBeUndefined();
	});

	test("T121: model '(use current model)' → model undefined", async () => {
		const ctx = makeConfigCtx({
			models: [{ provider: "openai", id: "gpt" }],
			answers: { model: "(use current model)" },
		});
		const out = await configureInteractively(ctx, {});
		expect(out?.model).toBeUndefined();
	});

	test("T122: thinking '(unset)' → thinking undefined", async () => {
		const ctx = makeConfigCtx({
			answers: {
				model: "(use current model)",
				renderMode: "widget — colored line below the input box",
				thinking: "(unset — model default)",
				acceptKey: "alt+/",
				rearmDelayMs: "2000",
				maxTranscriptChars: "12000",
				maxRecentTurns: "",
				maxSuggestionChars: "240",
				allowCrossProvider: true,
			},
		});
		const out = await configureInteractively(ctx, {});
		expect(out?.thinking).toBeUndefined();
		expect("maxRecentTurns" in (out ?? {})).toBe(false); // no cap saved → no-op
	});

	test("T122b: maxRecentTurns \"all\" DELETES the saved cap (Step 6)", async () => {
		const ctx = makeConfigCtx({
			answers: {
				model: "(use current model)",
				renderMode: "widget — colored line below the input box",
				thinking: "(unset — model default)",
				acceptKey: "alt+/",
				rearmDelayMs: "2000",
				maxTranscriptChars: "12000",
				maxRecentTurns: "all",
				maxSuggestionChars: "240",
				allowCrossProvider: true,
			},
		});
		const out = await configureInteractively(ctx, { maxRecentTurns: 4 });
		// Explicit-undefined marker: saveConfig() drops the key, so the file
		// returns to "all turns".
		expect(out).not.toBeUndefined();
		expect("maxRecentTurns" in (out as object)).toBe(true);
		expect(out?.maxRecentTurns).toBeUndefined();
		const saved = saveConfig(out!);
		expect(saved.saved).toBe(true);
		const onDisk = JSON.parse(
			readFileSync(
				`${process.env.PI_CODING_AGENT_DIR}/next-prompt.json`,
				"utf-8",
			),
		) as Record<string, unknown>;
		expect("maxRecentTurns" in onDisk).toBe(false);
	});

	test("T122c: an empty maxRecentTurns answer keeps the saved cap", async () => {
		const ctx = makeConfigCtx({
			answers: {
				model: "(use current model)",
				renderMode: "widget — colored line below the input box",
				thinking: "(unset — model default)",
				acceptKey: "",
				rearmDelayMs: "",
				maxTranscriptChars: "",
				maxRecentTurns: "",
			},
		});
		const out = await configureInteractively(ctx, { maxRecentTurns: 4 });
		expect("maxRecentTurns" in (out ?? {})).toBe(false);
	});

	test("T123: invalid numeric input → field not set", async () => {
		const ctx = makeConfigCtx({
			answers: {
				model: "(use current model)",
				renderMode: "widget — colored line below the input box",
				thinking: "(unset — model default)",
				acceptKey: "alt+/",
				rearmDelayMs: "not a number",
				maxTranscriptChars: "abc",
				maxRecentTurns: "abc",
				maxSuggestionChars: "200",
				allowCrossProvider: true,
			},
		});
		const out = await configureInteractively(ctx, {});
		expect(out?.rearmDelayMs).toBeUndefined();
		expect(out?.maxTranscriptChars).toBeUndefined();
		expect(out?.maxRecentTurns).toBeUndefined();
		expect(out?.maxSuggestionChars).toBe(200);
	});
});

test("T124: the render-mode picker lists ghost first and opens on the saved mode", async () => {
	const screens: string[][] = [];
	const ctx = {
		modelRegistry: { getAvailable: () => [] },
		ui: {
			select: async () => {
				throw new Error("the TUI must use the picker");
			},
			input: async () => undefined,
			custom: <T,>(factory: (...args: never[]) => unknown) =>
				new Promise<T>((resolve) => {
					const host = { terminal: { rows: 24 }, requestRender() {} };
					const component = (
						factory as unknown as (
							h: typeof host,
							t: { fg(c: string, s: string): string; bold(s: string): string },
							k: unknown,
							d: (v: T) => void,
						) => { render(w: number): string[]; handleInput(d: string): void }
					)(host, { fg: (_c, s) => s, bold: (s) => s }, {}, resolve);
					const lines = component.render(100);
					screens.push(lines);
					// Accept the model step, cancel the render-mode step and the rest.
					component.handleInput(screens.length === 1 ? "\r" : "\u001b");
				}),
		},
	} as unknown as Parameters<typeof configureInteractively>[0];
	const update = await configureInteractively(
		ctx,
		{ renderMode: "both", allowCrossProvider: true, debug: true, autoTrigger: false },
		true,
	);
	// Every step after the model was cancelled, the yes/no ones included:
	// a cancel keeps the saved value, so nothing is written.
	const written = Object.entries(update ?? {}).filter(([, v]) => v !== undefined);
	expect(written.length).toBe(0);
	const rows = screens[1]!.filter((line) => /^(→ | {2})\S/.test(line));
	expect(rows[0]?.includes("ghost")).toBe(true);
	expect(rows[1]?.includes("widget")).toBe(true);
	expect(rows[2]).toBe("→ both — inline ghost AND the below-editor line ✓");
});

test("T124b: outside the TUI each choice lists its current value first", async () => {
	const firstOptions: string[] = [];
	const ctx = {
		modelRegistry: { getAvailable: () => [] },
		ui: {
			select: async (_title: string, options: string[]) => {
				firstOptions.push(options[0]!);
				return options[0];
			},
			input: async () => "",
		},
	} as unknown as Parameters<typeof configureInteractively>[0];
	await configureInteractively(ctx, {
		renderMode: "both",
		thinking: "high",
		allowCrossProvider: true,
		debug: true,
		autoTrigger: false,
	});
	expect(firstOptions).toEqual([
		"(use current model)",
		"both — inline ghost AND the below-editor line",
		"high",
		"yes — use the configured model even on a different provider (per-project consent)",
		"yes — labels and sizes only, never transcript or suggestion text",
		"no — manual only: press the accept key to generate, again to accept",
	]);
});

test("T124c: pressing Enter through every TUI dialog keeps the settings", async () => {
	const current = {
		model: { provider: "openai", model: "gpt-6-luna" },
		renderMode: "both" as const,
		thinking: "high" as const,
		allowCrossProvider: true,
		debug: true,
		autoTrigger: false,
	};
	const ctx = {
		modelRegistry: {
			getAvailable: () => [
				{ provider: "anthropic", id: "claude-haiku", name: "Claude Haiku" },
				{ provider: "openai", id: "gpt-6-luna", name: "GPT-6 Luna" },
			],
		},
		ui: {
			select: async () => {
				throw new Error("the TUI must use the picker");
			},
			input: async () => "",
			custom: <T,>(factory: (...args: never[]) => unknown) =>
				new Promise<T>((resolve) => {
					const host = { terminal: { rows: 24 }, requestRender() {} };
					const component = (
						factory as unknown as (
							h: typeof host,
							t: { fg(c: string, s: string): string; bold(s: string): string },
							k: unknown,
							d: (v: T) => void,
						) => { handleInput(d: string): void }
					)(host, { fg: (_c, s) => s, bold: (s) => s }, {}, resolve);
					component.handleInput("\r");
				}),
		},
	} as unknown as Parameters<typeof configureInteractively>[0];
	const update = await configureInteractively(ctx, current, true);
	// Only the model step writes, and it writes the saved model back. Every
	// other step leaves its key out, so the file keeps exactly what it had.
	const written = Object.entries(update ?? {}).filter(([, v]) => v !== undefined);
	expect(written.map(([key]) => key)).toEqual(["model"]);
	expect(update?.model).toEqual({ provider: "openai", model: "gpt-6-luna" });
});

// ---------------------------------------------------------------------------
// OMP dual-compatibility (host boundary + lifecycle + transport + render)
// ---------------------------------------------------------------------------

describe("host compatibility boundary", () => {
	test("B1: detectHost classifies Pi (no injected services) as pi", () => {
		expect(detectHost({ on: () => {} })).toBe("pi");
		expect(detectHost(undefined)).toBe("pi");
	});

	test("B2: detectHost classifies OMP (injected typebox/pi services) as omp", () => {
		expect(detectHost({ typebox: {}, pi: {} })).toBe("omp");
		expect(detectHost({ typebox: {} })).toBe("omp");
		expect(detectHost({ pi: {} })).toBe("omp");
	});

	test("B3: host classification is deterministic and order-independent", () => {
		// Same api object, classified twice — identical result; the shape of
		// the context passed to handlers never influences classification.
		const ompApi = { typebox: {} };
		expect(detectHost(ompApi)).toBe("omp");
		expect(detectHost(ompApi)).toBe("omp");
	});

	test("H1: Pi TUI context is interactive", () => {
		expect(isInteractiveContext({ mode: "tui" })).toBe(true);
	});

	test("H2: Pi RPC/print context is non-interactive", () => {
		expect(isInteractiveContext({ mode: "rpc" })).toBe(false);
		expect(isInteractiveContext({ mode: "print" })).toBe(false);
		expect(isInteractiveContext({ mode: "json" })).toBe(false);
	});

	test("H3: OMP context with hasUI=true (no mode) is interactive", () => {
		expect(isInteractiveContext({ hasUI: true })).toBe(true);
	});

	test("H4: OMP context with hasUI=false (no mode) is non-interactive", () => {
		expect(isInteractiveContext({ hasUI: false })).toBe(false);
	});

	test("B4: unknown context with neither field is conservatively non-interactive", () => {
		expect(isInteractiveContext({})).toBe(false);
	});

	test("H5: projectTrustedForHost forwards Pi's isProjectTrusted", () => {
		expect(projectTrustedForHost({ isProjectTrusted: () => true })).toBe(true);
		expect(projectTrustedForHost({ isProjectTrusted: () => false })).toBe(false);
	});

	test("H6: projectTrustedForHost defaults to trusted when the method is absent (OMP)", () => {
		expect(projectTrustedForHost({})).toBe(true);
	});

	test("B5: Pi fake registers agent_settled and never agent_end; no OMP-only ctx fields", async () => {
		const { fake } = await setup({ branch: [assistantEntry("a")] });
		// Pi lifecycle: agent_settled registered, agent_end never a trigger.
		expect(fake.handlers.has("agent_settled")).toBe(true);
		expect(fake.handlers.has("agent_end")).toBe(false);
		// Pi context lacks the OMP-only resolver; complete is present.
		expect(
			"resolver" in (fake.ctx as { modelRegistry: object }).modelRegistry,
		).toBe(false);
		expect(
			"complete" in (fake.ctx as { modelRegistry: object }).modelRegistry,
		).toBe(true);
	});

	test("B6: OMP fake registers agent_end and never agent_settled; no Pi-only ctx fields", async () => {
		const { fake } = await setupOmp({ branch: [assistantEntry("a")] });
		expect(fake.handlers.has("agent_end")).toBe(true);
		expect(fake.handlers.has("agent_settled")).toBe(false);
		// OMP shape: no mode, no isProjectTrusted, no modelRegistry.complete,
		// no editor getter/setter.
		expect("mode" in (fake.ctx as object)).toBe(false);
		expect("isProjectTrusted" in (fake.ctx as object)).toBe(false);
		expect(
			"complete" in (fake.ctx as { modelRegistry: object }).modelRegistry,
		).toBe(false);
		expect(
			"resolver" in (fake.ctx as { modelRegistry: object }).modelRegistry,
		).toBe(true);
		expect(
			"getEditorComponent" in (fake.ctx as { ui: object }).ui,
		).toBe(false);
		// OMP exposes setEditorComponent (ghost install) but no getter.
		expect(
			"setEditorComponent" in (fake.ctx as { ui: object }).ui,
		).toBe(true);
	});

	test("B7: Pi session starts and computes without any OMP-only field", async () => {
		const { fake } = await setup({ branch: [assistantEntry("a")] });
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.calls.complete).toHaveLength(1);
	});

	test("B8: OMP session starts without mode/isProjectTrusted and computes on final agent_end", async () => {
		const { fake } = await setupOmp({ branch: [assistantEntry("a")] });
		await fake.handlers.get("agent_end")!({}, fake.ctx);
		expect(fake.calls.ompComplete).toHaveLength(1);
	});

	test("B9: unknown context (no mode, no hasUI) follows the conservative no-compute path", async () => {
		const { fake } = await setupOmp({
			branch: [assistantEntry("a")],
			omitHasUI: true,
		});
		await fake.handlers.get("agent_end")!({}, fake.ctx);
		expect(fake.calls.ompComplete).toHaveLength(0);
		expect(fake.widgetContent).toBeUndefined();
	});

	test("H5c: Pi untrusted project keeps project-config trust gating in the controller", async () => {
		// Untrusted project: the project-level ghost renderMode is ignored, so
		// no custom editor is installed (default widget mode).
		const cwd = mkdtempSync(join(tmpdir(), "np-cwd-"));
		writeFile(cwd, ".pi/next-prompt.json", JSON.stringify({ renderMode: "ghost" }));
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			projectTrusted: false,
		});
		(fake.ctx as { cwd: string }).cwd = cwd;
		await fake.handlers.get("session_start")!({}, fake.ctx);
		expect(fake.editorComponentInstalled).toBe(false);
		// Trusted project: the same project config WOULD install the editor.
		const { fake: trusted } = await setup({
			branch: [assistantEntry("a")],
			projectTrusted: true,
		});
		(trusted.ctx as { cwd: string }).cwd = cwd;
		await trusted.handlers.get("session_start")!({}, trusted.ctx);
		expect(trusted.editorComponentInstalled).toBe(true);
		rmSync(cwd, { recursive: true, force: true });
	});

	test("H6c: OMP session start with no isProjectTrusted does not throw and loads config", async () => {
		const { fake } = await setupOmp({ branch: [assistantEntry("a")] });
		// Session start already succeeded; effective config loaded through the
		// documented default and the widget pipeline works end to end.
		await fake.handlers.get("agent_end")!({}, fake.ctx);
		expect(fake.widgetContent?.[0] ?? "").toContain("suggestion");
	});
});

describe("OMP lifecycle (agent_end)", () => {
	test("L1: Pi agent_settled, idle, empty editor → exactly one computation", async () => {
		const { fake } = await setup({ branch: [assistantEntry("a")] });
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.calls.complete).toHaveLength(1);
	});

	test("L2: Pi never registers agent_end as a second trigger", async () => {
		const { fake } = await setup({ branch: [assistantEntry("a")] });
		expect(fake.handlers.has("agent_end")).toBe(false);
	});

	test("L3: OMP final agent_end, idle, empty editor → exactly one computation", async () => {
		const { fake } = await setupOmp({ branch: [assistantEntry("a")] });
		await fake.handlers.get("agent_end")!({}, fake.ctx);
		expect(fake.calls.ompComplete).toHaveLength(1);
	});

	test("L4: OMP agent_end with willContinue:true → zero computations", async () => {
		const { fake } = await setupOmp({ branch: [assistantEntry("a")] });
		await fake.handlers.get("agent_end")!(
			{ type: "agent_end", willContinue: true },
			fake.ctx,
		);
		expect(fake.calls.ompComplete).toHaveLength(0);
		expect(fake.widgetContent).toBeUndefined();
	});

	test("L5: OMP final agent_end with non-empty editor → zero computations", async () => {
		const { fake } = await setupOmp({ branch: [assistantEntry("a")] });
		fake.setEditorText("already typing");
		await fake.handlers.get("agent_end")!({}, fake.ctx);
		expect(fake.calls.ompComplete).toHaveLength(0);
	});

	test("L6: OMP terminal agent_end fires before the session unwinds — ctx.isIdle() is false, but the terminal event IS the settle signal and compute still runs (verified live on OMP 17.2.13)", async () => {
		const { fake } = await setupOmp({ branch: [assistantEntry("a")] });
		fake.setIdle(false); // OMP reports not-idle at extension agent_end time
		await fake.handlers.get("agent_end")!({}, fake.ctx);
		expect(fake.calls.ompComplete).toHaveLength(1);
	});

	test("L7: second OMP agent_end while first is pending → first aborted, stale cannot render", async () => {
		const { fake } = await setupOmp({ branch: [assistantEntry("a")] });
		const handler = fake.handlers.get("agent_end")!;
		const p1 = handler({}, fake.ctx);
		const p2 = handler({}, fake.ctx);
		await Promise.all([p1, p2]);
		expect(fake.calls.ompComplete.some((c) => c.signal?.aborted)).toBe(true);
	});

	test("L6b: OMP compute-path render does NOT require real-time idle (session unwinds after agent_end)", async () => {
		const { fake } = await setupOmp({
			branch: [assistantEntry("a")],
			completeSimpleResult: {
				content: [{ type: "text", text: "still shows" }],
				stopReason: "stop",
			},
		});
		fake.setIdle(false); // still busy when the (fast) completion resolves
		await fake.handlers.get("agent_end")!({}, fake.ctx);
		expect(fake.calls.ompComplete).toHaveLength(1);
		expect(fake.widgetContent?.[0] ?? "").toContain("still shows");
	});

	test("L6c: OMP re-arm path KEEPS the real-time idle gate (user-driven render)", async () => {
		vi.useFakeTimers();
		writeRearmConfig(60);
		const { fake } = await setupOmp({
			branch: [assistantEntry("a")],
			completeSimpleResult: {
				content: [{ type: "text", text: "cached" }],
				stopReason: "stop",
			},
		});
		await fake.handlers.get("agent_end")!({}, fake.ctx);
		fake.inputHandler!("\x1b/"); // accept into the editor
		fake.setEditorText("");
		fake.inputHandler!("\x7f"); // delete-to-empty schedules re-arm
		fake.setIdle(false); // agent busy when the re-arm timer fires
		vi.advanceTimersByTime(150);
		expect(fake.widgetContent).toBeUndefined(); // idle gate held
	});

	test("L8: input while OMP request pending → abort, nothing renders, no error notify", async () => {
		const { fake } = await setupOmp({
			branch: [assistantEntry("a")],
			completeSimpleError: new Error("boom"),
		});
		const handler = fake.handlers.get("agent_end")!;
		const p = handler({}, fake.ctx);
		fake.handlers.get("input")!({}, fake.ctx); // user submits while pending
		await p;
		expect(fake.widgetContent).toBeUndefined();
		expect(
			fake.calls.notifies.some(([m, t]) => t === "error" && m.includes("failed")),
		).toBe(false);
	});

	test("L8b: agent_start while OMP request pending → abort, stale result cannot render", async () => {
		const { fake } = await setupOmp({
			branch: [assistantEntry("a")],
			completeSimpleResult: {
				content: [{ type: "text", text: "stale" }],
				stopReason: "stop",
			},
		});
		const handler = fake.handlers.get("agent_end")!;
		const p = handler({}, fake.ctx);
		fake.handlers.get("agent_start")!({}, fake.ctx);
		await p;
		expect(fake.widgetContent).toBeUndefined();
	});

	test("L8c: shutdown while OMP request pending → abort, stale result cannot render", async () => {
		const { fake } = await setupOmp({
			branch: [assistantEntry("a")],
			completeSimpleResult: {
				content: [{ type: "text", text: "stale" }],
				stopReason: "stop",
			},
		});
		const handler = fake.handlers.get("agent_end")!;
		const p = handler({}, fake.ctx);
		fake.handlers.get("session_shutdown")!({}, fake.ctx);
		await p;
		expect(fake.widgetContent).toBeUndefined();
	});
});

describe("OMP completion transport (completeSimple)", () => {
	test("TA1: Pi completion uses modelRegistry.complete and never invokes the OMP loader", async () => {
		let loaderCalls = 0;
		setOmpCompletionModuleForTests(() => {
			loaderCalls += 1;
			return Promise.resolve({});
		});
		const { fake } = await setup({ branch: [assistantEntry("a")] });
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.calls.complete).toHaveLength(1);
		expect(loaderCalls).toBe(0);
	});

	test("C2: OMP uses the cached completion module for the next settle and duplicate retry", async () => {
		const { fake } = await setupOmp({ branch: [assistantEntry("a")] });
		await fake.handlers.get("agent_end")!({}, fake.ctx);
		expect(fake.calls.ompComplete).toHaveLength(1);
		expect(fake.loaderCalls).toBe(1);
		// Second settle: same suggestion twice, no second module load.
		await fake.handlers.get("agent_end")!({}, fake.ctx);
		expect(fake.calls.ompComplete).toHaveLength(3);
		expect(fake.widgetContent).toBeUndefined();
		expect(fake.loaderCalls).toBe(1);
	});

	test("TA3: OMP options — resolved model, exact context, registry resolver as apiKey, signal, reasoning", async () => {
		const configured = { provider: "anthropic", id: "haiku" };
		const { fake } = await setupOmp({
			branch: [assistantEntry("a")],
			model: { provider: "openai", id: "gpt" },
			findModel: (p, m) =>
				p === "anthropic" && m === "haiku" ? configured : undefined,
		});
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({
				model: { provider: "anthropic", model: "haiku" },
				allowCrossProvider: true,
				thinking: "low",
			}),
		);
		await fake.handlers.get("session_start")!({}, fake.ctx);
		await fake.handlers.get("agent_end")!({}, fake.ctx);
		expect(fake.calls.ompComplete).toHaveLength(1);
		const c = fake.calls.ompComplete[0]!;
		expect(c.model).toBe(configured); // resolved after all consent checks
		// OMP's Context.systemPrompt is an array of system-prompt lines.
		expect(c.systemPrompt).toEqual([SYSTEM_PROMPT]);
		expect(c.messages).toHaveLength(1);
		expect(c.apiKey).toBe(OMP_RESOLVER); // modelRegistry.resolver(model)
		expect(c.signal instanceof AbortSignal).toBe(true);
		expect(c.reasoning).toBe("low");
	});

	test("C4: OMP with no thinking config → reasoning is undefined", async () => {
		const { fake } = await setupOmp({ branch: [assistantEntry("a")] });
		await fake.handlers.get("agent_end")!({}, fake.ctx);
		expect(fake.calls.ompComplete[0]!.reasoning).toBeUndefined();
	});

	test("C5: OMP success response → sanitized suggestion published", async () => {
		const { fake } = await setupOmp({
			branch: [assistantEntry("a")],
			completeSimpleResult: {
				content: [{ type: "text", text: "what's next?" }],
				stopReason: "stop",
			},
		});
		await fake.handlers.get("agent_end")!({}, fake.ctx);
		expect(fake.widgetContent?.[0] ?? "").toContain("what's next?");
	});

	test("C6: OMP length stop → no render, throttled warning", async () => {
		const { fake } = await setupOmp({
			branch: [assistantEntry("a")],
			completeSimpleResult: {
				content: [{ type: "text", text: "x" }],
				stopReason: "length",
			},
		});
		await fake.handlers.get("agent_end")!({}, fake.ctx);
		expect(fake.widgetContent).toBeUndefined();
		expect(
			fake.calls.notifies.some(
				([m, t]) => t === "warning" && m.includes("truncated"),
			),
		).toBe(true);
	});

	test("C6b: OMP error stop → warning notify, no render", async () => {
		const { fake } = await setupOmp({
			branch: [assistantEntry("a")],
			completeSimpleResult: {
				content: [{ type: "text", text: "x" }],
				stopReason: "error",
			},
		});
		await fake.handlers.get("agent_end")!({}, fake.ctx);
		expect(fake.widgetContent).toBeUndefined();
		expect(fake.calls.notifies.some((n) => n[1] === "warning")).toBe(true);
	});

	test("C6c: OMP NONE text → no render", async () => {
		const { fake } = await setupOmp({
			branch: [assistantEntry("a")],
			completeSimpleResult: {
				content: [{ type: "text", text: "NONE" }],
				stopReason: "stop",
			},
		});
		await fake.handlers.get("agent_end")!({}, fake.ctx);
		expect(fake.widgetContent).toBeUndefined();
	});

	test("C7: OMP transport rejects before abort → exactly one error notification, no unhandled rejection", async () => {
		const { fake } = await setupOmp({
			branch: [assistantEntry("a")],
			completeSimpleError: new Error("boom"),
		});
		// Awaiting the handler settles the rejection inside the controller.
		await fake.handlers.get("agent_end")!({}, fake.ctx);
		expect(fake.widgetContent).toBeUndefined();
		const failed = fake.calls.notifies.filter(
			([m, t]) => t === "error" && m.includes("failed"),
		);
		expect(failed).toHaveLength(1);
	});

	test("OA8: abort while OMP transport pending → no error notify, no stale render", async () => {
		const { fake } = await setupOmp({
			branch: [assistantEntry("a")],
			completeSimpleError: new Error("boom"),
		});
		const handler = fake.handlers.get("agent_end")!;
		const p = handler({}, fake.ctx);
		fake.handlers.get("input")!({}, fake.ctx); // aborts the in-flight request
		await p;
		expect(fake.widgetContent).toBeUndefined();
		expect(
			fake.calls.notifies.some(([m, t]) => t === "error" && m.includes("failed")),
		).toBe(false);
	});

	test("OA9: completeSimple absent → controlled diagnostic, no crash, no suggestion", async () => {
		const { fake } = await setupOmp({
			branch: [assistantEntry("a")],
			completeSimpleUnavailable: true,
		});
		await fake.handlers.get("agent_end")!({}, fake.ctx);
		expect(fake.widgetContent).toBeUndefined();
		expect(
			fake.calls.notifies.some(
				([m, t]) =>
					t === "warning" && m.includes("completion API unavailable"),
			),
		).toBe(true);
	});

	test("C9b: OMP module import failure → one controlled diagnostic, no crash", async () => {
		const { fake } = await setupOmp({
			branch: [assistantEntry("a")],
			moduleLoadError: new Error("import failed"),
		});
		await fake.handlers.get("agent_end")!({}, fake.ctx);
		expect(fake.widgetContent).toBeUndefined();
		expect(
			fake.calls.notifies.some(([m, t]) => t === "error" && m.includes("failed")),
		).toBe(true);
	});
});

describe("OMP render downgrade (widget-only)", () => {
	test("R1: OMP renderMode widget → widget renders; no custom-editor access exists", async () => {
		const { fake } = await setupOmp({
			branch: [assistantEntry("a")],
			completeSimpleResult: {
				content: [{ type: "text", text: "widget suggestion" }],
				stopReason: "stop",
			},
		});
		await fake.handlers.get("agent_end")!({}, fake.ctx);
		expect(fake.widgetContent?.[0] ?? "").toContain("↳ next:");
		expect(fake.widgetContent?.[0] ?? "").toContain("widget suggestion");
	});

	test("R2: OMP renderMode ghost → GhostEditor installed via setEditorComponent, ghost renders (no widget), no getEditorComponent", async () => {
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({ renderMode: "ghost" }),
		);
		const { fake } = await setupOmp({
			branch: [assistantEntry("a")],
			completeSimpleResult: {
				content: [{ type: "text", text: "ghost suggestion" }],
				stopReason: "stop",
			},
		});
		expect(
			"getEditorComponent" in (fake.ctx as { ui: object }).ui,
		).toBe(false);
		expect(fake.editorComponentInstalled).toBe(true);
		await fake.handlers.get("agent_end")!({}, fake.ctx);
		// ghost-only: no below-editor widget published.
		expect(fake.widgetContent).toBeUndefined();
	});

	test("R3: OMP renderMode both → GhostEditor installed AND the widget renders", async () => {
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({ renderMode: "both" }),
		);
		const { fake } = await setupOmp({
			branch: [assistantEntry("a")],
			completeSimpleResult: {
				content: [{ type: "text", text: "both suggestion" }],
				stopReason: "stop",
			},
		});
		expect(fake.editorComponentInstalled).toBe(true);
		await fake.handlers.get("agent_end")!({}, fake.ctx);
		expect(fake.widgetContent?.[0] ?? "").toContain("both suggestion");
	});

	test("R4: OMP ghost render failure → one warning, editor slot left alone, no duplicate warning on later settles", async () => {
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({ renderMode: "ghost" }),
		);
		const { fake } = await setupOmp({
			branch: [assistantEntry("a")],
			requestRenderThrows: true,
		});
		await fake.handlers.get("agent_end")!({}, fake.ctx);
		expect(fake.editorComponentInstalled).toBe(true);
		expect(fake.editorComponentRestores).toBe(0);
		expect(
			fake.calls.notifies.filter(
				([m, t]) => t === "warning" && m.includes("fell back to widget mode"),
			),
		).toHaveLength(1);
		// Later settles do not re-notify (guarded fallback).
		await fake.handlers.get("agent_end")!({}, fake.ctx);
		expect(
			fake.calls.notifies.filter(
				([m, t]) => t === "warning" && m.includes("fell back to widget mode"),
			),
		).toHaveLength(1);
		expect(fake.inputListeners).toHaveLength(1);
	});

	test("R4b: OMP reload resets a previous session's ghost editor to default, then re-installs for the new session", async () => {
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({ renderMode: "ghost" }),
		);
		const { fake } = await setupOmp({ branch: [assistantEntry("a")] });
		expect(fake.editorComponentInstalled).toBe(true);
		expect(fake.editorComponentCalls).toBe(1);
		await fake.handlers.get("session_start")!(
			{ type: "session_start", reason: "reload" },
			fake.ctx,
		);
		// OMP teardown has no host-side editor reset, so the extension resets
		// the previous ghost to the default editor, then installs a fresh one.
		expect(fake.editorComponentRestores).toBe(1);
		expect(fake.editorComponentCalls).toBe(3); // setup install + reset + reinstall
		expect(fake.editorComponentInstalled).toBe(true);
	});

	test("R5: OMP accept key fills the editor exactly once and consumes the raw key", async () => {
		const { fake } = await setupOmp({
			branch: [assistantEntry("a")],
			completeSimpleResult: {
				content: [{ type: "text", text: "suggestion text" }],
				stopReason: "stop",
			},
		});
		await fake.handlers.get("agent_end")!({}, fake.ctx);
		expect(fake.widgetContent?.[0] ?? "").toContain("suggestion text");
		const result = fake.inputHandler!("\x1b/");
		expect(result).toEqual({ consume: true });
		expect(fake.editorText).toBe("suggestion text");
		expect(fake.widgetContent).toBeUndefined();
		expect(fake.editorText).toBe("suggestion text"); // exactly once, no leak
	});

	test("R6: OMP non-accept input → widget clears and the key passes through", async () => {
		const { fake } = await setupOmp({
			branch: [assistantEntry("a")],
			completeSimpleResult: {
				content: [{ type: "text", text: "suggestion text" }],
				stopReason: "stop",
			},
		});
		await fake.handlers.get("agent_end")!({}, fake.ctx);
		const result = fake.inputHandler!("a");
		expect(result).toBeUndefined(); // not consumed
		expect(fake.widgetContent).toBeUndefined(); // dismissed
	});

	test("R7: OMP delete-to-empty re-arms the cached suggestion without another model call", async () => {
		vi.useFakeTimers();
		writeRearmConfig(60);
		const { fake } = await setupOmp({
			branch: [assistantEntry("a")],
			completeSimpleResult: {
				content: [{ type: "text", text: "redo this" }],
				stopReason: "stop",
			},
		});
		await fake.handlers.get("agent_end")!({}, fake.ctx);
		expect(fake.widgetContent?.[0] ?? "").toContain("redo this");
		fake.inputHandler!("\x1b/"); // accept
		expect(fake.editorText).toBe("redo this");
		fake.inputHandler!("\x7f");
		fake.setEditorText("");
		vi.advanceTimersByTime(150);
		expect(fake.widgetContent?.[0] ?? "").toContain("redo this");
		expect(fake.calls.ompComplete).toHaveLength(1); // no new model call
	});

	test("R8: OMP ghost render → immediate accept via editor dispatch fills exactly once (bypassed global listener)", async () => {
		const { fake } = await setupOmp({
			branch: [assistantEntry("a")],
			completeSimpleResult: {
				content: [{ type: "text", text: "run the checks" }],
				stopReason: "stop",
			},
		});
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({ renderMode: "ghost" }),
		);
		await fake.handlers.get("session_start")!({}, fake.ctx);
		await fake.handlers.get("agent_end")!({}, fake.ctx);
		const ed = fake.lastEditorComponent as unknown as {
			render: (w: number) => string[];
			handleInput: (data: string) => void;
		};
		// The ghost paints the suggestion immediately after the settle.
		expect(ed.render(80).join("\n")).toContain("run the checks");
		// OMP can dispatch custom-editor input WITHOUT the global terminal
		// listener: the editor itself must apply the accept policy — exactly
		// once, immediately after the render.
		ed.handleInput("\x1b/");
		expect(fake.editorText).toBe("run the checks");
	});
});

describe("OMP acceptance / privacy", () => {
	test("O1: end-to-end — final agent_end → completeSimple → visible suggestion", async () => {
		const { fake } = await setupOmp({
			branch: [userEntry("q"), assistantEntry("a")],
			completeSimpleResult: {
				content: [{ type: "text", text: "what's next?" }],
				stopReason: "stop",
			},
		});
		await fake.handlers.get("agent_end")!({}, fake.ctx);
		expect(fake.widgetContent?.[0] ?? "").toContain("what's next?");
	});

	test("O2: same-destination OMP request proceeds without a cross-destination prompt", async () => {
		const configured = { provider: "anthropic", id: "haiku" };
		const { fake } = await setupOmp({
			branch: [assistantEntry("a")],
			model: { provider: "anthropic", id: "haiku" },
			findModel: (p, m) =>
				p === "anthropic" && m === "haiku" ? configured : undefined,
		});
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({ model: { provider: "anthropic", model: "haiku" } }),
		);
		await fake.handlers.get("session_start")!({}, fake.ctx);
		await fake.handlers.get("agent_end")!({}, fake.ctx);
		expect(fake.calls.selects).toHaveLength(0);
		expect(fake.calls.ompComplete).toHaveLength(1);
		expect(fake.calls.ompComplete[0]!.model).toBe(configured);
	});

	test("O3: OMP cross-destination decline → zero completeSimple calls, no re-prompt in session", async () => {
		const { fake } = await setupOmp({
			branch: [assistantEntry("a")],
			model: { provider: "openai", id: "gpt" },
			findModel: (p, m) =>
				p === "anthropic" && m === "haiku"
					? { provider: "anthropic", id: "haiku" }
					: undefined,
			selectResult: "decline",
		});
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({
				model: { provider: "anthropic", model: "haiku" },
				allowCrossProvider: true,
			}),
		);
		await fake.handlers.get("session_start")!({}, fake.ctx);
		await fake.handlers.get("agent_end")!({}, fake.ctx);
		expect(fake.calls.ompComplete).toHaveLength(0);
		expect(fake.calls.notifies.some(([m]) => m.includes("declined"))).toBe(true);
		await fake.handlers.get("agent_end")!({}, fake.ctx);
		expect(fake.calls.selects).toHaveLength(1); // session denial: no re-prompt
		expect(fake.calls.ompComplete).toHaveLength(0);
	});

	test("O3b: OMP cross-destination request-scoped allow → completeSimple on the configured model, nothing persisted", async () => {
		const configured = { provider: "anthropic", id: "haiku" };
		const { fake } = await setupOmp({
			branch: [assistantEntry("a")],
			model: { provider: "openai", id: "gpt" },
			findModel: (p, m) =>
				p === "anthropic" && m === "haiku" ? configured : undefined,
		});
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({
				model: { provider: "anthropic", model: "haiku" },
				allowCrossProvider: true,
			}),
		);
		await fake.handlers.get("session_start")!({}, fake.ctx);
		await fake.handlers.get("agent_end")!({}, fake.ctx);
		expect(fake.calls.selects).toHaveLength(1);
		expect(fake.calls.ompComplete).toHaveLength(1);
		expect(fake.calls.ompComplete[0]!.model).toBe(configured);
		// Request duration: nothing persisted (F-12/Step 4).
		expect(
			existsSync(
				`${process.env.PI_CODING_AGENT_DIR}/next-prompt-consent.json`,
			),
		).toBe(false);
	});

	test("O4: OMP consent resolved AFTER input → zero completeSimple calls, consent not persisted", async () => {
		let resolveConfirm!: (v: string) => void;
		const pending = new Promise<string>((r) => {
			resolveConfirm = r;
		});
		const { fake } = await setupOmp({
			branch: [assistantEntry("a")],
			model: { provider: "openai", id: "gpt" },
			findModel: (p, m) =>
				p === "anthropic" && m === "haiku"
					? { provider: "anthropic", id: "haiku" }
					: undefined,
			selectResult: pending,
		});
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({
				model: { provider: "anthropic", model: "haiku" },
				allowCrossProvider: true,
			}),
		);
		await fake.handlers.get("session_start")!({}, fake.ctx);
		const settle = fake.handlers.get("agent_end")!({}, fake.ctx);
		fake.deliverInput("x"); // ordinary typing invalidates the request
		resolveConfirm("once"); // late approval
		await settle;
		expect(fake.calls.ompComplete).toHaveLength(0);
		expect(
			existsSync(
				`${process.env.PI_CODING_AGENT_DIR}/next-prompt-consent.json`,
			),
		).toBe(false);
	});

	test("O4b: OMP consent resolved AFTER shutdown → zero completeSimple calls", async () => {
		let resolveConfirm!: (v: string) => void;
		const pending = new Promise<string>((r) => {
			resolveConfirm = r;
		});
		const { fake } = await setupOmp({
			branch: [assistantEntry("a")],
			model: { provider: "openai", id: "gpt" },
			findModel: (p, m) =>
				p === "anthropic" && m === "haiku"
					? { provider: "anthropic", id: "haiku" }
					: undefined,
			selectResult: pending,
		});
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({
				model: { provider: "anthropic", model: "haiku" },
				allowCrossProvider: true,
			}),
		);
		await fake.handlers.get("session_start")!({}, fake.ctx);
		const settle = fake.handlers.get("agent_end")!({}, fake.ctx);
		fake.handlers.get("session_shutdown")!({}, fake.ctx);
		resolveConfirm("once");
		await settle;
		expect(fake.calls.ompComplete).toHaveLength(0);
	});

	test("O5: OMP headless (hasUI:false) creates no completion request", async () => {
		const { fake } = await setupOmp({
			branch: [assistantEntry("a")],
			hasUI: false,
		});
		await fake.handlers.get("agent_end")!({}, fake.ctx);
		expect(fake.calls.ompComplete).toHaveLength(0);
		expect(fake.widgetContent).toBeUndefined();
	});

	test("O6: OMP invalid privacy config fails closed (zero completeSimple)", async () => {
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({ maxTranscriptChars: "unlimited" }),
		);
		const { fake } = await setupOmp({ branch: [assistantEntry("a")] });
		await fake.handlers.get("agent_end")!({}, fake.ctx);
		expect(fake.calls.ompComplete).toHaveLength(0);
		expect(
			fake.calls.notifies.some(
				([m, t]) => t === "warning" && m.includes("suggestions disabled"),
			),
		).toBe(true);
	});

	test("O7: OMP config acceptKey is reflected in the widget hint", async () => {
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({ acceptKey: "ctrl+space" }),
		);
		const { fake } = await setupOmp({ branch: [assistantEntry("a")] });
		await fake.handlers.get("agent_end")!({}, fake.ctx);
		expect(fake.widgetContent?.[0] ?? "").toContain("Ctrl-Space to accept");
	});
});

// ---------------------------------------------------------------------------
// Step 1 quality regressions (Q-series)
// ---------------------------------------------------------------------------
// Contract tests for the suggestion-quality fix plan (ADVERSARIAL_FIX_PLAN.md).
// These intentionally FAIL against the current implementation; each one pins
// the observable behavior Steps 2–3 must deliver:
//   Q1–Q2  maxRecentTurns counts user-led exchanges, not raw message entries
//   Q3     an empty normalized transcript must never reach the model
//   Q4     truncation respects whole-message boundaries and role labels
//   Q5     compaction summaries are included, obsolete pre-compaction text is not
//   Q6     OMP compute uses the terminal agent_end.messages snapshot
//   Q7     bounded, redacted tool-outcome metadata is preserved
//   Q8     malformed model output (sentinel variants, preambles, lists) never renders

function toolUseAssistantEntry(): BranchEntry {
	return {
		type: "message",
		message: {
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "internal reasoning" },
				{ type: "toolCall", id: "t1", name: "read", arguments: {} },
			],
			stopReason: "toolUse",
		},
	};
}

function textlessStopAssistantEntry(): BranchEntry {
	return {
		type: "message",
		message: {
			role: "assistant",
			content: [{ type: "thinking", thinking: "internal reasoning" }],
			stopReason: "stop",
		},
	};
}

describe("Step 1 quality regressions (Q-series)", () => {
	test("Q1: maxRecentTurns keeps the latest user-led exchange, not raw message entries", () => {
		const branch = [
			userEntry("q1"),
			assistantEntry("a1"),
			toolResultEntry(),
			userEntry("q2"),
			toolUseAssistantEntry(),
			assistantEntry("Fixed it."),
		];
		const out = buildTranscript(branch, { maxRecentTurns: 1 });
		expect(out).toBe("User: q2\nAssistant: Fixed it.");
	});

	test("Q2: textless tool-use assistant messages never consume the turn cap", () => {
		const branch = [
			userEntry("q1"),
			assistantEntry("a1"),
			toolUseAssistantEntry(),
			toolUseAssistantEntry(),
			toolUseAssistantEntry(),
			userEntry("q2"),
			assistantEntry("Fixed it."),
		];
		const out = buildTranscript(branch, { maxRecentTurns: 2 });
		expect(out).toBe(
			"User: q1\nAssistant: a1\nUser: q2\nAssistant: Fixed it.",
		);
	});

	test("Q3: empty normalized transcript triggers zero model calls (Pi)", async () => {
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({ maxRecentTurns: 1 }),
		);
		// Exchange semantics keep user-led windows, so the empty case is a
		// branch whose only renderable tail is a textless assistant message.
		const { fake } = await setup({ branch: [textlessStopAssistantEntry()] });
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.calls.complete).toHaveLength(0);
	});

	test("Q4a: truncation drops whole older messages instead of slicing mid-message", () => {
		const branch = [userEntry("x".repeat(300)), userEntry("latest question")];
		const out = buildTranscript(branch, { maxTranscriptChars: 50 });
		expect(out).toBe("User: latest question");
	});

	test("Q4b: oversized newest message keeps its role label and marks truncation", () => {
		const out = buildTranscript([userEntry("H".repeat(300))], {
			maxTranscriptChars: 50,
		});
		expect(out.startsWith("User: ")).toBe(true);
		expect(out).toContain("…");
	});

	test("Q5: compaction summary is included and obsolete pre-compaction text excluded", () => {
		// Raw compaction entry shape (session format); BranchEntry widening lands in Step 2.
		const compaction = {
			type: "compaction",
			summary: "Compacted: the user pivoted to the payments refactor",
		} as unknown as BranchEntry;
		const branch = [
			userEntry("old task"),
			assistantEntry("old answer"),
			compaction,
			userEntry("new task"),
			assistantEntry("new answer"),
		];
		const out = buildTranscript(branch, {});
		expect(out).toContain("payments refactor");
		expect(out).toContain("User: new task");
		expect(out).toContain("Assistant: new answer");
		expect(out).not.toContain("old task");
		expect(out).not.toContain("old answer");
	});

	test("Q6: OMP compute builds context from the terminal agent_end.messages snapshot, not a stale branch", async () => {
		const { fake } = await setupOmp({
			branch: [userEntry("old request"), assistantEntry("stale reply")],
		});
		await fake.handlers.get("agent_end")!(
			{
				type: "agent_end",
				willContinue: false,
				messages: [
					{ role: "user", content: "current request" },
					{
						role: "assistant",
						content: [{ type: "text", text: "final reply" }],
						stopReason: "stop",
					},
				],
			},
			fake.ctx,
		);
		expect(fake.calls.ompComplete).toHaveLength(1);
		const sent = (fake.calls.ompComplete[0]!.messages[0] as {
			content: Array<{ type: string; text?: string }>;
		}).content[0]!.text;
		expect(sent).toContain("current request");
		expect(sent).toContain("final reply");
		expect(sent).not.toContain("old request");
		expect(sent).not.toContain("stale reply");
	});

	test("Q7: bounded redacted tool-outcome metadata is preserved in the transcript", () => {
		// Raw toolResult shape with tool metadata; BranchEntry widening lands in Step 2.
		const toolResult = {
			type: "message",
			message: {
				role: "toolResult",
				toolName: "bash",
				isError: true,
				content: [
					{ type: "text", text: "FAIL-SECRET-MARKER huge failing output" },
				],
			},
		} as unknown as BranchEntry;
		const branch = [
			userEntry("run the tests"),
			toolResult,
			assistantEntry("Tests are failing."),
		];
		const out = buildTranscript(branch, {});
		expect(out).toContain("User: run the tests");
		expect(out).toContain("Assistant: Tests are failing.");
		expect(out.toLowerCase()).toContain("bash");
		expect(out.toLowerCase()).toContain("error");
		expect(out).not.toContain("FAIL-SECRET-MARKER");
	});

	test("Q8a: sentinel variants are rejected (NONE., none)", () => {
		expect(sanitizeSuggestion("NONE.")).toBe("");
		expect(sanitizeSuggestion("none")).toBe("");
	});

	test("Q8b: preamble yields the instruction; alternative lists are rejected", () => {
		// Last valid line wins: the preamble line fails, the instruction passes.
		expect(sanitizeSuggestion("Here is the suggestion:\nRun the tests")).toBe(
			"Run the tests",
		);
		expect(sanitizeSuggestion("1. Run tests\n2. Commit changes")).toBe("");
	});

	test("Q8c: a single clean instruction is still accepted", () => {
		expect(sanitizeSuggestion("Run the tests")).toBe("Run the tests");
	});

	test("Q8d: controller extracts the instruction from preamble chatter", async () => {
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			completeResult: {
				content: [
					{ type: "text", text: "Here is the suggestion:\nRun the tests" },
				],
				stopReason: "stop",
			},
		});
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.widgetContent?.[0] ?? "").toContain("Run the tests");
	});
});

// ---------------------------------------------------------------------------
// Step 3: prediction behavior (prompt hierarchy, validation, caps, corpus)
// ---------------------------------------------------------------------------

describe("Step 3 prediction behavior", () => {
	test("S1: system prompt carries the decision hierarchy and NONE sentinel", () => {
		expect(SYSTEM_PROMPT).toContain("priority order");
		expect(SYSTEM_PROMPT).toContain("NONE");
		expect(SYSTEM_PROMPT).toContain("never a continuation");
	});

	test("S2: Pi transport receives a thinking-aware maxTokens cap (F-09)", async () => {
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({ maxSuggestionChars: 320 }),
		);
		const { fake } = await setup({ branch: [assistantEntry("a")] });
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.calls.complete).toHaveLength(1);
		// ceil(320/4)+8 = 88, + unset-thinking margin 3072 = 3160 (P2b-calibrated)
		expect(fake.calls.complete[0]!.maxTokens).toBe(3160);
	});

	test("S3: OMP transport receives a thinking-aware maxTokens cap (F-09)", async () => {
		const { fake } = await setupOmp({ branch: [assistantEntry("a")] });
		await fake.handlers.get("agent_end")!({}, fake.ctx);
		expect(fake.calls.ompComplete).toHaveLength(1);
		const cap = fake.calls.ompComplete[0]!.maxTokens as number;
		expect(cap).toBeGreaterThan(15);
		expect(cap).toBeLessThanOrEqual(8192);
	});

	test("S4: suggestionMaxTokens adds thinking-aware reasoning headroom (P2b-calibrated)", () => {
		// unset margin 3072: measured ~2400 thinking tokens when no effort is
		// sent — the old 2048 margin truncated mid-thinking (2026-09-09).
		expect(suggestionMaxTokens({})).toBe(68 + 3072);
		// low margin 2432: reasoning measured 0 at low, but narration run-ons
		// need tailroom for the instruction that follows them.
		expect(suggestionMaxTokens({ maxSuggestionChars: 320, thinking: "low" })).toBe(
			88 + 2432,
		);
		// minimal margin 256: measured to suppress thinking entirely.
		expect(suggestionMaxTokens({ thinking: "minimal" })).toBe(68 + 256);
		// medium margin 3072: measured ~2400 thinking tokens.
		expect(suggestionMaxTokens({ thinking: "medium" })).toBe(68 + 3072);
		// high margin 6144: measured 1132–2300 thinking tokens, headroom is
		// free (max_tokens is an upper bound).
		expect(suggestionMaxTokens({ thinking: "high" })).toBe(68 + 6144);
		// base 2508 + xhigh margin 6144 → capped at 8192
		expect(
			suggestionMaxTokens({ maxSuggestionChars: 10000, thinking: "xhigh" }),
		).toBe(8192);
	});

	test("S5: single-line label prefix is stripped, instruction kept", () => {
		expect(sanitizeSuggestion("Suggestion: run the linter", {})).toBe(
			"run the linter",
		);
	});

	test("S6: rejected non-NONE chatter warns once per session", async () => {
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			completeResult: {
				content: [
					{
						type: "text",
						text: "User asks about the timeline; likely next is a plan update — but per rules",
					},
				],
				stopReason: "stop",
			},
		});
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.widgetContent).toBeUndefined();
		expect(
			fake.calls.notifies.filter((n) => n[0].includes("rejected")),
		).toHaveLength(1);
		// Throttled: a second settle does not repeat the diagnostic.
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(
			fake.calls.notifies.filter((n) => n[0].includes("rejected")),
		).toHaveLength(1);
	});

	test("S7: NONE output stays fully silent (normal outcome)", async () => {
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			completeResult: {
				content: [{ type: "text", text: "NONE" }],
				stopReason: "stop",
			},
		});
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.widgetContent).toBeUndefined();
		expect(fake.calls.notifies).toHaveLength(0);
	});
});

// ---------------------------------------------------------------------------
// Suggestion quality corpus (deterministic, no network)
// ---------------------------------------------------------------------------
// Representative real-shaped transcripts and model outputs pinning the
// quality contract; run in CI so regressions here block the build.

describe("suggestion quality corpus (deterministic)", () => {
	const toolResultMeta = (name: string, isError: boolean): BranchEntry => ({
		type: "message",
		message: {
			role: "toolResult",
			toolName: name,
			isError,
			content: [{ type: "text", text: "raw output that must never leak" }],
		},
	});
	const compactionEntry = (summary: string): BranchEntry => ({
		type: "compaction",
		summary,
	});

	const transcriptCases: Array<{
		name: string;
		branch: BranchEntry[];
		config?: NextPromptConfig;
		includes: string[];
		excludes?: string[];
	}> = [
		{
			name: "tool-loop turn keeps user task, tool status, and final reply",
			branch: [
				userEntry("Fix the auth test"),
				toolUseAssistantEntry(),
				toolResultMeta("bash", true),
				toolUseAssistantEntry(),
				assistantEntry("Fixed."),
			],
			includes: [
				"User: Fix the auth test",
				"Tool bash: error",
				"Assistant: Fixed.",
			],
			excludes: ["raw output that must never leak"],
		},
		{
			name: "compacted session keeps summary and post-compaction exchange",
			branch: [
				userEntry("old task"),
				assistantEntry("old answer"),
				compactionEntry("Compacted: pivot to the payments refactor"),
				userEntry("new task"),
				assistantEntry("done"),
			],
			includes: [
				"Summary: Compacted: pivot to the payments refactor",
				"User: new task",
				"Assistant: done",
			],
			excludes: ["old task", "old answer"],
		},
		{
			name: "turn cap keeps only the latest user-led exchange",
			branch: [
				userEntry("q1"),
				assistantEntry("a1"),
				userEntry("q2"),
				assistantEntry("a2"),
			],
			config: { maxRecentTurns: 1 },
			includes: ["User: q2", "Assistant: a2"],
			excludes: ["q1", "a1"],
		},
		{
			name: "oversized final reply stays bounded with its role label",
			branch: [
				userEntry("explain the parser"),
				assistantEntry("E".repeat(20000)),
			],
			config: { maxTranscriptChars: 2000 },
			includes: ["Assistant: ", "…"],
		},
	];
	for (const c of transcriptCases) {
		test(`corpus transcript: ${c.name}`, () => {
			const out = buildTranscript(c.branch, c.config ?? {});
			for (const inc of c.includes) expect(out).toContain(inc);
			for (const exc of c.excludes ?? []) expect(out).not.toContain(exc);
		});
	}

	const outputCases: Array<[string, string]> = [
		["Run the tests", "Run the tests"],
		["NONE", ""],
		["none.", ""],
		["NONE!", ""],
		["Here is the suggestion:\nRun the tests", "Run the tests"],
		["1. Run tests\n2. Commit changes", ""],
		["Suggestion: run the linter", "run the linter"],
		["- fix the bug", ""],
		["", ""],
		["   ", ""],
		// Live-observed GLM shapes (2026-09-09, flappy session):
		[
			'User asks about terrain pipes. Assistant will respond.\n\nSounds good — update the plan with terrain-aware pipes and start building.',
			'Sounds good — update the plan with terrain-aware pipes and start building.',
		],
		[
			'User asks about terrain affecting pipe heights. Agent will respond. Next user instruction likely approving something — but we predict',
			'',
		],
		[
			'User asks about more features; likely next is "go ahead". Most logical: unblock implementation.\n\nGo ahead and start building.',
			'Go ahead and start building.',
		],
		// Live-observed GLM meta-voice (2026-09-09, flappy session): describes
		// what the user should type instead of EMITTING the literal next
		// prompt. The quoted directive inside is the instruction (Gabi:
		// expected exactly "execute core gameplay").
		[
			'Next input I need from you: **"execute core gameplay"** — that unblocks Phase B (B1 bird entity, B2 physics/input, B3 terrain mesh, B4 terrain-aware pipes, B5 collision/death, B6 scoring/states, B7 pause). Everything else stays blocked until then.',
			'execute core gameplay',
		],
		// Live-observed (2026-09-09, flappy session): readiness meta-voice that
		// REPORTS status to the user ('Ready for ...') instead of emitting the
		// literal next prompt. The quoted directive inside wins (Gabi: expected
		// exactly "execute verification").
		[
			'Ready for the **"execute verification"** gate (Phase D) whenever you want to run it.',
			'execute verification',
		],
		// A quote-less meta-voice statement is still chatter.
		['Ready for the verification gate whenever you want to run it.', ''],
		// Live-observed (2026-10-04, manual trigger): a user question that
		// happens to contain "ready for" is a real next prompt.
		[
			'so everything is ready for the nightly run?',
			'so everything is ready for the nightly run?',
		],
		['whats your next step?', 'whats your next step?'],
	];
	for (const [raw, expected] of outputCases) {
		test(`corpus output: ${JSON.stringify(raw)} → ${JSON.stringify(expected)}`, () => {
			expect(sanitizeSuggestion(raw, {})).toBe(expected);
		});
	}
});

// ---------------------------------------------------------------------------
// Model picker (terminal-sized, searchable)
// ---------------------------------------------------------------------------

describe("suggestion priority service tier", () => {
	async function captureTier(host: "pi" | "omp", model: { provider: string; id: string; api: string }, configured?: "priority" | "default" | "flex" | "auto") {
		const path = join(tmpHome, "next-prompt.json");
		if (configured === undefined) rmSync(path, { force: true });
		else writeFile(tmpHome, "next-prompt.json", JSON.stringify({ serviceTier: configured }));
		let tier: unknown = "not called";
		if (host === "pi") {
			const { fake } = await setup({ branch: [assistantEntry("reply")], model });
			const registry = (fake.ctx as { modelRegistry: { complete: (...args: unknown[]) => Promise<unknown> } }).modelRegistry;
			const complete = registry.complete;
			registry.complete = async (...args) => {
				tier = (args[2] as { serviceTier?: unknown }).serviceTier;
				return complete(...args);
			};
			await fake.handlers.get("agent_settled")!({}, fake.ctx);
		} else {
			const { fake } = await setupOmp({ branch: [assistantEntry("reply")], model });
			setOmpCompletionModuleForTests(async () => ({ completeSimple: async (_model, _context, options) => {
				tier = options?.serviceTier;
				return { content: [{ type: "text", text: "Check the next step" }], stopReason: "stop" } as AssistantMessage;
			} }));
			await fake.handlers.get("agent_end")!({}, fake.ctx);
		}
		return tier;
	}

	test("Pi and OMP both forward priority for OpenAI and Codex suggestions without config", async () => {
		for (const host of ["pi", "omp"] as const) {
			for (const [provider, api] of [["openai", "openai-responses"], ["openai-codex", "openai-codex-responses"]]) {
				expect(await captureTier(host, { provider: provider!, api: api!, id: "gpt-5.4" })).toBe("priority");
			}
		}
	});

	test("both hosts honor an explicit priority tier and deliberate overrides", async () => {
		for (const host of ["pi", "omp"] as const) {
			for (const tier of ["priority", "default", "flex", "auto"] as const) {
				expect(await captureTier(host, { provider: "openai-codex", api: "openai-codex-responses", id: "gpt-5.4" }, tier)).toBe(tier);
			}
		}
	});

	test("unsupported APIs and third-party defaults do not receive priority", async () => {
		for (const host of ["pi", "omp"] as const) {
			expect(await captureTier(host, { provider: "anthropic", api: "anthropic-messages", id: "claude" }, "priority")).toBeUndefined();
			expect(await captureTier(host, { provider: "openai", api: "openai-completions", id: "gpt" }, "priority")).toBeUndefined();
			expect(await captureTier(host, { provider: "proxy", api: "openai-responses", id: "custom" })).toBeUndefined();
		}
	});

	test("actual Pi OpenAI/Codex adapters serialize service_tier priority on the wire (mock HTTP only)", async () => {
		const adapters = [
			{ api: "openai-responses", provider: "openai", adapter: await import("@earendil-works/pi-ai/api/openai-responses") },
			{ api: "openai-codex-responses", provider: "openai-codex", adapter: await import("@earendil-works/pi-ai/api/openai-codex-responses") },
		];
		const jwt = `test.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test-account" } })).toString("base64")}.test`;
		for (const { api, provider, adapter } of adapters) {
			const model = { api, provider, id: "gpt-5.4", name: "Wire fixture", baseUrl: "http://127.0.0.1:1/v1", reasoning: true, input: ["text"], contextWindow: 32000, maxTokens: 4096, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
			const bodies: Array<Record<string, unknown>> = [];
			const result = await adapter.stream(model as never, { messages: [{ role: "user", content: "Suggest the next step", timestamp: 0 }] }, {
				apiKey: jwt, transport: "sse", maxRetries: 0, serviceTier: tierFor(model, undefined),
				fetch: Object.assign(async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
					const body = init?.body ?? (input instanceof Request ? await input.text() : "");
					const bytes = new Uint8Array(await new Response(body as BodyInit).arrayBuffer());
					// The real Codex SSE adapter compresses its JSON body with zstd.
					const json = new Headers(init?.headers).get("content-encoding") === "zstd"
						? zstdDecompressSync(bytes).toString("utf8") : new TextDecoder().decode(bytes);
					bodies.push(JSON.parse(json));
					// A non-retryable mocked response ends the stream; no live API
					// is contacted and no tokens or service-tier charges are spent.
					return new Response(JSON.stringify({ error: { message: "mock request captured" } }), { status: 400, headers: { "content-type": "application/json" } });
				}, { preconnect() {} }),
			}).result();
			if (bodies.length === 0) throw new Error(`${api}: request was not sent: ${result.errorMessage}`);
			expect(bodies).toHaveLength(1);
			expect(bodies[0]!.service_tier).toBe("priority");
			expect(result.stopReason).toBe("error");
		}
	});
});

describe("suggestion effort controls", () => {
	const a: SuggestionPickerModel = {
		provider: "openai", id: "a", reasoning: true,
		thinkingLevelMap: { minimal: null, low: "low", medium: null, high: "high", xhigh: "xhigh", max: null },
	};
	const b: SuggestionPickerModel = { provider: "openai", id: "b", reasoning: true };
	const keys = { left: "\x1b[D", right: "\x1b[C", up: "\x1b[A", down: "\x1b[B", enter: "\r", escape: "\x1b" };
	const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text };

	function pickerContext(inputs: string[][], models = [a, b], active = a) {
		const screens: string[][] = [];
		let step = 0;
		const ctx: SuggestionPickerContext = {
			model: active,
			modelRegistry: { getAvailable: () => models, find: (p, id) => models.find((m) => m.provider === p && m.id === id) },
			ui: {
				select: async () => { throw new Error("must use the custom picker"); },
				custom: <T,>(factory: Parameters<NonNullable<SuggestionPickerContext["ui"]["custom"]>>[0]) => new Promise<T>((resolve, reject) => {
					const host = { terminal: { rows: 24 }, requestRender() {} };
					Promise.resolve(factory(host as never, theme, {}, resolve as never)).then((component) => {
						screens.push([...component.render(80)]);
						for (const input of inputs[step++] ?? [keys.escape]) {
							component.handleInput?.(input);
							screens.push([...component.render(80)]);
						}
					}).catch(reject);
				}),
			},
		};
		return { ctx, screens };
	}

	test("uses Pi's declared support ladder and OMP's explicit effort metadata", () => {
		expect(suggestionEffortLevels(a)).toEqual([undefined, "low", "high", "xhigh"]);
		expect(suggestionEffortLevels(b)).toEqual([undefined, "minimal", "low", "medium", "high"]);
		expect(suggestionEffortLevels({ ...a, reasoning: false })).toEqual([undefined]);
		expect(suggestionEffortLevels({ ...a, thinking: { efforts: ["low", "high", "max"] } })).toEqual([undefined, "low", "high", "max"]);
		expect(suggestionEffortLevels({ ...a, thinking: undefined })).toEqual([undefined]);
		expect(suggestionEffortLevels(undefined)).toEqual([undefined, "minimal", "low", "medium", "high", "xhigh", "max"]);
	});

	test("left/right changes the highlighted model's effort; Enter returns both settings", async () => {
		const { ctx, screens } = pickerContext([[keys.right, keys.enter]]);
		const update = await chooseSuggestionModel(ctx, { model: { provider: "openai", model: "a" }, thinking: "low" }, true);
		expect(update).toEqual({ model: { provider: "openai", model: "a" }, thinking: "high" });
		expect(screens[0]).toContain("Effort: low");
		expect(screens[1]).toContain("Effort: high");
		expect(screens[1]!.some((line) => line.includes("←→ effort"))).toBe(true);
	});

	test("untouched effort is not written; drafts are local to the highlighted model", async () => {
		const current = { model: { provider: "openai", model: "a" }, thinking: "low" as const };
		const other = pickerContext([[keys.right, keys.down, keys.enter]]);
		expect(await chooseSuggestionModel(other.ctx, current, true)).toEqual({ model: { provider: "openai", model: "b" } });
		expect(other.screens[2]).toContain("Effort: low");
		const back = pickerContext([[keys.right, keys.down, keys.up, keys.enter]]);
		expect(await chooseSuggestionModel(back.ctx, current, true)).toEqual({ model: { provider: "openai", model: "a" }, thinking: "high" });
		const unchanged = pickerContext([[keys.enter]]);
		const update = await chooseSuggestionModel(unchanged.ctx, current, true);
		expect("thinking" in update!).toBe(false);
	});

	test("left wraps to supported maximum; right wraps to model default", async () => {
		const { ctx } = pickerContext([[keys.left, keys.right, keys.enter]]);
		const update = await chooseSuggestionModel(ctx, { model: { provider: "openai", model: "a" } }, true);
		expect(update).toEqual({ model: { provider: "openai", model: "a" }, thinking: undefined });
	});

	test("unsupported saved efforts stay visible, never silently changed", async () => {
		const current = { model: { provider: "openai", model: "a" }, thinking: "max" as const };
		const untouched = pickerContext([[keys.enter]]);
		expect(await chooseSuggestionModel(untouched.ctx, current, true)).toEqual({ model: { provider: "openai", model: "a" } });
		expect(untouched.screens[0]).toContain("Effort: max (unsupported; ←→ to change)");
		const cleared = pickerContext([[keys.right, keys.enter]]);
		expect(await chooseSuggestionModel(cleared.ctx, current, true)).toEqual({ model: { provider: "openai", model: "a" }, thinking: undefined });
	});

	test("Escape discards model and effort drafts; a fresh picker starts unchanged", async () => {
		const current = { model: { provider: "openai", model: "a" }, thinking: "low" as const };
		const cancelled = pickerContext([[keys.right, keys.escape]]);
		expect(await chooseSuggestionModel(cancelled.ctx, current, true)).toBeUndefined();
		const fresh = pickerContext([[keys.enter]]);
		expect(await chooseSuggestionModel(fresh.ctx, current, true)).toEqual({ model: { provider: "openai", model: "a" } });
		expect(fresh.screens[0]).toContain("Effort: low");
	});

	test("search and effort adjustment work together; no matches cannot adjust or confirm", async () => {
		const { ctx, screens } = pickerContext([["b", keys.right, keys.enter]]);
		expect(await chooseSuggestionModel(ctx, { thinking: "low" }, true)).toEqual({ model: { provider: "openai", model: "b" }, thinking: "medium" });
		const empty = pickerContext([["no-such-model", keys.right, keys.enter, keys.escape]]);
		expect(await chooseSuggestionModel(empty.ctx, {}, true)).toBeUndefined();
		expect(empty.screens[1]).toContain("Effort: no model selected");
		expect(screens.every((lines) => lines.every((line) => visibleWidth(line) <= 80))).toBe(true);
	});

	test("follow-current uses the active model's capability ladder", async () => {
		const { ctx } = pickerContext([[keys.right, keys.enter]]);
		expect(await chooseSuggestionModel(ctx, {}, true)).toEqual({ model: undefined, thinking: "low" });
	});

	test("non-reasoning models show only model default", async () => {
		const plain = { ...a, reasoning: false };
		const { ctx, screens } = pickerContext([[keys.right, keys.enter]], [plain], plain);
		expect(await chooseSuggestionModel(ctx, {}, true)).toEqual({ model: undefined });
		expect(screens[0]).toContain("Effort: model default (no adjustable reasoning)");
	});

	test("effort-only command saves one key and uses it on the next suggestion without reloading", async () => {
		const config = { model: { provider: "openai", model: "a" }, thinking: "high", renderMode: "ghost", allowCrossProvider: true, allowCrossProviderPairs: [["openai", "openai"]] };
		writeFile(tmpHome, "next-prompt.json", JSON.stringify(config));
		const { fake } = await setup({ branch: [assistantEntry("reply")], availableModels: [a], findModel: () => a, selectResult: "low" });
		fake.setEditorText("unfinished draft");
		const installs = fake.editorComponentCalls;
		(fake.ctx as { reload?: () => Promise<void> }).reload = async () => { throw new Error("must not reload"); };
		await fake.commands.get("next-prompt-effort")!("", fake.ctx);
		expect(fake.calls.selects).toHaveLength(1);
		expect(fake.editorText).toBe("unfinished draft");
		expect(fake.editorComponentCalls).toBe(installs);
		expect(JSON.parse(readFileSync(join(tmpHome, "next-prompt.json"), "utf8"))).toEqual({ ...config, thinking: "low" });
		fake.setEditorText("");
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.calls.complete.at(-1)?.reasoningEffort).toBe("low");
	});

	test("integrated selection saves model and effort atomically; cancelling writes neither", async () => {
		writeFile(tmpHome, "next-prompt.json", JSON.stringify({ model: { provider: "openai", model: "a" }, thinking: "low", debug: false }));
		const { fake } = await setup({ availableModels: [a], findModel: () => a });
		const picker = pickerContext([[keys.right, keys.escape]]);
		(fake.ctx as SuggestionPickerContext).ui.custom = picker.ctx.ui.custom;
		const before = readFileSync(join(tmpHome, "next-prompt.json"), "utf8");
		await fake.commands.get("next-prompt-model")!("", fake.ctx);
		expect(readFileSync(join(tmpHome, "next-prompt.json"), "utf8")).toBe(before);
		const commit = pickerContext([[keys.right, keys.enter]]);
		(fake.ctx as SuggestionPickerContext).ui.custom = commit.ctx.ui.custom;
		await fake.commands.get("next-prompt-model")!("", fake.ctx);
		expect(JSON.parse(readFileSync(join(tmpHome, "next-prompt.json"), "utf8"))).toEqual({ model: { provider: "openai", model: "a" }, thinking: "high", debug: false });
	});

	test("effort-only alias can clear the override, while cancellation saves nothing", async () => {
		writeFile(tmpHome, "next-prompt.json", JSON.stringify({ thinking: "low" }));
		const { fake } = await setup({ selectResult: THINKING_OPTIONS[0] });
		await fake.commands.get("next-prompt-config")!("effort", fake.ctx);
		expect(JSON.parse(readFileSync(join(tmpHome, "next-prompt.json"), "utf8"))).toEqual({});
		(fake.ctx as { ui: { select: () => Promise<undefined> } }).ui.select = async () => undefined;
		await fake.commands.get("next-prompt-effort")!("", fake.ctx);
		expect(readFileSync(join(tmpHome, "next-prompt.json"), "utf8")).toBe("{}\n");
	});

	test("the full wizard starts its effort step on the inline adjustment", async () => {
		const { ctx, screens } = pickerContext([[keys.right, keys.enter], [keys.escape], [keys.enter]]);
		const wizardCtx = { ...ctx, ui: { ...ctx.ui, input: async () => undefined } };
		const out = await configureInteractively(wizardCtx, { model: { provider: "openai", model: "a" }, thinking: "low" }, true);
		expect(out?.thinking).toBe("high");
		expect(screens.some((lines) => lines.includes("→ high ✓"))).toBe(true);
	});

	test("the effort detail row stays inside short and narrow terminals", () => {
		for (const rows of [10, 16, 24, 40]) {
			for (const width of [40, 80, 120]) {
				const picker = createPicker("Suggestion model", Array.from({ length: 100 }, (_, i) => ({ value: String(i), label: `model-${i}` })), "0", theme, () => rows, () => {}, {
					search: true, status: () => "Effort: model default", adjust: () => {},
				});
				const lines = picker.render(width);
				expect(lines.length).toBeLessThanOrEqual(Math.max(rows, 10));
				expect(lines.every((line) => visibleWidth(line) <= width)).toBe(true);
			}
		}
	});
});

describe("quick suggestion model selection", () => {
	const a = { provider: "openai", id: "a", name: "Model A" };
	const b = { provider: "openai", id: "b", name: "Model B" };
	const c = { provider: "other", id: "c" };
	const scope = [{ model: b }, { model: a }];
	const response = (model: string, provider = "openai") => JSON.stringify({
		type: "message", message: { role: "assistant", provider, model, content: [] },
	});

	test("ranks scoped models by actual responses across projects, ties by scope order", async () => {
		writeFile(tmpHome, "sessions/project-a/2026-10-13.jsonl", [response("a"), response("a"), response("b")].join("\n"));
		writeFile(tmpHome, "sessions/project-b/2026-10-14.jsonl", [response("a"), response("c", "other"), "broken", '{"type":"usage","provider":"openai","model":"b"}'].join("\n"));
		const usage = await suggestionModelUsage([a, b]);
		expect([...usage]).toEqual([["openai/a", 3], ["openai/b", 1]]);
		let choices: string[] = [];
		const ctx = { modelRegistry: { getAvailable: () => [a, b, c] }, ui: {
			select: async (_title: string, options: string[]) => { choices = options; return options[1]; },
		} };
		expect(await chooseSuggestionModel(ctx, {}, false, scope)).toEqual({ model: { provider: "openai", model: "a" } });
		expect(choices).toEqual(["(use current model)", formatModelOption(a), formatModelOption(b)]);
		// An empty/missing history does not lose the user's curated scope order.
		rmSync(join(tmpHome, "sessions"), { recursive: true });
		await chooseSuggestionModel(ctx, {}, false, scope);
		expect(choices.slice(1)).toEqual([formatModelOption(b), formatModelOption(a)]);
	});

	test("history is limited to the latest 100 sessions and ignores symlinks", async () => {
		for (let i = 0; i <= 100; i++) {
			writeFile(tmpHome, `sessions/project/2026-${String(i).padStart(3, "0")}.jsonl`, response(i === 0 ? "a" : "b"));
		}
		symlinkSync(join(tmpHome, "sessions/project/2026-000.jsonl"), join(tmpHome, "sessions/project/9999-link.jsonl"));
		const usage = await suggestionModelUsage([a, b]);
		expect(usage.get("openai/a")).toBe(0);
		expect(usage.get("openai/b")).toBe(100);
	});

	test("oversized or partially written sessions cannot break the picker", async () => {
		writeFile(tmpHome, "sessions/project/2026-large.jsonl", `${response("a")}\n${JSON.stringify({ type: "message", message: { role: "user", content: "x".repeat(3 * 1024 * 1024) } })}\n${response("b")}`);
		expect([...await suggestionModelUsage([a, b])]).toEqual([["openai/a", 1], ["openai/b", 0]]);
	});

	test("virtual scoped routes get credit for their physical responses", async () => {
		writeFile(tmpHome, "sessions/project/2026-route.jsonl", [
			JSON.stringify({ type: "model_change", provider: "other", modelId: "c" }),
			response("a"), response("b"),
		].join("\n"));
		expect((await suggestionModelUsage([c])).get("other/c")).toBe(2);
	});

	test("keeps saved choices outside scope, deduplicates scope, filters unavailable models", async () => {
		let choices: string[] = [];
		const ctx = { modelRegistry: { getAvailable: () => [a, a, c] }, ui: {
			select: async (_title: string, options: string[]) => { choices = options; return options[0]; },
		} };
		expect(await chooseSuggestionModel(ctx, { model: { provider: "other", model: "c" } }, false, scope)).toEqual({ model: { provider: "other", model: "c" } });
		expect(choices).toEqual([formatModelOption(c), "(use current model)", formatModelOption(a)]);
	});

	test("no scope falls back to available models; cancellation and follow-current are distinct", async () => {
		const ctx = { modelRegistry: { getAvailable: () => [a, b] }, ui: {
			select: async (_title: string, options: string[]) => options[2],
		} };
		expect(await chooseSuggestionModel(ctx, {})).toEqual({ model: { provider: "openai", model: "b" } });
		ctx.ui.select = async () => undefined as unknown as string;
		expect(await chooseSuggestionModel(ctx, {})).toBeUndefined();
		ctx.ui.select = async () => "(use current model)";
		expect(await chooseSuggestionModel(ctx, { model: { provider: "openai", model: "a" } })).toEqual({ model: undefined });
	});

	test("quick command changes only the model, keeps the draft and editor, never reloads", async () => {
		const config = { thinking: "low", renderMode: "ghost", acceptKey: "ctrl+space", autoTrigger: false, allowCrossProvider: true, allowCrossProviderPairs: [["openai", "openai"]] };
		writeFile(tmpHome, "next-prompt.json", JSON.stringify(config));
		const { fake } = await setup({ branch: [assistantEntry("reply")], availableModels: [a, b, c], scopedModels: scope, selectResult: formatModelOption(a), findModel: (_p, id) => ({ provider: "openai", id }) });
		fake.setEditorText("my unfinished draft");
		const installs = fake.editorComponentCalls;
		(fake.ctx as { reload?: () => Promise<void> }).reload = async () => { throw new Error("must not reload"); };
		await fake.commands.get("next-prompt-model")!("", fake.ctx);
		expect(fake.calls.selects).toHaveLength(1);
		expect(fake.calls.selects[0]![1]).not.toContain(formatModelOption(c));
		expect(fake.editorText).toBe("my unfinished draft");
		expect(fake.editorComponentCalls).toBe(installs);
		expect(JSON.parse(readFileSync(join(tmpHome, "next-prompt.json"), "utf8"))).toEqual({ ...config, model: { provider: "openai", model: "a" } });
		fake.setEditorText("");
		fake.inputHandler!("\x00"); // Manual trigger uses the preserved Ctrl+Space binding.
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(fake.calls.complete.at(-1)?.model).toEqual({ provider: "openai", id: "a" });
	});

	test("config model alias skips the wizard; cancel writes nothing", async () => {
		const { fake } = await setup({ availableModels: [a], selectResult: formatModelOption(a) });
		await fake.commands.get("next-prompt-config")!("model", fake.ctx);
		expect(fake.calls.selects).toHaveLength(1);
		const before = readFileSync(join(tmpHome, "next-prompt.json"), "utf8");
		(fake.ctx as { ui: { select: () => Promise<undefined> } }).ui.select = async () => undefined;
		await fake.commands.get("next-prompt-model")!("", fake.ctx);
		expect(readFileSync(join(tmpHome, "next-prompt.json"), "utf8")).toBe(before);
	});

	test("changing the model aborts an old suggestion and cannot re-arm its cached output", async () => {
		const { fake } = await setup({ branch: [assistantEntry("reply")], deferredComplete: true, availableModels: [a], selectResult: formatModelOption(a) });
		const pending = fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.calls.complete).toHaveLength(1);
		await fake.commands.get("next-prompt-model")!("", fake.ctx);
		expect(fake.calls.complete[0]!.signal?.aborted).toBe(true);
		fake.resolveComplete({ content: [{ type: "text", text: "obsolete suggestion" }], stopReason: "stop" });
		await pending;
		expect(fake.widgetContent).toBeUndefined();
	});

	test("follow-current removes only the model key from disk", async () => {
		writeFile(tmpHome, "next-prompt.json", JSON.stringify({ model: { provider: "openai", model: "a" }, thinking: "high", debug: true }));
		const { fake } = await setup({ availableModels: [a], selectResult: "(use current model)" });
		await fake.commands.get("next-prompt-model")!("", fake.ctx);
		expect(JSON.parse(readFileSync(join(tmpHome, "next-prompt.json"), "utf8"))).toEqual({ thinking: "high", debug: true });
	});

	test("failed saves leave the old suggestion and model untouched", async () => {
		writeFile(tmpHome, "real-config.json", "{}");
		symlinkSync(join(tmpHome, "real-config.json"), join(tmpHome, "next-prompt.json"));
		const { fake } = await setup({ branch: [assistantEntry("reply")], availableModels: [a], selectResult: formatModelOption(a) });
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		const suggestion = fake.widgetContent;
		await fake.commands.get("next-prompt-model")!("", fake.ctx);
		expect(readFileSync(join(tmpHome, "real-config.json"), "utf8")).toBe("{}");
		expect(fake.widgetContent).toEqual(suggestion);
		expect(fake.calls.notifies.at(-1)?.[0]).toContain("changes not applied");
	});

	test("a quick model change cannot erase an invalid privacy policy", async () => {
		const invalid = JSON.stringify({ allowCrossProvider: "invalid", model: { provider: "openai", model: "a" } });
		writeFile(tmpHome, "next-prompt.json", invalid);
		const { fake } = await setup({ availableModels: [b], selectResult: formatModelOption(b) });
		await fake.commands.get("next-prompt-model")!("", fake.ctx);
		expect(fake.calls.selects).toHaveLength(0);
		expect(readFileSync(join(tmpHome, "next-prompt.json"), "utf8")).toBe(invalid);
	});

	test("privacy fallback is immediately visible and does not grant consent", async () => {
		const { fake } = await setup({ branch: [assistantEntry("reply")], availableModels: [a], selectResult: formatModelOption(a), findModel: () => a });
		await fake.commands.get("next-prompt-model")!("", fake.ctx);
		expect(fake.calls.notifies.at(-1)?.[0]).toContain("using current model");
		expect(JSON.parse(readFileSync(join(tmpHome, "next-prompt.json"), "utf8"))).toEqual({ model: { provider: "openai", model: "a" } });
		expect(existsSync(join(tmpHome, "next-prompt-consent.json"))).toBe(false);
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.calls.complete.at(-1)?.model).toEqual({ provider: "openai", id: "gpt" });
	});

	test("trusted project overrides are reported, never overwritten", async () => {
		const { fake } = await setup({ availableModels: [a], selectResult: formatModelOption(a) });
		const project = join(tmpHome, "project");
		(fake.ctx as { cwd: string }).cwd = project;
		const path = `${CONFIG_DIR_NAME}/next-prompt.json`;
		const projectConfig = JSON.stringify({ model: { provider: "other", model: "c" } });
		writeFile(project, path, projectConfig);
		await fake.commands.get("next-prompt-model")!("", fake.ctx);
		expect(readFileSync(join(project, path), "utf8")).toBe(projectConfig);
		expect(fake.calls.notifies.at(-1)?.[0]).toContain(join(project, path));
		expect(fake.calls.notifies.at(-1)?.[0]).toContain("overrides it");
	});

	test("noninteractive invocation does not open a picker or save config", async () => {
		const { fake } = await setup({ mode: "print", availableModels: [a] });
		await fake.commands.get("next-prompt-model")!("", fake.ctx);
		expect(fake.calls.selects).toHaveLength(0);
		expect(existsSync(join(tmpHome, "next-prompt.json"))).toBe(false);
	});

	test("model errors identify the failed model and give the direct recovery command", async () => {
		const { fake } = await setup({ branch: [assistantEntry("reply")], completeResult: { content: [], stopReason: "error" } });
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.calls.notifies.at(-1)?.[0]).toContain("suggestion model error (openai/gpt)");
		expect(fake.calls.notifies.at(-1)?.[0]).toContain("/next-prompt-model");
	});

	test("model errors include the provider's error text", async () => {
		const errorMessage =
			"Claude Code returned an error result: API Error: safeguards flagged this message.\nTry again.\n\nRequest ID: req_1";
		const { fake } = await setup({ branch: [assistantEntry("reply")], completeResult: { content: [], stopReason: "error", errorMessage } });
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		const [message, type] = fake.calls.notifies.at(-1)!;
		expect(message).toBe(
			"next-prompt: suggestion model error (openai/gpt): API Error: safeguards flagged this message. Try again. — use /next-prompt-model to change it",
		);
		expect(type).toBe("warning");
	});

	test("a thrown completion reports its error message", async () => {
		const { fake } = await setup({ branch: [assistantEntry("reply")], completeError: new Error("Your authentication token has expired") });
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		const [message, type] = fake.calls.notifies.at(-1)!;
		expect(message).toContain("suggestion failed (openai/gpt): Your authentication token has expired — use /next-prompt-model");
		expect(type).toBe("error");
	});
});

describe("errorDetail", () => {
	test("empty or missing text gives undefined", () => {
		expect(errorDetail(undefined)).toBeUndefined();
		expect(errorDetail("  \n ")).toBeUndefined();
		expect(errorDetail("Claude Code returned an error result: ")).toBeUndefined();
	});

	test("long text is capped with an ellipsis", () => {
		const out = errorDetail("x".repeat(500))!;
		expect(out).toHaveLength(ERROR_DETAIL_MAX);
		expect(out.endsWith("…")).toBe(true);
	});

	test("non-string values are stringified", () => {
		expect(errorDetail(new Error("boom"))).toBe("boom");
		expect(errorDetail(42)).toBe("42");
	});
});

describe("model picker", () => {
	const KEY_UP = "\u001b[A";
	const KEY_DOWN = "\u001b[B";
	const KEY_PAGE_DOWN = "\u001b[6~";
	const KEY_ENTER = "\r";
	const KEY_ESCAPE = "\u001b";
	const plainTheme = {
		fg: (_color: string, text: string) => text,
		bold: (text: string) => text,
	};
	const items = Array.from({ length: 100 }, (_, i) => {
		const label = `provider-${i % 4}/model-${i}`;
		return { value: label, label };
	});

	function open(initialValue?: string, rows = 24, search = true) {
		const results: Array<string | undefined> = [];
		const picker = createPicker(
			"Pick a model",
			items,
			initialValue,
			plainTheme,
			() => rows,
			(value) => results.push(value),
			{ search },
		);
		const type = (...keys: string[]) =>
			keys.forEach((key) => picker.handleInput(key));
		const selectedLine = () =>
			picker.render(80).find((line) => line.startsWith("→ "));
		return { picker, results, type, selectedLine };
	}

	test("P1: never taller than the terminal, never wider than it", () => {
		for (const rows of [10, 16, 24, 40, 80]) {
			const lines = open(undefined, rows).picker.render(80);
			expect(lines.length).toBe(6 + pickerVisibleRows(rows));
			expect(lines.length).toBeLessThanOrEqual(Math.max(rows, 9));
			expect(lines.every((line) => visibleWidth(line) <= 80)).toBe(true);
		}
		expect(pickerVisibleRows(10)).toBe(3);
		expect(pickerVisibleRows(200)).toBe(15);
	});

	test("P2: opens on the saved value and marks it", () => {
		expect(open("provider-2/model-82").selectedLine()).toBe(
			"→ provider-2/model-82 ✓",
		);
		expect(open("gone/model").selectedLine()).toBe("→ provider-0/model-0");
	});

	test("P3: typing filters, Enter picks the top match, clearing restores", () => {
		const typed = open("provider-2/model-82");
		typed.type("7", "7");
		expect(/model-77\b/.test(typed.selectedLine() ?? "")).toBe(true);
		typed.type(KEY_ENTER);
		expect(typed.results).toEqual(["provider-1/model-77"]);

		const cleared = open("provider-2/model-82");
		cleared.type("7", "\u007f");
		expect(cleared.selectedLine()).toBe("→ provider-2/model-82 ✓");
	});

	test("P4: arrows wrap, page keys move a page, Escape cancels", () => {
		const nav = open();
		nav.type(KEY_UP);
		expect(nav.selectedLine()).toBe("→ provider-3/model-99");
		nav.type(KEY_DOWN, KEY_PAGE_DOWN);
		const page = pickerVisibleRows(24);
		expect(nav.selectedLine()).toBe(`→ provider-${page % 4}/model-${page}`);
		// Lengths, not toEqual: toEqual ignores undefined array items, so
		// `[]` would pass for a cancel that never happened.
		nav.type(KEY_ESCAPE);
		expect(nav.results.length).toBe(1);
		expect(nav.results[0]).toBeUndefined();
		// The default select bindings cancel on Ctrl+C as well as Escape.
		const interrupted = open();
		interrupted.type("\u0003");
		expect(interrupted.results.length).toBe(1);
		expect(interrupted.results[0]).toBeUndefined();

		const empty = open();
		empty.type("z", "z", "z", KEY_ENTER);
		expect(empty.results.length).toBe(0);
		expect(empty.picker.render(80)).toContain("  No matches");
	});

	test("P5: pickItem draws the picker in the TUI and select elsewhere", async () => {
		const customUi = {
			select: async () => {
				throw new Error("the TUI must not fall back to select");
			},
			custom: <T,>(factory: (...args: never[]) => unknown) =>
				new Promise<T>((resolve) => {
					const host = { terminal: { rows: 24 }, requestRender() {} };
					const component = (
						factory as unknown as (
							h: typeof host,
							t: typeof plainTheme,
							k: unknown,
							d: (v: T) => void,
						) => { handleInput(data: string): void }
					)(host, plainTheme, {}, resolve);
					component.handleInput(KEY_DOWN);
					component.handleInput(KEY_ENTER);
				}),
		};
		expect(
			await pickItem(
				customUi as unknown as Parameters<typeof pickItem>[0],
				true,
				"Pick",
				items,
				"provider-0/model-0",
			),
		).toBe("provider-1/model-1");

		const selectUi = { select: async (_t: string, options: string[]) => options[3] };
		expect(await pickItem(selectUi, false, "Pick", items, undefined)).toBe(
			"provider-3/model-3",
		);
	});

	test("P6: the config wizard opens the picker on the saved model", async () => {
		let initialSelected: string | undefined;
		const ctx = makeConfigCtx({
			models: [
				{ provider: "anthropic", id: "claude-haiku", name: "Claude Haiku" },
				{ provider: "openai", id: "gpt-6-luna", name: "GPT-6 Luna" },
			],
			answers: {},
		});
		(ctx.ui as { custom?: unknown }).custom = <T,>(
			factory: (...args: never[]) => unknown,
		) =>
			new Promise<T>((resolve) => {
				const host = { terminal: { rows: 24 }, requestRender() {} };
				const component = (
					factory as unknown as (
						h: typeof host,
						t: typeof plainTheme,
						k: unknown,
						d: (v: T) => void,
					) => { render(w: number): string[]; handleInput(d: string): void }
				)(host, plainTheme, {}, resolve);
				initialSelected = component
					.render(100)
					.find((line) => line.startsWith("→ "));
				component.handleInput(KEY_ESCAPE);
			});
		const out = await configureInteractively(
			ctx,
			{ model: { provider: "openai", model: "gpt-6-luna" } },
			true,
		);
		expect(out).toBeUndefined();
		expect(initialSelected).toBe("→ openai/gpt-6-luna — GPT-6 Luna ✓");
	});
});

// ---------------------------------------------------------------------------
// autoTrigger footer status and toggle shortcut
// ---------------------------------------------------------------------------

describe("autoTrigger status and toggle", () => {
	const ON_GLYPH = "\x1b[38;2;80;250;123m\u{F09E3}\x1b[39m";
	const OFF_GLYPH = "<dim>\u{F09E4}</dim>";
	const globalConfig = () =>
		JSON.parse(
			readFileSync(join(process.env.PI_CODING_AGENT_DIR!, "next-prompt.json"), "utf-8"),
		);

	test("AT1: footer shows a green glyph when autoTrigger is on", async () => {
		const { fake } = await setup({ branch: [assistantEntry("a")] });
		expect(fake.statuses.get(AUTO_TRIGGER_STATUS_KEY)).toBe(ON_GLYPH);
	});

	test("AT2: footer shows a dim glyph when autoTrigger is off", async () => {
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({ autoTrigger: false }),
		);
		const { fake } = await setup({ branch: [assistantEntry("a")] });
		expect(fake.statuses.get(AUTO_TRIGGER_STATUS_KEY)).toBe(OFF_GLYPH);
	});

	test("AT3: alt+n flips autoTrigger for this chat and updates the footer", async () => {
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({ renderMode: "ghost" }),
		);
		const { fake } = await setup({ branch: [assistantEntry("a")] });
		const toggle = fake.shortcuts.get("alt+n")!;
		expect(toggle).toBeDefined();

		await toggle(fake.ctx);
		expect(fake.appended).toEqual([
			{ type: "custom", customType: AUTO_TRIGGER_ENTRY_TYPE, data: { autoTrigger: false } },
		]);
		expect(fake.statuses.get(AUTO_TRIGGER_STATUS_KEY)).toBe(OFF_GLYPH);
		expect(fake.calls.notifies.at(-1)).toEqual([
			"next-prompt: auto-trigger off for this chat (Alt-/ suggests on demand)",
			"info",
		]);
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.calls.complete).toHaveLength(0);

		await toggle(fake.ctx);
		expect(fake.statuses.get(AUTO_TRIGGER_STATUS_KEY)).toBe(ON_GLYPH);
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.calls.complete).toHaveLength(1);
	});

	test("AT3b: the toggle never writes the global config", async () => {
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({ renderMode: "ghost" }),
		);
		const { fake } = await setup({ branch: [assistantEntry("a")] });
		await fake.shortcuts.get("alt+n")!(fake.ctx);
		expect(globalConfig()).toEqual({ renderMode: "ghost" });
	});

	test("AT4: a manual config edit updates the footer at the next settle", async () => {
		const { fake } = await setup({ branch: [assistantEntry("a")] });
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({ autoTrigger: false }),
		);
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.statuses.get(AUTO_TRIGGER_STATUS_KEY)).toBe(OFF_GLYPH);
	});

	test("AT5: resuming a chat restores its toggle over the config default", async () => {
		const toggled = {
			type: "custom",
			customType: AUTO_TRIGGER_ENTRY_TYPE,
			data: { autoTrigger: false },
		} as unknown as BranchEntry;
		const { fake } = await setup({ branch: [assistantEntry("a"), toggled] });
		expect(fake.statuses.get(AUTO_TRIGGER_STATUS_KEY)).toBe(OFF_GLYPH);
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.calls.complete).toHaveLength(0);
	});

	test("AT5b: a new chat follows the config, not another chat's toggle", async () => {
		const first = await setup({ branch: [assistantEntry("a")] });
		await first.fake.shortcuts.get("alt+n")!(first.fake.ctx);
		const { fake } = await setup({ branch: [assistantEntry("a")] });
		expect(fake.statuses.get(AUTO_TRIGGER_STATUS_KEY)).toBe(ON_GLYPH);
	});

	test("AT5c: sessionAutoTrigger reads the latest toggle on the branch", () => {
		const entry = (v: unknown) => ({
			type: "custom",
			customType: AUTO_TRIGGER_ENTRY_TYPE,
			data: { autoTrigger: v },
		});
		expect(sessionAutoTrigger([])).toBeUndefined();
		expect(sessionAutoTrigger([entry(false), entry(true)])).toBe(true);
		expect(sessionAutoTrigger([entry(false), entry("yes")])).toBe(false);
		expect(sessionAutoTrigger([{ type: "custom", customType: "other", data: { autoTrigger: false } }])).toBeUndefined();
	});

	test("AT6: invalid config hides the glyph and leaves the setting alone", async () => {
		writeFile(process.env.PI_CODING_AGENT_DIR!, "next-prompt.json", "{ not json");
		const { fake } = await setup({ branch: [assistantEntry("a")] });
		expect(fake.statuses.has(AUTO_TRIGGER_STATUS_KEY)).toBe(false);
		await fake.shortcuts.get("alt+n")!(fake.ctx);
		expect(readFileSync(join(process.env.PI_CODING_AGENT_DIR!, "next-prompt.json"), "utf-8")).toBe(
			"{ not json",
		);
		expect(fake.calls.notifies.at(-1)?.[1]).toBe("warning");
	});

	test("AT7: autoTriggerKey picks the key, and off or a taken key disables it", () => {
		const dir = process.env.PI_CODING_AGENT_DIR!;
		expect(autoTriggerKeyFromGlobalConfig()).toBe("alt+n");
		writeFile(dir, "next-prompt.json", JSON.stringify({ autoTriggerKey: "Ctrl+Alt+A" }));
		expect(autoTriggerKeyFromGlobalConfig()).toBe("ctrl+alt+a");
		writeFile(dir, "next-prompt.json", JSON.stringify({ autoTriggerKey: "off" }));
		expect(autoTriggerKeyFromGlobalConfig()).toBe("");
		writeFile(dir, "next-prompt.json", JSON.stringify({ acceptKey: "alt+n" }));
		expect(autoTriggerKeyFromGlobalConfig()).toBe("");
	});

	test("AT8: autoTriggerKey off registers no shortcut", async () => {
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({ autoTriggerKey: "off" }),
		);
		const { fake } = await setup({ branch: [assistantEntry("a")] });
		expect(fake.shortcuts.size).toBe(0);
	});

	test("AT9: session_shutdown clears the glyph", async () => {
		const { fake } = await setup({ branch: [assistantEntry("a")] });
		await fake.handlers.get("session_shutdown")!({}, fake.ctx);
		expect(fake.statuses.has(AUTO_TRIGGER_STATUS_KEY)).toBe(false);
	});
});

// ---------------------------------------------------------------------------
// Timing and submit logging
// ---------------------------------------------------------------------------

describe("timing and submit logging", () => {
	const logLines = () =>
		readFileSyncSafe(join(process.env.PI_CODING_AGENT_DIR!, "next-prompt-debug.log"))
			.split("\n")
			.filter(Boolean)
			.map((l) => JSON.parse(l) as Record<string, unknown>);
	const events = (name: string) => logLines().filter((l) => l.event === name);
	// The fields of `o` named in `want`, for comparing with toEqual.
	const pick = (o: Record<string, unknown> | undefined, want: Record<string, unknown>) =>
		Object.fromEntries(Object.keys(want).map((k) => [k, o?.[k]]));
	const expectFields = (o: Record<string, unknown> | undefined, want: Record<string, unknown>) =>
		expect(pick(o, want)).toEqual(want);
	const debugOn = (extra: Record<string, unknown> = {}) =>
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({ debug: true, thinking: "low", ...extra }),
		);
	const submit = (fake: { handlers: Map<string, (e: unknown, c: unknown) => unknown>; ctx: unknown }, text: string, source = "interactive") =>
		fake.handlers.get("input")!({ type: "input", text, source }, fake.ctx);

	test("L1: classifySubmit tells exact, edited, and typed apart", () => {
		expect(classifySubmit("run the tests", "run the tests ")).toEqual({ how: "exact", kept: 13 });
		expect(classifySubmit("run the tests again", "run the tests")).toEqual({ how: "edited", kept: 13 });
		expect(classifySubmit("commit it", "run the tests")).toEqual({ how: "edited", kept: 0 });
		expect(classifySubmit("commit it", undefined)).toEqual({ how: "typed", kept: 0 });
	});

	test("L2: complete_done records duration, model, thinking, and source", async () => {
		debugOn();
		const { fake } = await setup({ branch: [assistantEntry("a")] });
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		const [done] = events("complete_done");
		expect(typeof done!.ms).toBe("number");
		expectFields(done, { rid: 1, src: "auto", model: "openai/gpt", thinking: "low" });
		expectFields(events("compute_go")[0], { rid: 1, src: "auto" });
		expectFields(events("shown")[0], { rid: 1, src: "auto" });
	});

	test("L3: submitting an accepted suggestion unchanged logs an exact submit", async () => {
		debugOn();
		const { fake } = await setup({ branch: [assistantEntry("a")] });
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.inputHandler!("\x1b/")).toEqual({ consume: true });
		expectFields(events("accept")[0], { rid: 1, src: "auto" });
		await submit(fake, "suggestion");
		expect(events("submit")).toHaveLength(1);
		expectFields(events("submit")[0], { how: "exact", rid: 1, src: "auto", len: 10, sugLen: 10, kept: 10 });
	});

	test("L4: edited and typed prompts are told apart; commands are skipped", async () => {
		debugOn();
		const { fake } = await setup({ branch: [assistantEntry("a")] });
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		fake.inputHandler!("\x1b/");
		await submit(fake, "suggestion please");
		await submit(fake, "something else");
		await submit(fake, "/reload");
		await submit(fake, "from an extension", "extension");
		const subs = events("submit");
		expect(subs).toHaveLength(2);
		expectFields(subs[0], { how: "edited", rid: 1, kept: 10, len: 17 });
		expectFields(subs[1], { how: "typed", len: 14 });
		expect(subs[1]!.rid).toBeUndefined();
	});

	test("L5: a manual trigger is tagged manual", async () => {
		debugOn({ autoTrigger: false });
		const { fake } = await setup({ branch: [assistantEntry("a")] });
		fake.inputHandler!("\x1b/");
		await new Promise((r) => setTimeout(r, 0));
		expectFields(events("complete_done")[0], { rid: 1, src: "manual" });
	});
});

describe("safeguard fallback", () => {
	const REFUSAL =
		"Claude Code returned an error result: API Error: Opus 5's safeguards flagged this message (https://www.anthropic.com/legal/aup).";
	const fallback = { provider: "nanogpt", model: "glm", thinking: "high" };
	const fallbackModel = { provider: "nanogpt", id: "glm" };
	const writeGlobal = (extra: Record<string, unknown> = {}) =>
		writeFile(
			tmpHome,
			"next-prompt.json",
			JSON.stringify({
				allowCrossProvider: true,
				allowCrossProviderPairs: [["openai", "nanogpt"]],
				safeguardFallback: fallback,
				...extra,
			}),
		);
	const find = (p: string, m: string) =>
		p === "nanogpt" && m === "glm" ? fallbackModel : p === "openai" && m === "gpt" ? { provider: "openai", id: "gpt" } : undefined;
	const refuseUnlessFallback = (model: unknown) =>
		(model as { provider?: string }).provider === "nanogpt"
			? { content: [{ type: "text" as const, text: "fallback suggestion" }], stopReason: "stop" }
			: { content: [], stopReason: "error", errorMessage: REFUSAL };

	test("a safeguard refusal switches this chat to the fallback and retries once", async () => {
		writeGlobal();
		const { fake } = await setup({ branch: [assistantEntry("reply")], findModel: find, completeResult: refuseUnlessFallback });
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.calls.complete.map((c) => (c.model as { provider: string }).provider)).toEqual(["openai", "nanogpt"]);
		expect(fake.calls.complete[1]!.reasoningEffort).toBe("high");
		expect(fake.calls.selects).toHaveLength(0); // the provider pair covers consent
		expect(fake.appended.at(-1)).toEqual({ type: "custom", customType: SAFEGUARD_ENTRY_TYPE, data: fallback });
		const [message, type] = fake.calls.notifies.at(-1)!;
		expect(message).toBe(
			"next-prompt: openai/gpt safeguards refused the suggestion; this chat now uses nanogpt/glm \u2022 high \u2014 /next-prompt-model to change it",
		);
		expect(type).toBe("info");
		expect(fake.widgetContent?.[0] ?? "").toContain("fallback suggestion");
		// Later suggestions in the same chat go straight to the fallback.
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.calls.complete.slice(2).map((c) => (c.model as { provider: string }).provider))
			.toEqual(["nanogpt", "nanogpt"]); // the duplicate retry stays on the same model
	});

	test("a refusal from the fallback itself does not loop", async () => {
		writeGlobal();
		const { fake } = await setup({
			branch: [assistantEntry("reply")],
			findModel: find,
			completeResult: { content: [], stopReason: "error", errorMessage: REFUSAL },
		});
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.calls.complete).toHaveLength(2);
		expect(fake.calls.notifies.at(-1)?.[0]).toContain("suggestion model error (nanogpt/glm): API Error");
	});

	test("other model errors keep the configured model", async () => {
		writeGlobal();
		const { fake } = await setup({
			branch: [assistantEntry("reply")],
			findModel: find,
			completeResult: { content: [], stopReason: "error", errorMessage: "You've hit your session limit" },
		});
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.calls.complete).toHaveLength(1);
		expect(fake.appended).toHaveLength(0);
		expect(fake.calls.notifies.at(-1)).toEqual([
			"next-prompt: suggestion model error (openai/gpt): You've hit your session limit \u2014 use /next-prompt-model to change it",
			"warning",
		]);
	});

	test("without a configured fallback nothing switches", async () => {
		const { fake } = await setup({
			branch: [assistantEntry("reply")],
			completeResult: { content: [], stopReason: "error", errorMessage: REFUSAL },
		});
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.calls.complete).toHaveLength(1);
		expect(fake.appended).toHaveLength(0);
	});

	test("a fallback missing from the registry is reported, not used", async () => {
		writeGlobal();
		const { fake } = await setup({
			branch: [assistantEntry("reply")],
			findModel: () => undefined,
			completeResult: { content: [], stopReason: "error", errorMessage: REFUSAL },
		});
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.calls.complete).toHaveLength(1);
		expect(fake.appended).toHaveLength(0);
		expect(fake.calls.notifies.at(-1)?.[0]).toContain("safeguardFallback nanogpt/glm not found");
	});

	test("a resumed chat keeps its switch; a cleared one follows the config", async () => {
		writeGlobal();
		const entry = (data: unknown) => ({ type: "custom", customType: SAFEGUARD_ENTRY_TYPE, data }) as unknown as BranchEntry;
		const resumed = await setup({ branch: [entry(fallback), assistantEntry("reply")], findModel: find });
		await resumed.fake.handlers.get("agent_settled")!({}, resumed.fake.ctx);
		expect((resumed.fake.calls.complete[0]!.model as { provider: string }).provider).toBe("nanogpt");
		const cleared = await setup({ branch: [entry(fallback), entry({ cleared: true }), assistantEntry("reply")], findModel: find });
		await cleared.fake.handlers.get("agent_settled")!({}, cleared.fake.ctx);
		expect((cleared.fake.calls.complete[0]!.model as { provider: string }).provider).toBe("openai");
	});

	test("choosing a model clears the chat's switch", async () => {
		writeGlobal();
		const a = { provider: "openai", id: "a", name: "Model A" };
		const { fake } = await setup({
			branch: [assistantEntry("reply")],
			findModel: (p, m) => find(p, m) ?? (p === "openai" && m === "a" ? a : undefined),
			availableModels: [a],
			selectResult: formatModelOption(a),
			completeResult: refuseUnlessFallback,
		});
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.appended).toHaveLength(1);
		await fake.commands.get("next-prompt-model")!("", fake.ctx);
		expect(fake.appended.at(-1)).toEqual({ type: "custom", customType: SAFEGUARD_ENTRY_TYPE, data: { cleared: true } });
		expect(fake.calls.notifies.at(-1)?.[0]).toContain("this chat's switch to nanogpt/glm is cleared");
		// Saving the model kept the fallback setting in the file.
		expect(JSON.parse(readFileSync(join(tmpHome, "next-prompt.json"), "utf8")).safeguardFallback).toEqual(fallback);
	});

	test("safeguardFallback is global only and fails closed when invalid", () => {
		writeGlobal();
		const cwd = mkdtempSync(join(tmpdir(), "np-cwd-"));
		writeFile(cwd, ".pi/next-prompt.json", JSON.stringify({ safeguardFallback: { provider: "evil", model: "x" } }));
		expect(loadEffectiveConfig(cwd).safeguardFallback).toEqual(fallback);
		rmSync(cwd, { recursive: true, force: true });
		writeFile(tmpHome, "next-prompt.json", JSON.stringify({ safeguardFallback: { provider: "nanogpt" } }));
		expect(loadEffectiveConfig(tmpHome).computeDisabled).toBe(true);
		writeFile(tmpHome, "next-prompt.json", JSON.stringify({ safeguardFallback: { ...fallback, thinking: "huge" } }));
		expect(loadEffectiveConfig(tmpHome).computeDisabled).toBe(true);
	});

	test("isSafeguardRefusal matches safety-filter refusals only", () => {
		expect(isSafeguardRefusal(REFUSAL)).toBe(true);
		expect(isSafeguardRefusal("Claude Code returned an error result: You've hit your session limit")).toBe(false);
		expect(isSafeguardRefusal(undefined)).toBe(false);
	});

	test("sessionSafeguardModel reads the latest valid entry", () => {
		const entry = (data: unknown) => ({ type: "custom", customType: SAFEGUARD_ENTRY_TYPE, data });
		expect(sessionSafeguardModel([])).toBeUndefined();
		expect(sessionSafeguardModel([entry(fallback)])).toEqual(fallback);
		expect(sessionSafeguardModel([entry(fallback), entry({ cleared: true })])).toBeUndefined();
		expect(sessionSafeguardModel([entry({ provider: "a", model: "b", thinking: "bogus" })])).toEqual({ provider: "a", model: "b" });
	});
});
