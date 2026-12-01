import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';

function routeAuth(path, env) {
  const source = fs.readFileSync(new URL(`../${path}`, import.meta.url), 'utf8') + '\nexport { authOk };';
  const module = { exports: {} };
  vm.runInNewContext(ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText,
    { module, exports: module.exports, process: { env }, require: () => ({}), Buffer });
  return module.exports.authOk;
}

test('every scheduled sending/notification job fails closed for missing secret and spoofed cron UA', () => {
  for (const path of ['app/api/cron/run-followups/route.ts','app/api/cron/refresh-tokens/route.ts','app/api/cron/error-digest/route.ts']) {
    const req = (headers) => new Request('https://fixture.test', { headers });
    assert.equal(routeAuth(path, {})(req({'user-agent':'vercel-cron/1.0'})), false, path);
    assert.equal(routeAuth(path, {CRON_SECRET:'fixture-secret'})(req({'user-agent':'vercel-cron/1.0'})), false, path);
    assert.equal(routeAuth(path, {CRON_SECRET:'fixture-secret'})(req({authorization:'Bearer fixture-secret'})), true, path);
  }
});

test('message handlers stop after a failed or duplicate event insert', () => {
  const source = fs.readFileSync(new URL('../app/api/webhook/instagram/route.ts', import.meta.url), 'utf8');
  const handler = source.slice(source.indexOf('async function handleMessage'));
  assert.match(handler, /if\s*\(!eventRow\?\.id\)\s*return/);
});

test('all automated send paths carry a database action context', () => {
  const source = fs.readFileSync(new URL('../lib/meta.ts', import.meta.url), 'utf8');
  assert.match(source, /runClaimedAction/);
  assert.match(source, /context: AutomationContext/);
});
