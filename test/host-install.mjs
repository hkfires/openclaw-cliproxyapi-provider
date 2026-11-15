// Install the real npm archive in production mode, then load it in OpenClaw with only its normal host peer link.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const state = await mkdtemp(join(tmpdir(), 'cpa-host-install-'));
let requests = 0;
const server = createServer((req, res) => {
  assert.equal(req.headers.authorization, 'Bearer install-test-key');
  assert.equal(req.url, '/v1/models?client_version=openclaw');
  requests++;
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify({ data: [{ id: 'installed-model' }] }));
});
try {
  assert.ok(process.env.npm_execpath, 'Run installation tests through npm scripts');
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/^(CLIPROXYAPI_|CPA_|OPENCLAW_)/.test(key)) delete env[key];
  Object.assign(env, {
    OPENCLAW_STATE_DIR: state, OPENCLAW_CONFIG_PATH: join(state, 'openclaw.json'),
    CLIPROXYAPI_BASE_URL: `http://127.0.0.1:${server.address().port}`,
    CLIPROXYAPI_API_KEY: 'install-test-key',
    npm_config_offline: 'true', npm_config_audit: 'false', npm_config_fund: 'false',
  });
  const { stdout: packed } = await exec(process.execPath, [process.env.npm_execpath,
    'pack', '--ignore-scripts', '--json', '--pack-destination', state,
  ], { env, timeout: 30000 });
  const packedInfo = JSON.parse(packed)[0];
  const archive = join(state, packedInfo.filename);
  const consumer = join(state, 'consumer');
  await mkdir(consumer);
  const packageName = 'openclaw-cliproxyapi-provider';
  const archiveSpec = `file:${archive.replaceAll('\\', '/')}`;
  const consumerManifest = { private: true, dependencies: { [packageName]: archiveSpec } };
  const pluginManifest = JSON.parse(await readFile(resolve('package.json'), 'utf8'));
  assert.equal(pluginManifest.dependencies?.['@openclaw/ai'], undefined, 'the host owns the AI transport dependency');
  // Reuse the committed production resolutions so this install test is deterministic and offline.
  const lock = JSON.parse(await readFile(resolve('package-lock.json'), 'utf8'));
  const packages = Object.fromEntries(Object.entries(lock.packages).filter(([name, entry]) => name && !entry.dev));
  packages[''] = consumerManifest;
  packages[`node_modules/${packageName}`] = {
    version: pluginManifest.version, resolved: archiveSpec, integrity: packedInfo.integrity,
    dependencies: pluginManifest.dependencies, peerDependencies: pluginManifest.peerDependencies,
    peerDependenciesMeta: pluginManifest.peerDependenciesMeta,
  };
  await writeFile(join(consumer, 'package.json'), JSON.stringify(consumerManifest));
  await writeFile(join(consumer, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, requires: true, packages }));
  await exec(process.execPath, [process.env.npm_execpath,
    'ci', '--omit=dev', '--ignore-scripts', '--offline', '--no-audit', '--no-fund',
  ], { cwd: consumer, env, timeout: 120000, maxBuffer: 8 * 1024 * 1024 });
  const pluginDir = join(consumer, 'node_modules', 'openclaw-cliproxyapi-provider');
  await mkdir(join(pluginDir, 'node_modules'), { recursive: true });
  await symlink(resolve('node_modules/openclaw'), join(pluginDir, 'node_modules', 'openclaw'), 'junction');
  await writeFile(env.OPENCLAW_CONFIG_PATH, JSON.stringify({ plugins: {
    allow: ['cliproxyapi'], load: { paths: [pluginDir] }, entries: { cliproxyapi: { enabled: true } },
  } }));
  const cli = resolve('node_modules/openclaw/openclaw.mjs');
  async function run(...args) {
    return (await exec(process.execPath, [cli, ...args], { env, timeout: 180000, maxBuffer: 8 * 1024 * 1024 })).stdout;
  }
  const inspected = JSON.parse(await run('plugins', 'inspect', 'cliproxyapi', '--runtime', '--json'));
  assert.equal(inspected.plugin.status, 'loaded');
  assert.equal(resolve(dirname(inspected.plugin.source), '..'), pluginDir);
  const manifest = JSON.parse(await readFile(join(pluginDir, 'package.json'), 'utf8'));
  assert.equal(manifest.name, 'openclaw-cliproxyapi-provider');
  assert.equal(manifest.dependencies?.['@openclaw/ai'], undefined);
  const require = createRequire(join(pluginDir, 'package.json'));
  assert.throws(() => require.resolve('@openclaw/ai/transports'), { code: 'MODULE_NOT_FOUND' },
    'the installed plugin must work without its own AI transport package');
  const models = JSON.parse(await run('models', 'list', '--refresh', '--all', '--provider', 'cliproxyapi', '--json'));
  assert.ok(JSON.stringify(models).includes('cliproxyapi/installed-model'));
  assert.ok(requests > 0, 'installed plugin must successfully refresh models');
  console.log('PASS: production npm archive installs and loads with only the OpenClaw host peer link');
} finally {
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  await rm(state, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
}
