import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import ts from 'typescript';
import * as connection from '../lib/instagram-connection.ts';

const require = createRequire(import.meta.url);
function loadRoute(path, stubs, fetchImpl = async () => { throw new Error('Unexpected network request'); }, extra = '', logger = console) {
  let source = fs.readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
  if(path==='app/api/cron/run-followups/route.ts') {
    const helper=loadRoute('lib/followup-worker.ts',stubs,fetchImpl,'',logger);
    stubs={...stubs,'@/lib/followup-worker':helper};
  }
  const compiled = ts.transpileModule(source + extra, { compilerOptions: { esModuleInterop: true, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText;
  const module = { exports: {} };
  vm.runInNewContext(compiled, {
    module, exports: module.exports, require: id => id in stubs ? stubs[id] : require(id),
    URL, URLSearchParams, Request, Response, AbortSignal, console: logger, Buffer,
    process: { env: { META_IG_APP_ID: 'fixture-app', META_IG_APP_SECRET: 'fixture-secret', CRON_SECRET: 'fixture-cron' } }, fetch: fetchImpl,
  }, { filename: path });
  return module.exports;
}
function callbackFixture(options = {}) {
  const jar = new Map(Object.entries({ ig_oauth_user: 'owner', ig_oauth_state: 'state', ig_oauth_username: 'andrey.geek' }));
  const state = { writes: [], fetches: 0, filters: [], logs: [] };
  const db = { from(table) {
    assert.equal(table, 'accounts');
    let action = 'lookup';
    return {
      select() { return this; }, eq(key, value) { state.filters.push([key, value]); return this; },
      maybeSingle: async () => ({ data: options.existing ?? null, error: options.lookupError ?? null }),
      insert(row) { action = 'insert'; state.writes.push(row); return this; },
      update(row) { action = 'update'; state.writes.push(row); return this; },
      single: async () => ({ data: options.writeError ? null : { id: action === 'insert' ? 'new' : 'existing' }, error: options.writeError ?? null }),
    };
  } };
  const route = loadRoute('app/auth/instagram/callback/route.ts', {
    'next/headers': { cookies: async () => ({ get: key => jar.has(key) ? { value: jar.get(key) } : undefined, delete: key => jar.delete(key), set: (key, value) => jar.set(key, value) }) },
    '@/lib/supabase': { supabaseAdmin: () => db },
    '@/lib/auth': { getProfile: async () => options.profile === undefined ? { id: 'owner' } : options.profile },
    '@/lib/instagram-connection': connection,
    '@/lib/selected-account': { ACCOUNT_COOKIE: 'dmflow_selected_account' },
  }, async (url, init) => {
    state.fetches++;
    if (options.failFetch === state.fetches) {
      if (options.networkError) throw new Error('fixture-secret fixture-short-token fixture-long-token code=fixture');
      if (options.invalidJson) return new Response('fixture-secret', { status: 502 });
      return Response.json({ error: { code: 190, error_subcode: 460, message: options.providerMessage ?? 'fixture-secret fixture-short-token code=fixture' } }, { status: 400 });
    }
    if (state.fetches === 1) {
      assert.equal(init.body.get('redirect_uri'), 'https://dmflow.vercel.app/auth/instagram/callback');
      return Response.json({ access_token: 'fixture-short-token' });
    }
    if (state.fetches === 2) return Response.json({ access_token: 'fixture-long-token', expires_in: 3600 });
    assert.equal(init.headers.Authorization, 'Bearer fixture-long-token');
    assert.ok(new URL(url).searchParams.get('fields').split(',').includes('user_id'));
    return Response.json({ id: 'scoped-id', user_id: 'canonical-id', username: options.username ?? 'andrey.geek', account_type: 'BUSINESS' });
  }, '', { error: (...args) => state.logs.push(args), info: (...args) => state.logs.push(args) });
  return { state, jar, route, request: new Request('https://dmflow.vercel.app/auth/instagram/callback?code=fixture&state=state') };
}

test('callback identifies each failed boundary with allowlisted diagnostics and no credentials', async () => {
  for (const [options, stage] of [
    [{ failFetch: 1 }, 'short_token'], [{ failFetch: 2 }, 'long_token'],
    [{ failFetch: 3 }, 'identity'], [{ failFetch: 1, networkError: true }, 'short_token'],
    [{ failFetch: 2, invalidJson: true }, 'long_token'],
    [{ username: 'wrong-account' }, 'identity_validation'],
    [{ lookupError: 'fixture-secret' }, 'account_lookup'],
    [{ writeError: 'fixture-secret' }, 'account_insert'],
    [{ existing: { id: 'existing', owner_user_id: 'owner' }, writeError: 'fixture-secret' }, 'account_update'],
  ]) {
    const f = callbackFixture(options);
    const result = await f.route.GET(f.request);
    const location = new URL(result.headers.get('location'));
    assert.equal(location.searchParams.get('ig_stage'), stage);
    const diagnostic = f.state.logs.at(-1)?.[1];
    assert.equal(diagnostic?.stage, stage);
    assert.equal(diagnostic?.outcome, 'failed');
    assert.match(diagnostic?.reference ?? '', /^[0-9a-f-]{36}$/);
    assert.equal(location.searchParams.get('ig_ref'), diagnostic.reference);
    if (options.failFetch && !options.networkError) assert.equal(diagnostic.http_status, options.invalidJson ? 502 : 400);
    if (options.failFetch && !options.networkError && !options.invalidJson) assert.equal(diagnostic.provider_code, 190);
    if (options.failFetch === 2) assert.equal(diagnostic.token_family, 'other');
    const output = JSON.stringify(f.state.logs) + result.headers.get('location');
    for (const secret of ['fixture-secret', 'fixture-short-token', 'fixture-long-token', 'code=fixture', 'wrong-account']) assert.equal(output.includes(secret), false);
    assert.equal(f.jar.has('dmflow_selected_account'), false);
  }
});

test('provider failure reasons use a fixed vocabulary instead of echoing provider text', async () => {
  for (const [providerMessage, reason] of [
    ['Invalid client_secret fixture-secret', 'app_credentials'],
    ['Invalid platform app fixture-secret', 'app_identity'],
    ['Cannot parse access token fixture-secret', 'access_token'],
    ['Unsupported get request fixture-secret', 'unsupported_request'],
    ['fixture-secret', 'unclassified'],
  ]) {
    const f = callbackFixture({ failFetch: 2, providerMessage });
    await f.route.GET(f.request);
    assert.equal(f.state.logs.at(-1)?.[1].provider_reason, reason);
    assert.equal(JSON.stringify(f.state.logs).includes('fixture-secret'), false);
  }
});

test('actual callback creates only an inactive owned account and selects it after confirmed storage', async () => {
  const f = callbackFixture();
  const result = await f.route.GET(f.request);
  assert.equal(result.headers.get('location'), 'https://dmflow.vercel.app/dashboard/settings?connected=1');
  assert.equal(f.state.writes.length, 1);
  assert.equal(f.state.writes[0].active, false);
  assert.equal(f.state.writes[0].owner_user_id, 'owner');
  assert.equal(f.state.writes[0].ig_business_id, 'canonical-id');
  assert.equal(f.jar.get('dmflow_selected_account'), 'new');
  assert.equal(f.jar.has('ig_oauth_state'), false);
});
test('callback rejects a switched login session without contacting Instagram or storage', async () => {
  for (const profile of [null, { id: 'intruder' }]) {
    const f = callbackFixture({ profile });
    const result = await f.route.GET(f.request);
    assert.ok(new URL(result.headers.get('location')).searchParams.has('ig_error'));
    assert.equal(f.state.fetches, 0);
    assert.equal(f.state.writes.length, 0);
  }
});
test('callback never reports success after lookup/write failure or wrong identity', async () => {
  for (const options of [{ lookupError: 'fixture-failure' }, { writeError: 'fixture-failure' }, { username: 'wrong-account' }, { existing: { id: 'foreign', owner_user_id: 'another-owner' } }]) {
    const f = callbackFixture(options);
    const result = await f.route.GET(f.request);
    assert.equal(new URL(result.headers.get('location')).searchParams.has('connected'), false);
    assert.equal(f.jar.has('dmflow_selected_account'), false);
    assert.equal(result.headers.get('location').includes('fixture-secret'), false);
  }
});
test('reconnecting updates only the owned row and always keeps automation disabled', async () => {
  const f = callbackFixture({ existing: { id: 'existing', owner_user_id: 'owner', active: true } });
  await f.route.GET(f.request);
  assert.equal(f.state.writes[0].active, false);
  assert.ok(f.state.filters.some(([key, value]) => key === 'owner_user_id' && value === 'owner'));
  assert.equal('owner_user_id' in f.state.writes[0], false);
});
test('subscribe GET only inspects an explicitly owned account; POST cannot activate webhook', async () => {
  let subscribed = 0, inspections = 0;
  const route = loadRoute('app/api/admin/subscribe/route.ts', {
    '@/lib/auth': { getProfile: async () => ({ id: 'owner' }) },
    '@/lib/selected-account': { requireOwnedAccount: async (owner, id) => {
      assert.equal(owner, 'owner'); if (id !== 'owned') throw new Error('foreign');
      return { id, name: 'fixture', ig_access_token: 'fixture-token' };
    } },
    '@/lib/meta': { subscribeApp: async () => { subscribed++; },
      getSubscribedApps: async () => { inspections++; return { ok: true }; }, whoAmI: async () => ({ ok: true }) },
    '@/lib/instagram-webhook-rollout': {},
    '@/lib/supabase': {},
    '@/lib/signature': {},
  });
  assert.equal((await route.GET(new Request('https://dmflow.vercel.app/api/admin/subscribe'))).status, 400);
  assert.equal((await route.GET(new Request('https://dmflow.vercel.app/api/admin/subscribe?account_id=foreign'))).status, 403);
  assert.equal((await route.GET(new Request('https://dmflow.vercel.app/api/admin/subscribe?account_id=owned'))).status, 200);
  assert.equal((await route.POST()).status, 403);
  assert.equal(subscribed, 0); assert.equal(inspections, 1);
});
test('followup route defers inactive and mismatched rules without sending or consuming pending rows', async () => {
  for (const change of [{ accountActive: false }, { ruleActive: false }, { ruleAccount: 'other' }, { username: 'andreyogeek' }]) {
    let sends = 0, writes = 0;
    const route = loadRoute('app/api/cron/run-followups/route.ts', {
      '@/lib/supabase': { supabaseAdmin: () => ({ from(table) {
        const data = table === 'followups' ? [{ id: 'f', account_id: 'a', rule_id: 'r', rule: { account_id: 'a' } }]
          : table === 'accounts' ? { id: 'a', active: change.accountActive ?? true, ig_username: change.username ?? 'andrey.geek' }
          : { id: 'r', account_id: change.ruleAccount ?? 'a', active: change.ruleActive ?? true };
        const query = { select() { return this; }, is() { return this; }, lte() { return this; }, order() { return this; }, eq() { return this; }, neq() { return this; },
          limit: async () => ({ data }), range: async () => ({ data }), maybeSingle: async () => ({ data }), update() { writes++; return this; } };
        return query;
      } }) },
      '@/lib/meta': { sendDirectMessage: async () => { sends++; return { ok: true }; } },
      '@/lib/tracking': { resolveBaseUrl: () => 'https://example.test', buildTrackedButtons: async () => { throw new Error('Unexpected tracking'); } },
      '@/lib/placeholders': { interpolate: value => value }, '@/lib/instagram-connection': connection,
    });
    const response = await route.GET(new Request('https://dmflow.vercel.app/api/cron/run-followups', { headers: { authorization: 'Bearer fixture-cron' } }));
    assert.equal((await response.json()).results[0].status, 'deferred');
    assert.equal(sends, 0); assert.equal(writes, 0);
  }
});

test('inactive account allows rule preview but blocks actual test DM before any Graph call', async () => {
  let graphCalls = 0, sends = 0;
  const route = loadRoute('app/api/admin/test-rule/route.ts', {
    '@/lib/supabase-server': { supabaseServer: async () => ({ auth: { getUser: async () => ({ data: { user: { id: 'owner' } } }) } }) },
    '@/lib/supabase': { supabaseAdmin: () => ({ from(table) {
      const data = table === 'rules' ? { id: 'r', account_id: 'a', dm_message: 'fixture message' }
        : { id: 'a', owner_user_id: 'owner', active: false, ig_username: 'andrey.geek' };
      return { select() { return this; }, eq() { return this; }, maybeSingle: async () => ({ data }) };
    } }) },
    '@/lib/meta': { sendDirectMessage: async () => { sends++; return { ok: true }; } },
    '@/lib/tracking': { resolveBaseUrl: () => 'https://example.test', buildTrackedButtons: async () => [] },
    '@/lib/placeholders': { interpolate: value => value },
  }, async () => { graphCalls++; return Response.json({ id: 'self' }); });
  const request = preview => { const data = new FormData(); data.set('rule_id', 'r'); if (preview) data.set('preview_only', 'true');
    return new Request('https://dmflow.vercel.app/api/admin/test-rule', { method: 'POST', body: data }); };
  assert.equal((await route.POST(request(true))).status, 200);
  assert.equal((await route.POST(request(false))).status, 409);
  assert.equal(graphCalls, 0); assert.equal(sends, 0);
});

for (const mismatch of [false, true]) test(`fifty ${mismatch ? 'cross-account' : 'disabled'} followups cannot starve an eligible followup behind them`, async () => {
  let sent = 0;
  const rows = [...Array.from({ length: 50 }, (_, i) => ({ id: `disabled-${i}`, account_id: 'off', rule_id: 'r-off', account: { active: mismatch, ig_username: 'fixture' }, rule: { active: true, account_id: mismatch ? 'wrong' : 'off' } })),
    { id: 'eligible', account_id: 'on', rule_id: 'r-on', account: { active: true, ig_username: 'fixture' }, rule: { active: true, account_id: 'on' } }];
  const route = loadRoute('app/api/cron/run-followups/route.ts', {
    '@/lib/supabase': { supabaseAdmin: () => ({ from(table) {
      let key; let filtered = [...rows];
      return { select() { return this; }, is() { return this; }, lte() { return this; }, order() { return this; }, gt() { return this; },
        eq(field, value) { if (field === 'id') key = value;
          if (field === 'account.active') filtered = filtered.filter(r => r.account.active === value);
          if (field === 'rule.active') filtered = filtered.filter(r => r.rule.active === value);
          return this; },
        neq(field, value) { if (field === 'account.ig_username') filtered = filtered.filter(r => r.account.ig_username !== value); return this; },
        limit: async count => ({ data: table === 'followups' ? filtered.slice(0, count) : [] }),
        range: async (start, end) => ({ data: table === 'followups' ? filtered.slice(start, end + 1) : [] }),
        maybeSingle: async () => ({ data: table === 'dm_senders' ? {last_inbound_at:new Date(Date.now()-1000).toISOString()} : table === 'accounts'
          ? { id: key, active: key === 'on', ig_username: 'fixture' }
          : { id: key, active: true, account_id: key === 'r-on' ? 'on' : 'off', followup_message: 'fixture' } }),
        update() { return this; },
      };
    } }) },
    '@/lib/meta': { sendDirectMessage: async () => { sent++; return { ok: true }; } },
    '@/lib/tracking': { resolveBaseUrl: () => 'https://example.test', buildTrackedButtons: async () => [] },
    '@/lib/placeholders': { interpolate: value => value }, '@/lib/instagram-connection': connection,
  });
  await route.GET(new Request('https://dmflow.vercel.app/api/cron/run-followups', { headers: { authorization: 'Bearer fixture-cron' } }));
  assert.equal(sent, 1);
});
