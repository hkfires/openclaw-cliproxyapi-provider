// OpenClaw 2026.9.4 exports this SDK entry point without its declaration file.
declare module "openclaw/plugin-sdk/provider-transport-runtime" {
	import type { ProviderRuntimeModel } from "openclaw/plugin-sdk/core";
	export function buildGuardedModelFetch(model: ProviderRuntimeModel, timeoutMs?: number): typeof fetch;
}
