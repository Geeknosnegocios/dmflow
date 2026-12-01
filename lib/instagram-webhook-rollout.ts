import type { Account } from '@/types/db';

export const RECEIVE_ONLY_ACCOUNT_ID = '40e19ad6-aee2-4197-ae0d-73a5570f9ccf';
const IG_ACCOUNT_ID = '17841466323195661';
const APP_ID = '2244869129392110';
const GRAPH = 'https://graph.instagram.com/v25.0';
const FIELDS = ['comments', 'messages'];

// This rollout is deliberately not a general-purpose activation endpoint.
export function isReceiveOnlyAccount(account: Account): boolean {
  return account.id === RECEIVE_ONLY_ACCOUNT_ID && account.active === false &&
    account.ig_username === 'andrey.geek' && account.ig_business_id === IG_ACCOUNT_ID &&
    account.app_id === APP_ID;
}

async function graph(path: string, token: string, method: 'GET' | 'POST' = 'GET', body?: unknown) {
  try {
    const response = await fetch(`${GRAPH}${path}`, {
      method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(15000),
    });
    const data = await response.json();
    if (!response.ok || data?.error) throw new Error('provider request failed');
    return data;
  } catch {
    // Provider messages and exceptions can contain credentials. Never return them.
    throw new Error('provider request failed');
  }
}

export async function subscribeReceiveOnly(account: Account) {
  if (!isReceiveOnlyAccount(account)) throw new Error('account outside rollout');
  const identity = await graph('/me?fields=id,user_id,username', account.ig_access_token);
  if (String(identity.user_id ?? identity.id) !== IG_ACCOUNT_ID || identity.username !== 'andrey.geek') {
    throw new Error('provider identity mismatch');
  }
  const result = await graph(`/${IG_ACCOUNT_ID}/subscribed_apps`, account.ig_access_token, 'POST', { subscribed_fields: FIELDS });
  if (result.success !== true) throw new Error('subscription not accepted');
  // A readback failure must not invite a blind second POST after an accepted write.
  let apps: Array<{ id?: string; subscribed_fields?: string[] }> | null = null;
  try {
    const readback = await graph(`/${IG_ACCOUNT_ID}/subscribed_apps`, account.ig_access_token);
    if (Array.isArray(readback.data)) apps = readback.data;
  } catch { /* accepted, awaiting reconciliation */ }
  // The account-scoped endpoint returned a different opaque provider ID in
  // production. A sole subscription is unambiguous; do not guess among several.
  const fields = apps?.length === 1 ? apps[0].subscribed_fields ?? [] : [];
  return {
    account_id: account.id, automation_active: false, subscription_accepted: true,
    requested_fields: FIELDS, observed_fields: fields,
    readback_confirmed: FIELDS.every(field => fields.includes(field)),
    app_fields_may_be_broader: fields.some(field => !FIELDS.includes(field)),
    next_action: FIELDS.every(field => fields.includes(field)) ? 'synthetic_test_only' : 'inspect_before_retry',
  };
}
