import type { ProviderWrapStreamFnContext } from "openclaw/plugin-sdk/core";
import { buildGuardedModelFetch } from "openclaw/plugin-sdk/provider-transport-runtime";
import { resolveEndpoints } from "./lib.js";

export const CPA_AUTH_REJECTED = "cliproxyapi_auth_rejected";
export const UPSTREAM_AUTH_FAILED = "cliproxyapi_upstream_auth_failed";
export const AUTH_PROBE_FAILED = "cliproxyapi_auth_probe_failed";
export const AUTH_PROBE_TIMEOUT_MS = 10_000;

const AUTH_ERROR_CODES = new Set([
	"deactivated_workspace",
	"account_deactivated",
	"invalid_api_key",
	"invalid_credential",
	"unauthorized",
	"forbidden",
	"upstream_authentication_required",
]);
const AUTH_ERROR_TYPES = new Set(["authentication_error", "authorization_error", "permission_error"]);

type StreamFn = NonNullable<ProviderWrapStreamFnContext["streamFn"]>;
type Message = Awaited<ReturnType<Awaited<ReturnType<StreamFn>>["result"]>>;

/** Verify failed requests only; keep inference and credential resolution owned by the host. */
export function wrapInferenceAuth(stream: StreamFn): StreamFn {
	return async (model, context, opts) => {
		const headers = new Headers();
		if (opts?.apiKey) headers.set("Authorization", `Bearer ${opts.apiKey}`);
		for (const source of [model.headers, opts?.headers])
			for (const [name, value] of Object.entries(source ?? {})) headers.set(name, value);
		headers.delete("Content-Length");
		headers.delete("Content-Type");
		headers.set("Accept", "application/json");
		let responseStatus: number | undefined;
		const source = await stream(model, context, {
			...opts,
			onResponse: async (response, responseModel) => {
				responseStatus = response.status;
				await opts?.onResponse?.(response, responseModel);
			},
		});
		let verification: Promise<Message> | undefined;
		const normalize = (message: Message): Promise<Message> => {
			// Host preparation may compose this hook more than once; never verify our own verdict twice.
			if (
				message.stopReason !== "error" ||
				message.errorCode === CPA_AUTH_REJECTED ||
				message.errorCode === UPSTREAM_AUTH_FAILED ||
				message.errorCode === AUTH_PROBE_FAILED
			)
				return Promise.resolve(message);
			// OpenClaw 2026.9.4 can omit onResponse and redact the entire diagnostic message.
			// Prefer structured HTTP status; only if absent, use stable auth identifiers to request verification.
			const status =
				responseStatus ?? (/^[1-5]\d{2}$/.test(message.errorCode ?? "") ? Number(message.errorCode) : undefined);
			const authFailure =
				status !== undefined
					? status === 401 || status === 403
					: AUTH_ERROR_CODES.has(message.errorCode?.toLowerCase() ?? "") ||
						AUTH_ERROR_TYPES.has(message.errorType?.toLowerCase() ?? "");
			if (!authFailure) return Promise.resolve(message);
			verification ??= (async () => {
				const failure = { ...message, errorBody: undefined };
				let probeStatus: number | undefined;
				try {
					opts?.signal?.throwIfAborted();
					const timeout = AbortSignal.timeout(AUTH_PROBE_TIMEOUT_MS);
					const response = await buildGuardedModelFetch(model, AUTH_PROBE_TIMEOUT_MS)(
						resolveEndpoints(model.baseUrl).modelsUrl,
						{
							headers,
							signal: opts?.signal ? AbortSignal.any([opts.signal, timeout]) : timeout,
						},
					);
					probeStatus = response.status;
					// Only the HTTP verdict is needed; never buffer or reflect a credential-bearing error body.
					await response.body?.cancel();
					opts?.signal?.throwIfAborted();
					if (probeStatus === 401 || probeStatus === 403)
						return {
							...failure,
							errorCode: CPA_AUTH_REJECTED,
							errorType: "authentication_error",
							errorMessage: `${probeStatus} CLIProxyAPI /v1/models rejected the request credentials.`,
						};
					if (!response.ok)
						throw Object.assign(new Error("Credential verification HTTP failure"), { code: "HTTP_ERROR" });
					return {
						...failure,
						errorCode: UPSTREAM_AUTH_FAILED,
						errorType: "server_error",
						errorMessage:
							"503 CLIProxyAPI upstream rejected inference; /v1/models accepted the request credentials.",
					};
				} catch (cause) {
					// This stream boundary reports a failed verification, never a successful auth verdict.
					if (opts?.signal?.aborted)
						return {
							...failure,
							stopReason: "aborted",
							errorCode: "ABORT_ERR",
							errorType: undefined,
							errorMessage: "CLIProxyAPI credential verification aborted.",
						};
					const code = cause && typeof cause === "object" && "code" in cause ? cause.code : undefined;
					return {
						...failure,
						errorCode: AUTH_PROBE_FAILED,
						errorType: "server_error",
						errorMessage: "503 CLIProxyAPI credential verification failed; credential validity is unknown.",
						diagnostics: [
							...(message.diagnostics ?? []),
							{
								type: AUTH_PROBE_FAILED,
								timestamp: Date.now(),
								details: {
									probeStatus,
									causeCode: typeof code === "string" || typeof code === "number" ? code : undefined,
								},
							},
						],
					};
				}
			})();
			return verification;
		};
		return {
			// Pull through the source instead of draining it into a second unbounded queue.
			async *[Symbol.asyncIterator]() {
				for await (const event of source) {
					if (event.type !== "error") {
						yield event;
						continue;
					}
					const error = await normalize(event.error);
					yield {
						...event,
						error,
						reason: error.stopReason === "aborted" ? ("aborted" as const) : ("error" as const),
					};
				}
			},
			result: async () => normalize(await source.result()),
		};
	};
}
