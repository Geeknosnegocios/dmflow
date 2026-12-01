import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import crypto from 'node:crypto';
import { verifyMetaSignature } from '../lib/signature.ts';
import { pickRule } from '../lib/match.ts';

// Execute the actual route with isolated storage and fail on any outbound work.
function fixture({ active = false, lookupError = false, found = true, signatureValid = true, receiveOnly = false, emptyRules = false } = {}) {
  const state = { signatureChecks: 0, updates: 0, queries: [], updateValues: [] };
  const account = { id: receiveOnly ? '40e19ad6-aee2-4197-ae0d-73a5570f9ccf' : 'fixture-account', active, app_secret: 'fixture-secret',
    ig_username: 'andrey.geek', ig_business_id: '17841466323195661', app_id: '2244869129392110' };
  const forbidden = () => { throw new Error('Unexpected outbound work'); };
  const db = { rpc: async (name) => { assert.ok(['record_instagram_inbound','enqueue_automation_job'].includes(name)); state.enqueues=(state.enqueues??0)+1; return { data: [{ is_first_dm: true }], error: null }; }, from(table) {
    assert.ok((emptyRules ? ['accounts','raw_webhooks','rules','events','dm_senders'] : ['accounts', 'raw_webhooks']).includes(table), `Unexpected processing: ${table}`);
    const filters = [];
    state.queries.push({ table, filters });
    return {
      select() { return this; }, eq(key, value) { filters.push([key, value]); return this; }, or() { return this; },
      is() { return this; }, limit() { return this; }, order() { return this; },
      then(resolve) { resolve({ data: [], error: null }); },
      insert() { return { select() { return this; }, single: async () => ({ data: { id: 'this-receipt' }, error: null }), then: resolve => resolve({ error: null }) }; },
      update(value) { state.updates++; state.updateValues.push(value); return this; },
      async maybeSingle() {
        if (emptyRules && table !== 'accounts') return { data: null, error: null };
        if (lookupError) return { data: null, error: { message: 'fixture database failure' } };
        // GET honors every filter; POST deliberately returns the account even if
        // its active filter is lost/ignored, to verify the in-memory safety gate.
        const token = filters.find(([key]) => key === 'verify_token');
        const objectId = filters.find(([key]) => key === 'ig_business_id');
        const matches = found && (!receiveOnly || !objectId || objectId[1] === account.ig_business_id) && (!token || (token[1] === 'fixture-verify' &&
          filters.every(([key, value]) => key !== 'active' || value === active)));
        return { data: matches ? account : null, error: null };
      },
    };
  } };
  const rolloutModule = { exports: {} };
  const rolloutPath = new URL('../lib/instagram-webhook-rollout.ts', import.meta.url);
  if (fs.existsSync(rolloutPath)) vm.runInNewContext(ts.transpileModule(fs.readFileSync(rolloutPath, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText, { module: rolloutModule, exports: rolloutModule.exports });
  const stubs = {
    'next/server': { after: () => {}, NextResponse: class extends Response { static json(body) { return Response.json(body); } } },
    '@/lib/supabase': { supabaseAdmin: () => db },
    '@/lib/automation-worker': { drainAutomationJobs: forbidden },
    '@/lib/signature': { verifyMetaSignature: (body, signature, secret) => { state.signatureChecks++; return receiveOnly ? verifyMetaSignature(body, signature, secret) : signatureValid; } },
    '@/lib/instagram-webhook-rollout': rolloutModule.exports,
    '@/lib/comment-rules': { isOwnInstagramComment: () => false, permitsTestComment: forbidden, publicReplyFor: forbidden },
    '@/lib/match': { pickRule: emptyRules ? pickRule : forbidden },
    '@/lib/meta': { replyToComment: forbidden, sendPrivateReply: forbidden, sendDirectMessage: forbidden },
    '@/lib/tracking': { resolveBaseUrl: () => 'https://fixture.test', buildTrackedButtons: forbidden },
    '@/lib/placeholders': { interpolate: forbidden },
    '@/lib/outgoing-webhook': { dispatchOutgoing: forbidden },
    '@/lib/sentiment': { checkSentimentFilter: forbidden },
    '@/lib/variant-picker': { pickVariant: forbidden },
  };
  const path = new URL('../app/api/webhook/instagram/route.ts', import.meta.url);
  const compiled = ts.transpileModule(fs.readFileSync(path, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const module = { exports: {} };
  vm.runInNewContext(compiled, {
    module, exports: module.exports, require: id => {
      assert.ok(id in stubs, `Unexpected import: ${id}`); return stubs[id];
    }, URL, Response, console: { warn() {} }, process: { env: {} }, fetch: forbidden,
  });
  return { route: module.exports, state };
}

test('webhook verification accepts the correct token for an inactive account without writes or processing', async () => {
  const f = fixture();
  const response = await f.route.GET(new Request('https://fixture.test/api/webhook/instagram?hub.mode=subscribe&hub.verify_token=fixture-verify&hub.challenge=challenge-123'));
  assert.equal(response.status, 200);
  assert.equal(await response.text(), 'challenge-123');
  assert.match(response.headers.get('content-type'), /text\/plain/);
  assert.equal(f.state.queries.length, 1);
  assert.equal(f.state.signatureChecks, 0);
  assert.equal(f.state.updates, 0);
});

test('active account with zero rules cannot send for comment, first DM or story reply', async () => {
  for (const entry of [
    {id:'fixture-ig',changes:[{field:'comments',value:{id:'comment',text:'KEYWORD'}}]},
    {id:'fixture-ig',messaging:[{timestamp:Date.now()-1000,sender:{id:'person'},recipient:{id:'fixture-ig'},message:{mid:'message',text:'hello'}}]},
    {id:'fixture-ig',messaging:[{timestamp:Date.now()-1000,sender:{id:'person'},recipient:{id:'fixture-ig'},message:{mid:'story-message',text:'hello',reply_to:{story:{id:'story'}}}}]},
  ]) {
    const f=fixture({active:true,emptyRules:true});
    const response=await f.route.POST(new Request('https://fixture.test/',{method:'POST',body:JSON.stringify({entry:[entry]})}));
    assert.equal(response.status,200);
    assert.equal(f.state.signatureChecks,1);
    assert.equal(f.state.enqueues,1); // processing is deferred; no inline send
  }
});

test('webhook verification remains fail-closed for missing parameters, wrong tokens and database failures', async () => {
  for (const [options, query, expected] of [
    [{}, '', 400], [{}, '?hub.mode=invalid&hub.verify_token=fixture-verify&hub.challenge=x', 400],
    [{}, '?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=x', 403],
    [{ found: false }, '?hub.mode=subscribe&hub.verify_token=fixture-verify&hub.challenge=x', 403],
    [{ lookupError: true }, '?hub.mode=subscribe&hub.verify_token=fixture-verify&hub.challenge=x', 403],
  ]) {
    const f = fixture(options);
    assert.equal((await f.route.GET(new Request(`https://fixture.test/${query}`))).status, expected);
    assert.equal(f.state.updates, 0);
  }
});

test('inactive POST acknowledges comments and messages without signature processing, rules, sends or followups', async () => {
  const f = fixture();
  const response = await f.route.POST(new Request('https://fixture.test/api/webhook/instagram', {
    method: 'POST', headers: { 'x-hub-signature-256': 'sha256=fixture' },
    body: JSON.stringify({ object: 'instagram', entry: [{ id: 'fixture-ig',
      changes: [{ field: 'comments', value: { id: 'comment', text: 'KEYWORD' } }],
      messaging: [{ sender: { id: 'person' }, message: { mid: 'message', text: 'KEYWORD' } }],
    }] }),
  }));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true });
  assert.equal(f.state.signatureChecks, 0);
  assert.equal(f.state.updates, 0);
});

test('approved inactive account verifies real HMAC but cannot run handlers, even on a valid notification', async () => {
  const rawBody = JSON.stringify({ object: 'instagram', entry: [{ id: '17841466323195661',
    changes: [{ field: 'comments', value: { id: 'comment', text: 'KEYWORD' } }],
    messaging: [{ sender: { id: 'person' }, message: { text: 'KEYWORD' } }],
  }] });
  for (const secret of ['fixture-secret', 'wrong-secret']) {
    const f = fixture({ receiveOnly: true });
    const signature = 'sha256=' + crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
    const response = await f.route.POST(new Request('https://fixture.test/', {
      method: 'POST', headers: { 'x-hub-signature-256': signature }, body: rawBody,
    }));
    assert.equal(response.status, 200);
    assert.equal(f.state.signatureChecks, 1);
    assert.equal(f.state.updates, 1);
    assert.equal(f.state.updateValues[0].signature_valid, secret === 'fixture-secret');
    const update = f.state.queries.find(q => q.table === 'raw_webhooks' && q.filters.length);
    assert.ok(update.filters.some(([key, value]) => key === 'id' && value === 'this-receipt'));
  }
});

test('approved account receives its own diagnostic even when it is not the first batch entry', async () => {
  const rawBody = JSON.stringify({ object: 'instagram', entry: [
    { id: 'unrelated', changes: [] },
    { id: '17841466323195661', changes: [{ field: 'comments', value: { id: 'comment' } }] },
  ] });
  const f = fixture({ receiveOnly: true });
  const signature = 'sha256=' + crypto.createHmac('sha256', 'fixture-secret').update(rawBody).digest('hex');
  await f.route.POST(new Request('https://fixture.test/', { method: 'POST', body: rawBody, headers: { 'x-hub-signature-256': signature } }));
  assert.equal(f.state.signatureChecks, 1);
  const ownReceipts = f.state.queries.filter(q => q.table === 'raw_webhooks');
  assert.equal(ownReceipts.length, 3); // request receipt, approved entry receipt, exact-id update
});

test('active POST still validates the signature and never processes an invalid one', async () => {
  for (const signatureValid of [false, true]) {
    const f = fixture({ active: true, signatureValid });
    const response = await f.route.POST(new Request('https://fixture.test/', {
      method: 'POST', body: JSON.stringify({ entry: [{ id: 'fixture-ig',
        changes: signatureValid ? [] : [{ field: 'comments', value: { id: 'comment', text: 'KEYWORD' } }],
        messaging: signatureValid ? [] : [{ sender: { id: 'person' }, message: { text: 'KEYWORD' } }],
      }] }),
    }));
    assert.equal(response.status, 200);
    assert.equal(f.state.signatureChecks, 1);
    assert.equal(f.state.updates, 1);
  }
});
