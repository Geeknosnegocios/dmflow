import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';

// Execute the actual route with isolated storage and fail on any outbound work.
function fixture({ active = false, lookupError = false, found = true, signatureValid = true } = {}) {
  const state = { signatureChecks: 0, updates: 0, queries: [] };
  const account = { id: 'fixture-account', active, app_secret: 'fixture-secret' };
  const forbidden = () => { throw new Error('Unexpected outbound work'); };
  const db = { from(table) {
    assert.ok(['accounts', 'raw_webhooks'].includes(table), `Unexpected processing: ${table}`);
    const filters = [];
    state.queries.push({ table, filters });
    return {
      select() { return this; }, eq(key, value) { filters.push([key, value]); return this; },
      is() { return this; }, limit() { return this; },
      insert: async () => ({ error: null }),
      update() { state.updates++; return this; },
      async maybeSingle() {
        if (lookupError) return { data: null, error: { message: 'fixture database failure' } };
        // GET honors every filter; POST deliberately returns the account even if
        // its active filter is lost/ignored, to verify the in-memory safety gate.
        const token = filters.find(([key]) => key === 'verify_token');
        const matches = found && (!token || (token[1] === 'fixture-verify' &&
          filters.every(([key, value]) => key !== 'active' || value === active)));
        return { data: matches ? account : null, error: null };
      },
    };
  } };
  const stubs = {
    'next/server': { NextResponse: class extends Response { static json(body) { return Response.json(body); } } },
    '@/lib/supabase': { supabaseAdmin: () => db },
    '@/lib/signature': { verifyMetaSignature: () => { state.signatureChecks++; return signatureValid; } },
    '@/lib/comment-rules': { isOwnInstagramComment: () => false, permitsTestComment: forbidden, publicReplyFor: forbidden },
    '@/lib/match': { pickRule: forbidden },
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
  assert.ok(f.state.queries.find(q => q.table === 'accounts').filters.some(([key, value]) => key === 'active' && value === true));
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
