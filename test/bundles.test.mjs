// The deployable files. Vercel loads api/<name>.js with require(); with
// --no-experimental-require-module a bundle that still pulls an ES module in fails exactly the
// way it would fail there. Also: vercel.json, the Action and .gitignore agree with the code.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as C from '../src/constants.js';
import { buildAll, names, root } from '../scripts/build.mjs';

const vercel = JSON.parse(fs.readFileSync(path.join(root, 'vercel.json'), 'utf8'));
const ALL = ['app', 'board', 'claim', 'coin', 'crank', 'launch', 'search', 'stats'];

test('eight functions', () => {
  assert.deepEqual([...names].sort(), ALL);
  assert.deepEqual(fs.readdirSync(path.join(root, 'src', 'handlers')).sort(), ALL.map((n) => `${n}.js`));
});

for (const name of ALL) {
  test(`api/${name}.js loads with require() under Vercel's runtime rule and exports a handler`, () => {
    assert.ok(fs.existsSync(path.join(root, 'api', `${name}.js`)), 'run `npm run build` first');
    const r = spawnSync(
      process.execPath,
      ['--no-experimental-require-module', '-e', `const h = require('./api/${name}.js'); process.stdout.write(typeof h + ':' + h.length)`],
      { cwd: root, encoding: 'utf8', timeout: 60_000, env: { PATH: process.env.PATH } },
    );
    assert.equal(r.status, 0, r.stderr.slice(-800));
    assert.equal(r.stdout, 'function:2', 'module.exports is (req, res) => ...');
  });
}

/** Runs every bundle once in a child process with only the given environment; fetch is a tripwire. */
function askBundles(env, requests) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shipped-root-'));
  const script = `
    const reqs = ${JSON.stringify(requests)};
    const out = {};
    (async () => {
      for (const [n, req] of Object.entries(reqs)) {
        const h = require(${JSON.stringify(path.join(root, 'api'))} + '/' + n + '.js');
        const res = { headers: {}, setHeader(k, v) { this.headers[k] = v; }, end(b) { this.body = b; } };
        await h({ headers: {}, ...req }, res);
        out[n] = [res.statusCode, JSON.parse(res.body)];
      }
      process.stdout.write(JSON.stringify(out));
    })();`;
  const guard = `globalThis.fetch = () => { throw new Error('network used'); };`;
  const r = spawnSync(process.execPath, ['--no-experimental-require-module', '-e', guard + script], { cwd: dir, env: { PATH: process.env.PATH, ...env }, encoding: 'utf8', timeout: 60_000 });
  assert.equal(r.status, 0, r.stderr.slice(-800));
  return JSON.parse(r.stdout);
}

test('the bundles with no environment: calm answers, the crank answers only the secret, nothing leaves the process', () => {
  const user = 'GzqLbzrK3H5vBNUpRRYKXSCRdx7mE8A5YfYQn4dHhM5Q';
  const out = askBundles({}, {
    board: { method: 'GET', url: '/api/board' },
    stats: { method: 'GET', url: '/api/stats' },
    coin: { method: 'GET', url: '/api/coin?mint=GzqLbzrK3H5vBNUpRRYKXSCRdx7mE8A5YfYQn4dHhM5Q' },
    launch: { method: 'POST', url: '/api/launch', body: { url: 'https://apps.apple.com/us/app/daft-app/id1065803457', ticker: 'DAFT', user } },
    claim: { method: 'POST', url: '/api/claim/code', body: {} },
    crank: { method: 'POST', url: '/api/crank', headers: { authorization: 'Bearer s3cret' } },
    app: { method: 'GET', url: '/api/app?url=nope' },
    search: { method: 'GET', url: '/api/search' },
  });
  for (const n of ['board', 'stats', 'coin', 'launch']) assert.deepEqual([out[n][0], out[n][1].error], [503, 'database_not_configured'], n);
  assert.deepEqual([out.claim[0], out.claim[1].error], [503, 'not_configured']);
  assert.deepEqual(out.crank, [401, { ok: false, error: 'unauthorized' }]);
  assert.deepEqual([out.app[0], out.app[1].error], [400, 'bad_url']);
  assert.deepEqual([out.search[0], out.search[1].error], [400, 'bad_query']);
  const withSecret = askBundles({ CRON_SECRET: 's3cret' }, { crank: { method: 'POST', url: '/api/crank', headers: { authorization: 'Bearer s3cret' } } });
  assert.deepEqual([withSecret.crank[0], withSecret.crank[1].error], [503, 'not_configured'], 'no MASTER_SEED: the crank does not start');
});

test('api/ is up to date with src/ (rebuild and compare)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shipped-build-'));
  const built = await buildAll(dir);
  assert.equal(built.length, ALL.length);
  for (const b of built) {
    const committed = fs.readFileSync(path.join(root, 'api', `${b.name}.js`));
    assert.ok(committed.equals(fs.readFileSync(b.file)), `api/${b.name}.js is stale: run \`npm run build\``);
  }
});

test('vercel.json: eight functions, the crank gets 60 s, rewrites for /confirm and /claim/<action>, nothing built there', () => {
  assert.deepEqual(Object.keys(vercel.functions).sort(), ALL.map((n) => `api/${n}.js`));
  assert.equal(vercel.functions['api/crank.js'].maxDuration, 60);
  assert.ok(C.CRANK_BUDGET_MS < vercel.functions['api/crank.js'].maxDuration * 1000);
  assert.equal(vercel.buildCommand, '');
  const rw = Object.fromEntries(vercel.rewrites.map((r) => [r.source, r.destination]));
  assert.equal(rw['/api/launch/confirm'], '/api/launch?action=confirm');
  assert.equal(rw['/api/claim/:action'], '/api/claim?action=:action');
  assert.equal(rw['/a/:id'], '/index.html');
  assert.deepEqual(fs.readdirSync(path.join(root, 'api')).sort(), ALL.map((n) => `${n}.js`), 'api/ holds the bundles and nothing else');
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  assert.equal(pkg.engines.node, '22.x');
  assert.equal(pkg.dependencies, undefined, 'the deploy needs no install: everything is inside the bundles');
  for (const dep of ['@pump-fun/pump-sdk', '@pump-fun/pump-swap-sdk', '@neondatabase/serverless', '@electric-sql/pglite', 'esbuild']) assert.ok(pkg.devDependencies[dep], dep);
  const ignore = fs.readFileSync(path.join(root, '.vercelignore'), 'utf8').split('\n').map((l) => l.trim());
  for (const line of ['node_modules', 'src', 'test', 'scripts', '.github', '.env*']) assert.ok(ignore.includes(line), `.vercelignore has ${line}`);
});

test('the Action rings every 30 minutes at :21 and :51 with the secret; .gitignore keeps .env* out', () => {
  const yml = fs.readFileSync(path.join(root, '.github', 'workflows', 'crank.yml'), 'utf8');
  assert.ok(yml.includes(`cron: "${C.CRANK_CRON}"`));
  assert.equal(C.CRANK_CRON, '21,51 * * * *');
  assert.match(yml, /workflow_dispatch/);
  assert.match(yml, /concurrency:/);
  assert.ok(yml.includes("SITE_URL: ${{ vars.SITE_URL || 'https://shippedpad.fun' }}"));
  assert.ok(yml.includes('CRON_SECRET: ${{ secrets.CRON_SECRET }}'));
  assert.match(yml, /curl -sS --max-time 90 -X POST -H "Authorization: Bearer \$CRON_SECRET" "\$SITE_URL\/api\/crank"/);
  assert.ok(!/prop|swapbench|agent|master|spotify|artist/i.test(yml), 'nothing of a sister project is left in it');
  const gi = fs.readFileSync(path.join(root, '.gitignore'), 'utf8').split('\n').map((l) => l.trim().replace(/\/$/, ''));
  for (const line of ['.env*', 'node_modules', '.vercel']) assert.ok(gi.includes(line), `.gitignore has ${line}`);
});

test('no secret-looking value anywhere in the files that ship or are committed', () => {
  const files = ['vercel.json', '.github/workflows/crank.yml', ...fs.readdirSync(path.join(root, 'src')).filter((f) => /\.(c?js)$/.test(f)).map((f) => `src/${f}`),
    ...fs.readdirSync(path.join(root, 'src', 'handlers')).map((f) => `src/handlers/${f}`)];
  for (const f of files) {
    const text = fs.readFileSync(path.join(root, f), 'utf8');
    assert.ok(!/api-key=[A-Za-z0-9-]{12,}/.test(text), `${f}: an RPC key`);
    assert.ok(!/postgres(ql)?:\/\/[^\s'"`]+:[^\s'"`]+@/.test(text), `${f}: a database password`);
    assert.ok(!/\b[0-9a-f]{64}\b/i.test(text), `${f}: a 32-byte hex value`);
    assert.ok(!/Bearer [A-Za-z0-9]{20,}/.test(text), `${f}: a bearer token`);
  }
});
