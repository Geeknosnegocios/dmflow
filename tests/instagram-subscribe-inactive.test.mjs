import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import crypto from 'node:crypto';
import { verifyMetaSignature } from '../lib/signature.ts';

const account = { id: '40e19ad6-aee2-4197-ae0d-73a5570f9ccf', active: false,
  owner_user_id: 'owner', ig_username: 'andrey.geek', ig_business_id: '17841466323195661',
  app_id: '2244869129392110', ig_access_token: 'fixture-token', app_secret: 'fixture-secret' };
function load(path, stubs, fetch) {
  if (!fs.existsSync(new URL(`../${path}`, import.meta.url))) return {};
  const module = { exports: {} };
  vm.runInNewContext(ts.transpileModule(fs.readFileSync(new URL(`../${path}`, import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText, { module, exports: module.exports, require: id => {
    assert.ok(id in stubs, `Unexpected import ${id}`); return stubs[id];
  }, URL, Response, AbortSignal, fetch });
  return module.exports;
}
function fixture(options = {}) {
  const calls = [];
  const queries = [];
  const fetch = async (url, init) => {
    calls.push({ url, init });
    assert.equal(init.headers.Authorization, 'Bearer fixture-token');
    assert.equal(url.includes('fixture-token'), false);
    if (options.networkError) throw new Error('fixture-token fixture-secret');
    if (options.providerError) return Response.json({ error: { message: 'fixture-token fixture-secret' } }, { status: 400 });
    if (url.includes('/me?')) return Response.json({ id: 'scoped', user_id: options.wrongIdentity ? 'wrong' : account.ig_business_id, username: 'andrey.geek' });
    if (init.method === 'POST') return Response.json({ success: !options.rejected });
    return Response.json({ data: options.opaqueApp ? [{ id: 'opaque-provider-id', subscribed_fields: ['comments', 'messages'] }] : options.extraFields ? [{ id: account.app_id, subscribed_fields: ['comments', 'messages', 'messaging_seen'] }] : [] });
  };
  const rollout = load('lib/instagram-webhook-rollout.ts', {}, fetch);
  const route = load('app/api/admin/subscribe/route.ts', {
    'next/server': { NextResponse: class extends Response { static json(body, init) { return Response.json(body, init); } } },
    '@/lib/auth': { getProfile: async () => options.unauthenticated ? null : { id: 'owner' } },
    '@/lib/selected-account': { requireOwnedAccount: async () => { if (options.foreign) throw new Error('foreign'); return { ...account, ...options.account }; } },
    '@/lib/meta': {}, '@/lib/instagram-webhook-rollout': rollout,
    '@/lib/signature': { verifyMetaSignature },
    '@/lib/supabase': { supabaseAdmin: () => ({ from(table) {
      assert.equal(table, 'raw_webhooks');
      return { select(fields) { queries.push(['select', fields]); return this; },
        eq(key, value) { queries.push([key, value]); return this; }, order() { return this; },
        maybeSingle: async () => ({ data: options.sample ?? null, error: null }),
        limit: async count => { assert.equal(count, 5); return { data: [{ id: 'receipt', signature_valid: true }], error: null }; },
      };
    } }) },
  }, fetch);
  const request = (body = { account_id: account.id, confirmation: 'receive_only_comments_messages' }, origin = 'https://dmflow.vercel.app') => new Request('https://dmflow.vercel.app/api/admin/subscribe', {
    method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  return { route, calls, request, queries };
}

test('owned inactive allowlisted account can request only comments/messages after identity verification', async () => {
  const f = fixture();
  const response = await f.route.POST(f.request());
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.automation_active, false);
  assert.equal(body.subscription_accepted, true);
  assert.deepEqual(body.requested_fields, ['comments', 'messages']);
  assert.equal(f.calls.filter(c => c.init.method === 'POST').length, 1);
  const write = f.calls.find(c => c.init.method === 'POST');
  assert.equal(new URL(write.url).pathname, '/v25.0/17841466323195661/subscribed_apps');
  assert.deepEqual(JSON.parse(write.init.body), { subscribed_fields: ['comments', 'messages'] });
});

test('no provider calls for missing auth, foreign ownership, wrong origin, wrong scope or active account', async () => {
  for (const options of [{ unauthenticated: true }, { foreign: true }, { account: { active: true } },
    { account: { id: 'foreign' } }, { account: { ig_username: 'wrong' } },
    { account: { ig_business_id: 'other' } }, { account: { app_id: 'other' } },
    { account: { owner_user_id: 'other' } }]) {
    const f = fixture(options);
    assert.ok((await f.route.POST(f.request())).status >= 400);
    assert.equal(f.calls.length, 0);
  }
  for (const [body, origin] of [[{}, 'https://dmflow.vercel.app'],
    [{ account_id: account.id, confirmation: 'receive_only_comments_messages', fields: ['messages'] }, 'https://dmflow.vercel.app'],
    [{ account_id: 'other', confirmation: 'receive_only_comments_messages' }, 'https://dmflow.vercel.app'],
    [{ account_id: account.id, confirmation: 'receive_only_comments_messages' }, 'https://attacker.test']]) {
    const f = fixture();
    assert.ok((await f.route.POST(f.request(body, origin))).status >= 400);
    assert.equal(f.calls.length, 0);
  }
});

test('provider identity mismatch and failures cannot subscribe or expose credentials', async () => {
  for (const options of [{ wrongIdentity: true }, { providerError: true }, { networkError: true }, { rejected: true }]) {
    const f = fixture(options);
    const response = await f.route.POST(f.request());
    assert.ok(response.status >= 400);
    const text = await response.text();
    assert.equal(text.includes('fixture-token'), false);
    assert.equal(text.includes('fixture-secret'), false);
    if (!options.rejected) assert.equal(f.calls.filter(c => c.init.method === 'POST').length, 0);
  }
});

test('readback reports actual fields and never silently removes app-wide extra fields', async () => {
  const f = fixture({ extraFields: true });
  const response = await f.route.POST(f.request());
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.app_fields_may_be_broader, true);
  assert.equal(body.readback_confirmed, true);
  assert.equal(f.calls.filter(c => c.init.method !== 'GET').length, 1);
});

test('authenticated receipt inspection filters to the approved inactive account and returns no payload or secrets', async () => {
  const f = fixture();
  const response = await f.route.GET(new Request(`https://dmflow.vercel.app/api/admin/subscribe?account_id=${account.id}&diagnostics=1`));
  assert.equal(response.status, 200);
  assert.equal((await response.json()).receipts[0].signature_valid, true);
  assert.deepEqual(f.queries, [
    ['select', 'id,received_at,field,signature_valid,matched_account_id'],
    ['ig_object_id', '17841466323195661'], ['matched_account_id', account.id],
  ]);
  assert.equal(f.calls.length, 0);
});

test('readback accepts a sole provider subscription with an opaque ID instead of mistaking it for the OAuth client ID', async () => {
  const f = fixture({ opaqueApp: true });
  const response = await f.route.POST(f.request());
  const body = await response.json();
  assert.equal(body.readback_confirmed, true);
  assert.deepEqual(body.observed_fields, ['comments', 'messages']);
});

test('signed synthetic sample is verified read-only without mapping fictitious ID to the real account', async () => {
  const raw_body = JSON.stringify({ object: 'instagram', entry: [{ id: '0', changes: [{ field: 'comments', value: {} }] }] });
  for (const secret of ['fixture-secret', 'wrong']) {
    const sample = { id: '76edfaae-5525-433e-a3a8-ec59998a9a7a', ig_object_id: '0', field: 'comments', matched_account_id: null,
      raw_body, signature_header: 'sha256=' + crypto.createHmac('sha256', secret).update(raw_body).digest('hex') };
    const f=fixture({sample});
    const response=await f.route.GET(new Request(`https://dmflow.vercel.app/api/admin/subscribe?account_id=${account.id}&diagnostics=1&sample_receipt_id=${sample.id}`));
    const body=await response.json();
    assert.equal(response.status,200);
    assert.equal(body.synthetic_sample.signature_valid,secret==='fixture-secret');
    assert.equal(body.synthetic_sample.target_account_match,false);
    const output=JSON.stringify(body);
    for (const sensitive of [raw_body,sample.signature_header,'fixture-secret']) assert.equal(output.includes(sensitive),false);
    assert.equal(f.calls.length,0);
  }
});

test('synthetic diagnostics refuse real-account receipts, existing associations and truncated bodies', async () => {
  for (const change of [{ ig_object_id: account.ig_business_id }, { matched_account_id: account.id },
    { field: 'messages' }, { raw_body: 'x'.repeat(8000) }]) {
    const sample={id:'76edfaae-5525-433e-a3a8-ec59998a9a7a',ig_object_id:'0',field:'comments',matched_account_id:null,raw_body:'{}',...change};
    const f=fixture({sample});
    const response=await f.route.GET(new Request(`https://dmflow.vercel.app/api/admin/subscribe?account_id=${account.id}&diagnostics=1&sample_receipt_id=${sample.id}`));
    assert.ok(response.status>=400);
    assert.equal(f.calls.length,0);
  }
});
