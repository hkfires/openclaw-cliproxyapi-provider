import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProviderWrapStreamFnContext } from "openclaw/plugin-sdk/core";
import { buildGuardedModelFetch } from "openclaw/plugin-sdk/provider-transport-runtime";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { buildProviderRegistration } from "../src/index.js";
import {
	AUTH_PROBE_FAILED,
	AUTH_PROBE_TIMEOUT_MS,
	CPA_AUTH_REJECTED,
	UPSTREAM_AUTH_FAILED,
} from "../src/inference-auth.js";
import { saveConfigFile } from "../src/lib.js";

vi.mock("openclaw/plugin-sdk/provider-transport-runtime", () => ({ buildGuardedModelFetch: vi.fn() }));
type StreamFn = NonNullable<ProviderWrapStreamFnContext["streamFn"]>;
type Message = Awaited<ReturnType<Awaited<ReturnType<StreamFn>>["result"]>>;
const dirs: string[] = [];
const fetchProbe = vi.fn<typeof fetch>();
beforeEach(() => {
	vi.resetAllMocks();
	vi.stubEnv("CLIPROXYAPI_FAST", undefined);
	vi.stubEnv("CPA_FAST", undefined);
	vi.mocked(buildGuardedModelFetch).mockReturnValue(fetchProbe);
	fetchProbe.mockImplementation(async () => new Response("ignored model body"));
});
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	vi.unstubAllEnvs();
});

function fixture(status = 401, providerId = "cliproxyapi") {
	const configDir = mkdtempSync(join(tmpdir(), "cpa-failover-"));
	dirs.push(configDir);
	const reg = buildProviderRegistration({ configDir, providerId });
	const model = reg.resolveDynamicModel!({
		modelId: "test",
		providerConfig: { baseUrl: "https://cpa.example/proxy/v1" },
	} as never)!;
	const message = {
		role: "assistant",
		content: [],
		provider: reg.id,
		api: model.api,
		model: model.id,
		stopReason: "error",
		timestamp: Date.now(),
		usage: {
			input: 1,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 1,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		errorCode: String(status),
		errorType: "authentication_error",
		errorMessage: `${status} {"error":{"code":"deactivated_workspace","message":"expired"}}`,
		errorBody: '{"error":{"code":"deactivated_workspace"}}',
	} as Message;
	const pulled = vi.fn();
	const source = {
		async *[Symbol.asyncIterator]() {
			pulled();
			yield { type: "start" as const, partial: message };
			pulled();
			if (message.stopReason === "stop") yield { type: "done" as const, reason: "stop" as const, message };
			else yield { type: "error" as const, reason: "error" as const, error: message };
		},
		result: async () => message,
	};
	const stream = vi.fn<StreamFn>(() => source);
	const wrapped = reg.wrapStreamFn!({ modelId: model.id, model, streamFn: stream } as ProviderWrapStreamFnContext)!;
	const context = { messages: [] };
	const options = { apiKey: "selected-profile-key" };
	return { configDir, reg, model, message, source, pulled, stream, wrapped, context, options };
}

it("does not create a transport, preflight credentials, or persist auth state", async () => {
	const { reg, configDir, wrapped, model, context, options } = fixture();
	expect(reg.createStreamFn).toBeUndefined();
	expect(reg.prepareRuntimeAuth).toBeUndefined();
	const stream = await wrapped(model, context, options);
	expect(fetchProbe).not.toHaveBeenCalled();
	await stream.result();
	expect(readdirSync(configDir)).toEqual([]);
});

it.each([200, 400, 404, 429, 500, 503])("leaves successful calls and non-auth HTTP %s unchanged", async (status) => {
	const { wrapped, model, context, options, message } = fixture(status);
	if (status === 200) message.stopReason = "stop";
	const stream = await wrapped(model, context, options);
	expect(await stream.result()).toBe(message);
	expect(fetchProbe).not.toHaveBeenCalled();
});

it.each([401, 403])("checks each inference HTTP %s once and shares the result with event consumers", async (status) => {
	const { reg, wrapped, model, context, options, message } = fixture(status);
	const stream = await wrapped(model, context, options);
	const [result, events] = await Promise.all([stream.result(), Array.fromAsync(stream)]);
	expect(result.errorCode).toBe(UPSTREAM_AUTH_FAILED);
	expect(result.errorBody).toBeUndefined();
	expect(result.errorType).toBe("server_error");
	expect(result.usage).toBe(message.usage);
	expect(events.at(-1)).toMatchObject({ type: "error", error: result });
	expect(await stream.result()).toBe(result);
	expect(fetchProbe).toHaveBeenCalledOnce();
	expect(
		reg.classifyFailoverReason!({ provider: reg.id, code: result.errorCode, errorMessage: result.errorMessage! }),
	).toBe("server_error");
});

it.each([401, 403])("reports auth only when the verification itself returns HTTP %s", async (status) => {
	fetchProbe.mockResolvedValue(new Response("reflected-secret", { status }));
	const { reg, wrapped, model, context, options } = fixture();
	const result = await (await wrapped(model, context, options)).result();
	expect(result.errorCode).toBe(CPA_AUTH_REJECTED);
	expect(result.errorMessage).toMatch(new RegExp(`^${status} `));
	expect(result.errorMessage).not.toContain("reflected-secret");
	expect(
		reg.classifyFailoverReason!({ provider: reg.id, code: result.errorCode, errorMessage: result.errorMessage! }),
	).toBe("auth");
});

it.each([
	302, 404, 429, 500, 503,
])("reports verification HTTP %s as a temporary failure, not rejected credentials", async (status) => {
	fetchProbe.mockResolvedValue(new Response("ignored", { status }));
	const { wrapped, model, context, options } = fixture();
	const result = await (await wrapped(model, context, options)).result();
	expect(result.errorCode).toBe(AUTH_PROBE_FAILED);
	expect(result.diagnostics?.at(-1)?.details).toMatchObject({ probeStatus: status, causeCode: "HTTP_ERROR" });
});

it.each([
	"ECONNRESET",
	"ETIMEDOUT",
	"SSRF_BLOCKED",
])("preserves verification failure code %s without authenticating or leaking secrets", async (code) => {
	fetchProbe.mockRejectedValue(Object.assign(new Error("request included secret-key"), { code }));
	const { wrapped, model, context, options } = fixture();
	const result = await (await wrapped(model, context, options)).result();
	expect(result.errorCode).toBe(AUTH_PROBE_FAILED);
	expect(result.diagnostics?.at(-1)?.details?.causeCode).toBe(code);
	expect(JSON.stringify(result)).not.toContain("secret-key");
});

it("probes the request endpoint and credentials through the host guard, not independently resolved defaults", async () => {
	const { configDir, wrapped, model, context, options } = fixture();
	saveConfigFile(configDir, { apiKey: "unrelated-key", baseUrl: "https://unrelated.example" });
	const requestModel = { ...model, headers: { "X-Tenant": "tenant", Authorization: "Bearer model-key" } };
	await (
		await wrapped(requestModel, context, {
			...options,
			headers: { authorization: "Bearer request-key", "Content-Length": "123" },
		})
	).result();
	expect(buildGuardedModelFetch).toHaveBeenCalledWith(requestModel, AUTH_PROBE_TIMEOUT_MS);
	const [url, init] = fetchProbe.mock.calls[0];
	expect(url).toBe("https://cpa.example/proxy/v1/models?client_version=openclaw");
	const headers = new Headers(init?.headers);
	expect(headers.get("Authorization")).toBe("Bearer request-key");
	expect(headers.get("X-Tenant")).toBe("tenant");
	expect(headers.has("Content-Length")).toBe(false);
	expect(init?.body).toBeUndefined();
	expect(init?.signal).toBeInstanceOf(AbortSignal);
});

it("uses the selected profile key when headers do not override it", async () => {
	const { wrapped, model, context, options } = fixture();
	await (await wrapped(model, context, options)).result();
	expect(new Headers(fetchProbe.mock.calls[0][1]?.headers).get("Authorization")).toBe("Bearer selected-profile-key");
});

it.each(["401", "403"])("recognizes numeric host error code %s without inspecting prose", async (errorCode) => {
	const { wrapped, model, context, options, message } = fixture();
	message.errorCode = errorCode;
	message.errorMessage = "opaque text";
	expect((await (await wrapped(model, context, options)).result()).errorCode).toBe(UPSTREAM_AUTH_FAILED);
});

it.each([
	"401: opaque",
	"403 opaque",
	"HTTP 401: opaque",
	"Error: 403 opaque",
])("does not recover HTTP status from diagnostic text: %s", async (errorMessage) => {
	const { wrapped, model, context, options, message } = fixture();
	message.errorCode = "unrelated_error";
	message.errorType = undefined;
	message.errorMessage = errorMessage;
	expect(await (await wrapped(model, context, options)).result()).toBe(message);
	expect(fetchProbe).not.toHaveBeenCalled();
});

it.each([
	"Unauthorized",
	"Forbidden",
	"text mentions 401",
	"4010 unrelated",
])("does not infer HTTP authentication status from prose: %s", async (errorMessage) => {
	const { wrapped, model, context, options, message } = fixture();
	message.errorCode = undefined;
	message.errorType = undefined;
	message.errorMessage = errorMessage;
	expect(await (await wrapped(model, context, options)).result()).toBe(message);
	expect(fetchProbe).not.toHaveBeenCalled();
});

it.each([
	"deactivated_workspace",
	"DEACTIVATED_WORKSPACE",
	"invalid_api_key",
	"upstream_authentication_required",
])("verifies stable auth code %s even when the diagnostic and HTTP status have been redacted", async (errorCode) => {
	const { reg, wrapped, model, context, options, message } = fixture();
	message.errorCode = errorCode;
	message.errorType = undefined;
	message.errorMessage = "[Malformed diagnostic JSON redacted]";
	const stream = await wrapped(model, context, options);
	const [result, events] = await Promise.all([stream.result(), Array.fromAsync(stream)]);
	expect(result.errorCode).toBe(UPSTREAM_AUTH_FAILED);
	expect(result.errorType).toBe("server_error");
	expect(result.errorBody).toBeUndefined();
	expect(events.at(-1)).toMatchObject({ type: "error", error: result });
	expect(fetchProbe).toHaveBeenCalledOnce();
	expect(
		reg.classifyFailoverReason!({ provider: reg.id, code: result.errorCode, errorMessage: result.errorMessage! }),
	).toBe("server_error");
});

it.each([
	"authentication_error",
	"authorization_error",
	"permission_error",
])("verifies stable auth type %s without a numeric HTTP status or diagnostic text", async (errorType) => {
	const { wrapped, model, context, options, message } = fixture();
	message.errorCode = "vendor_auth_code";
	message.errorType = errorType;
	message.errorMessage = "[Malformed diagnostic JSON redacted]";
	expect((await (await wrapped(model, context, options)).result()).errorCode).toBe(UPSTREAM_AUTH_FAILED);
	expect(fetchProbe).toHaveBeenCalledOnce();
});

it.each([
	200, 400, 429, 500,
])("prefers actual HTTP %s over an auth identifier and redacted diagnostics", async (status) => {
	const { wrapped, model, context, options, message, stream, source } = fixture();
	message.errorCode = "deactivated_workspace";
	message.errorMessage = "[Malformed diagnostic JSON redacted]";
	stream.mockImplementation(async (m, _ctx, opts) => {
		await opts?.onResponse?.({ status, headers: {} }, m);
		return source;
	});
	expect(await (await wrapped(model, context, options)).result()).toBe(message);
	expect(fetchProbe).not.toHaveBeenCalled();
});

it.each([
	"400",
	"429",
	"500",
])("preserves numeric HTTP code %s when auth type and diagnostics disagree", async (errorCode) => {
	const { wrapped, model, context, options, message } = fixture();
	message.errorCode = errorCode;
	message.errorMessage = "[Malformed diagnostic JSON redacted]";
	expect(await (await wrapped(model, context, options)).result()).toBe(message);
	expect(fetchProbe).not.toHaveBeenCalled();
});

it("prefers actual response metadata and preserves the caller callback", async () => {
	const { wrapped, model, context, options, message, stream, source } = fixture();
	const response = { status: 200, headers: {} };
	const onResponse = vi.fn();
	stream.mockImplementation(async (m, _ctx, opts) => {
		await opts?.onResponse?.(response, m);
		return source;
	});
	expect(await (await wrapped(model, context, { ...options, onResponse })).result()).toBe(message);
	expect(onResponse).toHaveBeenCalledWith(response, model);
	expect(fetchProbe).not.toHaveBeenCalled();
});

it("does not cache verification across tool-loop calls or credential changes", async () => {
	const { wrapped, model, context, options, stream } = fixture();
	for (const [status, code] of [
		[200, UPSTREAM_AUTH_FAILED],
		[401, CPA_AUTH_REJECTED],
		[200, UPSTREAM_AUTH_FAILED],
	] as const) {
		fetchProbe.mockResolvedValue(new Response(null, { status }));
		expect((await (await wrapped(model, context, options)).result()).errorCode).toBe(code);
	}
	expect(stream).toHaveBeenCalledTimes(3);
	expect(fetchProbe).toHaveBeenCalledTimes(3);
});

it.each([
	200, 401, 503,
])("does not duplicate verification when host wrappers are composed twice (probe %s)", async (status) => {
	fetchProbe.mockImplementation(async () => new Response(null, { status }));
	const { reg, wrapped, model, context, options } = fixture();
	const twice = reg.wrapStreamFn!({ model, modelId: model.id, streamFn: wrapped } as ProviderWrapStreamFnContext)!;
	await (await twice(model, context, options)).result();
	expect(fetchProbe).toHaveBeenCalledOnce();
});

it("does not eagerly drain or buffer the host stream", async () => {
	const { wrapped, model, context, options, pulled } = fixture();
	const stream = await wrapped(model, context, options);
	expect(pulled).not.toHaveBeenCalled();
	const iterator = stream[Symbol.asyncIterator]();
	expect((await iterator.next()).value.type).toBe("start");
	expect(pulled).toHaveBeenCalledOnce();
	expect(fetchProbe).not.toHaveBeenCalled();
	await iterator.return?.();
});

it("does not probe after cancellation", async () => {
	const { wrapped, model, context, options } = fixture();
	const signal = AbortSignal.abort();
	const stream = await wrapped(model, context, { ...options, signal });
	expect(await stream.result()).toMatchObject({ stopReason: "aborted", errorCode: "ABORT_ERR" });
	expect((await Array.fromAsync(stream)).at(-1)).toMatchObject({ type: "error", reason: "aborted" });
	expect(fetchProbe).not.toHaveBeenCalled();
});

it("cancels an in-flight probe with its inference call", async () => {
	fetchProbe.mockImplementation(
		async (_url, init) =>
			new Promise((_resolve, reject) => {
				init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
			}),
	);
	const { wrapped, model, context, options } = fixture();
	const controller = new AbortController();
	const result = (await wrapped(model, context, { ...options, signal: controller.signal })).result();
	await vi.waitFor(() => expect(fetchProbe).toHaveBeenCalledOnce());
	controller.abort();
	expect(await result).toMatchObject({ stopReason: "aborted", errorCode: "ABORT_ERR" });
});

it("does not silence body cleanup errors", async () => {
	fetchProbe.mockResolvedValue({
		status: 200,
		ok: true,
		body: {
			cancel: async () => {
				throw Object.assign(new Error("cleanup"), { code: "EIO" });
			},
		},
	} as unknown as Response);
	const { wrapped, model, context, options } = fixture();
	const result = await (await wrapped(model, context, options)).result();
	expect(result.errorCode).toBe(AUTH_PROBE_FAILED);
	expect(result.diagnostics?.at(-1)?.details?.causeCode).toBe("EIO");
});

it("only overrides locally verified codes for its own provider", () => {
	const { reg } = fixture(401, "custom-cpa");
	for (const [code, expected] of [
		[CPA_AUTH_REJECTED, "auth"],
		[UPSTREAM_AUTH_FAILED, "server_error"],
		[AUTH_PROBE_FAILED, "server_error"],
	] as const) {
		expect(reg.classifyFailoverReason!({ provider: reg.id, code, errorMessage: "opaque" })).toBe(expected);
		expect(reg.classifyFailoverReason!({ provider: "other", code, errorMessage: "opaque" })).toBeUndefined();
	}
	expect(
		reg.classifyFailoverReason!({
			provider: reg.id,
			status: 401,
			code: "deactivated_workspace",
			errorMessage: "opaque",
		}),
	).toBeUndefined();
});
