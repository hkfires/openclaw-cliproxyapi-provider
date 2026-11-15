// Verify the installed plugin's error wrapper against the real host transport and fallback runner.
import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { saveConfigFile } from '../dist/lib.js';
import { stagePlugin } from './host-stage.mjs';

const state = await mkdtemp(join(tmpdir(), 'cpa-host-auth-'));
const savedEnv = { ...process.env };
let discoveryStatus = 200;
let inferenceStatus = 200;
const inference = [];
const probes = [];
const server = createServer((req, res) => {
  if (req.url === '/proxy/v1/models?client_version=openclaw') {
    probes.push(req.headers.authorization);
    res.writeHead(discoveryStatus, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ data: [{ id: 'auth-model', service_tiers: ['priority'] }, { id: 'backup-model' }] }));
    return;
  }
  if (req.url !== '/proxy/v1/responses') { res.writeHead(404); res.end(); return; }
  let body = '';
  req.on('data', chunk => { body += chunk; });
  req.on('end', () => {
    const payload = JSON.parse(body);
    inference.push({ authorization: req.headers.authorization, payload });
    const status = payload.model === 'backup-model' ? 200 : inferenceStatus;
    if (status !== 200) {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: {
        code: status === 429 ? 'rate_limit_exceeded' : 'deactivated_workspace',
        type: status === 429 ? 'rate_limit_error' : 'authentication_error',
        message: 'Workspace {example-id} is deactivated',
      } }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end(`event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: {
      id: `resp_${inference.length}`, object: 'response', status: 'completed', model: payload.model, output: [],
      usage: { input_tokens: 1, output_tokens: 0, total_tokens: 1 },
    } })}\n\n`);
  });
});
try {
  for (const key of Object.keys(process.env)) if (/^(CLIPROXYAPI_|CPA_|OPENCLAW_)/.test(key)) delete process.env[key];
  Object.assign(process.env, { OPENCLAW_STATE_DIR: state, OPENCLAW_CONFIG_PATH: join(state, 'openclaw.json') });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}/proxy/v1`;
  const realKey = 'host-profile-secret';
  process.env.CPA_HOST_PROFILE_KEY = realKey;
  const pluginDir = await stagePlugin(state);
  const cfg = {
    plugins: { allow: ['cliproxyapi'], load: { paths: [pluginDir] }, entries: { cliproxyapi: { enabled: true } } },
    models: { providers: { cliproxyapi: {
      baseUrl, api: 'openai-responses', apiKey: { source: 'env', provider: 'default', id: 'CPA_HOST_PROFILE_KEY' }, models: [],
    } } },
    agents: { defaults: { model: { primary: 'cliproxyapi/auth-model', fallbacks: ['cliproxyapi/backup-model'] } } },
  };
  saveConfigFile(state, { baseUrl, fast: true });
  await writeFile(join(state, 'models-dev-cache.json'), JSON.stringify({ timestamp: Date.now(), providers: { openai: { models: {} } } }));
  const hostDist = resolve('node_modules/openclaw/dist');
  const files = await readdir(hostDist);
  async function hostExport(prefix, name) {
    for (const file of files.filter(file => file.startsWith(prefix) && file.endsWith('.mjs'))) {
      const fn = Object.values(await import(pathToFileURL(join(hostDist, file)).href))
        .find(value => typeof value === 'function' && value.name === name);
      if (fn) return fn;
    }
    throw new Error(`Missing host test entry point: ${name}`);
  }
  const resolveProvider = await hostExport('provider-runtime-', 'resolveProviderRuntimePlugin');
  const resolveStream = await hostExport('attempt.model-diagnostic-events-', 'resolveEmbeddedAgentStream');
  const classify = await hostExport('embedded-agent-helpers-', 'classifyAssistantFailoverReason');
  const profileFailure = await hostExport('payloads-', 'resolveAuthProfileFailureReason');
  const runWithModelFallback = await hostExport('model-fallback-runner-', 'runWithModelFallback');
  const FailoverError = await hostExport('error-', 'FailoverError');
  const provider = resolveProvider({ provider: 'cliproxyapi', config: cfg, env: process.env });
  assert.equal(provider.id, 'cliproxyapi');
  assert.equal(provider.createStreamFn, undefined);
  assert.equal(provider.prepareRuntimeAuth, undefined);
  const { resolveApiKeyForProvider } = await import('openclaw/plugin-sdk/agent-runtime');
  const auth = await resolveApiKeyForProvider({ provider: provider.id, cfg, secretSentinels: true });
  assert.match(auth.apiKey, /^oc-sent-v2\./);
  await provider.catalog.run({ config: cfg, env: process.env,
    resolveProviderApiKey: () => ({ apiKey: auth.apiKey, discoveryApiKey: realKey }),
  });
  probes.length = 0;
  // Verification must use the failing request's selected profile, not this unrelated default.
  saveConfigFile(state, { apiKey: 'unrelated-default-key' });
  const hostRequire = createRequire(resolve('node_modules/openclaw/package.json'));
  const { createLlmRuntime } = await import(pathToFileURL(hostRequire.resolve('@openclaw/ai')).href);
  const model = provider.resolveDynamicModel({ modelId: 'auth-model', providerConfig: { baseUrl } });
  const resolved = resolveStream({ model, llmRuntime: createLlmRuntime() });
  assert.equal(resolved.strategy, 'boundary-aware:openai-responses');
  const stream = provider.wrapStreamFn({ model, modelId: model.id, streamFn: resolved.streamFn });
  const context = { messages: [{ role: 'user', content: 'Test credentials', timestamp: Date.now() }] };
  async function infer(apiKey = auth.apiKey, requestModel = model) {
    const response = await stream(requestModel, context, { apiKey });
    const [events, result] = await Promise.all([Array.fromAsync(response), response.result()]);
    const terminal = events.at(-1);
    assert.deepEqual(terminal.type === 'error' ? terminal.error : terminal.message, result);
    return result;
  }
  assert.equal((await infer()).stopReason, 'stop');
  assert.equal(probes.length, 0, 'successful inference must not trigger credential verification');
  assert.equal(inference[0].authorization, `Bearer ${realKey}`);
  assert.equal(inference[0].payload.service_tier, 'priority');

  // This valid HTTP error loses its diagnostic status token during the host's real redaction.
  // Stable auth identifiers must still trigger exactly one probe and avoid auth_permanent.
  inferenceStatus = 401;
  discoveryStatus = 200;
  const beforeRedactedProbe = probes.length;
  const onResponse = [];
  const rawFailure = await (await resolved.streamFn(model, context, {
    apiKey: auth.apiKey, onResponse: response => onResponse.push(response.status),
  })).result();
  assert.equal(rawFailure.errorCode, 'deactivated_workspace');
  assert.equal(rawFailure.errorMessage, '[Malformed diagnostic JSON redacted]');
  assert.deepEqual(onResponse, [], 'the regression must cover a rejected request without response metadata');
  assert.equal(classify(rawFailure, { providerOwner: provider }), 'auth_permanent');
  const normalized = await infer();
  assert.equal(probes.length, beforeRedactedProbe + 1);
  assert.equal(normalized.errorCode, 'cliproxyapi_upstream_auth_failed');
  assert.equal(normalized.errorBody, undefined);
  assert.equal(classify(normalized, { providerOwner: provider }), 'server_error');
  assert.equal(profileFailure({ failoverReason: classify(normalized, { providerOwner: provider }), providerStarted: true }), null);

  // Reuse the same stream across turns: changes in credential validity must not be cached.
  for (const status of [401, 403]) {
    inferenceStatus = status;
    for (const checkStatus of [200, 401, 403, 503, 429, 200]) {
      discoveryStatus = checkStatus;
      const before = probes.length;
      const beforeInference = inference.length;
      const result = await infer();
      const reason = classify(result, { providerOwner: provider });
      const rejected = checkStatus === 401 || checkStatus === 403;
      assert.equal(reason, rejected ? 'auth' : 'server_error');
      assert.equal(profileFailure({ failoverReason: reason, providerStarted: true }), rejected ? 'auth' : null);
      assert.notEqual(result.errorCode, 'deactivated_workspace', 'upstream permanent-auth codes must not override verification');
      assert.equal(result.errorBody, undefined);
      assert.equal(probes.length, before + 1, 'event/result consumers must share one verification');
      assert.equal(probes.at(-1), inference.at(-1).authorization, 'verification must use the exact request credential');
      assert.equal(inference.length, beforeInference + 1, 'the plugin must not retry inference itself');
    }
  }
  inferenceStatus = 429;
  const beforeOtherError = probes.length;
  await infer();
  assert.equal(probes.length, beforeOtherError, 'non-401/403 errors must not trigger verification');
  process.env.CPA_HOST_PROFILE_KEY = 'replacement-profile-key';
  const replacement = await resolveApiKeyForProvider({ provider: provider.id, cfg, secretSentinels: true });
  inferenceStatus = 401;
  discoveryStatus = 200;
  assert.equal((await infer(replacement.apiKey)).errorCode, 'cliproxyapi_upstream_auth_failed');
  assert.equal(probes.at(-1), 'Bearer replacement-profile-key');

  // The real host fallback runner must advance to the configured backup without plugin-owned retries.
  const attempted = [];
  const fallback = await runWithModelFallback({
    cfg, provider: provider.id, model: model.id, skipAuthProfileRuntime: true,
    run: async (providerId, modelId) => {
      attempted.push(`${providerId}/${modelId}`);
      const result = await infer(replacement.apiKey, { ...model, id: modelId });
      if (result.stopReason === 'error') throw new FailoverError(result.errorMessage, {
        provider: providerId, model: modelId, reason: classify(result, { providerOwner: provider }), code: result.errorCode,
      });
      return result;
    },
  });
  assert.deepEqual(attempted, ['cliproxyapi/auth-model', 'cliproxyapi/backup-model']);
  assert.equal(fallback.model, 'backup-model');
  assert.equal(fallback.result.stopReason, 'stop');
  assert.equal((await readdir(state)).includes('cliproxyapi-auth'), false);
  console.log('PASS: installed host transport, redacted auth-error verification, sentinel-safe probes, mid-run changes, auth isolation, and configured fallback');
} finally {
  for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
  Object.assign(process.env, savedEnv);
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  await rm(state, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
}
