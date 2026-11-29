import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProviderCatalogContext } from "openclaw/plugin-sdk/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildProviderRegistration } from "../src/index.js";
import { MODELS_CACHE_FILE_NAME, MODELS_CATALOG_MAX_BYTES, saveConfigFile } from "../src/lib.js";

const dirs: string[] = [];
afterEach(() => {
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
	vi.unstubAllGlobals();
});
function fixture() {
	const configDir = mkdtempSync(join(tmpdir(), "cpa-test-"));
	dirs.push(configDir);
	saveConfigFile(configDir, { apiKey: "test-key" });
	const reg = buildProviderRegistration({ configDir });
	const ctx = {
		config: {},
		env: {},
		resolveProviderApiKey: () => ({ apiKey: "test-key" }),
		resolveProviderAuth: () => ({ apiKey: "test-key", source: "profile", mode: "api_key" }),
	} satisfies ProviderCatalogContext;
	return { reg, ctx, configDir };
}
function mockCatalog(payload: unknown) {
	vi.stubGlobal(
		"fetch",
		vi.fn(
			async (url: string) =>
				new Response(JSON.stringify(url.includes("models.dev") ? {} : payload), { status: 200 }),
		),
	);
}
describe("SDK catalog contract", () => {
	it("returns a Responses provider and no fictitious models", async () => {
		const { reg, ctx } = fixture();
		mockCatalog({ data: [{ id: "test", service_tiers: ["priority"] }] });
		const result = await reg.catalog!.run(ctx);
		expect(result && "provider" in result && result.provider.api).toBe("openai-responses");
	});
	it("preserves disk cache on malformed JSON, shape, or rows", async () => {
		const { reg, ctx, configDir } = fixture();
		mockCatalog({ data: [{ id: "test" }] });
		await reg.catalog!.run(ctx);
		const before = readFileSync(join(configDir, MODELS_CACHE_FILE_NAME), "utf8");
		for (const invalid of [{ bad: true }, { data: [null] }]) {
			mockCatalog(invalid);
			const result = await reg.catalog!.run(ctx);
			expect(result && "provider" in result && result.provider.models[0].id).toBe("test");
		}
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response("not JSON")),
		);
		await reg.catalog!.run(ctx);
		expect(readFileSync(join(configDir, MODELS_CACHE_FILE_NAME), "utf8")).toBe(before);
	});
	it("cancels oversized discovery before parsing and keeps cached models", async () => {
		const { reg, ctx, configDir } = fixture();
		mockCatalog({ data: [{ id: "test" }] });
		await reg.catalog!.run(ctx);
		const cachePath = join(configDir, MODELS_CACHE_FILE_NAME);
		const before = readFileSync(cachePath, "utf8");
		const cancel = vi.fn();
		const response = new Response(
			new ReadableStream<Uint8Array>({
				start(controller) {
					controller.enqueue(new Uint8Array(MODELS_CATALOG_MAX_BYTES));
					controller.enqueue(new Uint8Array(1));
				},
				cancel,
			}),
		);
		vi.stubGlobal(
			"fetch",
			vi.fn(async (url: string) => (url.includes("models.dev") ? Response.json({}) : response)),
		);

		const result = await reg.catalog!.run(ctx);
		expect(cancel).toHaveBeenCalledOnce();
		expect(response.body?.locked).toBe(false);
		expect(result && "provider" in result && result.provider.models[0].id).toBe("test");
		expect(readFileSync(cachePath, "utf8")).toBe(before);
	});
	it.each([401, 403])("does not mask discovery HTTP %s with cached models", async (status) => {
		const { reg, ctx } = fixture();
		mockCatalog({ data: [{ id: "test" }] });
		await reg.catalog!.run(ctx);
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response("secret reflected", { status })),
		);
		await expect(reg.catalog!.run(ctx)).rejects.toMatchObject({ status });
	});
	it("allows a genuinely empty catalog", async () => {
		const { reg, ctx } = fixture();
		mockCatalog({ data: [] });
		const result = await reg.catalog!.run(ctx);
		expect(result && "provider" in result && result.provider.models).toEqual([]);
	});
	it("resolves dynamic model using cached contextWindow and limits when available", async () => {
		const { reg, ctx } = fixture();
		mockCatalog({
			data: [{ id: "gemini-3.8-flash-high", context_length: 1048576, max_completion_tokens: 65536 }],
		});
		await reg.catalog!.run(ctx);
		const dynamic = reg.resolveDynamicModel!({
			modelId: "gemini-3.8-flash-high",
		} as unknown as Parameters<NonNullable<typeof reg.resolveDynamicModel>>[0]);
		expect(dynamic?.contextWindow).toBe(1048576);
		expect(dynamic?.maxTokens).toBe(65536);
	});
});
