type Identity = { id: string; user_id?: string; username: string; account_type: string };
type StoredAccount = { id: string; owner_user_id: string | null };
type ConnectionRepository = {
  findByInstagramId(id: string): Promise<StoredAccount | null>;
  insert(row: Record<string, unknown>): Promise<{ id: string } | null>;
  update(id: string, owner: string, row: Record<string, unknown>): Promise<{ id: string } | null>;
};

export function instagramRedirectUri(requestUrl: string): string {
  return `${new URL(requestUrl).origin}/auth/instagram/callback`;
}

export async function persistInactiveConnection(repository: ConnectionRepository, input: {
  userId: string; identity: Identity; expectedUsername: string; appId: string;
  appSecret: string; accessToken: string; expiresAt: string; verifyToken: string;
}): Promise<string> {
  const { identity } = input;
  if (!input.userId || !identity.id || !identity.username ||
      identity.username.toLowerCase() !== input.expectedUsername.toLowerCase() ||
      !['BUSINESS', 'MEDIA_CREATOR'].includes(identity.account_type)) {
    throw new Error('Instagram identity does not match the requested professional account');
  }
  const canonicalId = identity.user_id || identity.id;
  const matches = (await Promise.all([...new Set([canonicalId, identity.id])]
    .map(id => repository.findByInstagramId(id)))).filter((row): row is StoredAccount => row !== null);
  if (matches.some(row => row.owner_user_id !== input.userId)) {
    throw new Error('Account owner does not match the authenticated user');
  }
  if (new Set(matches.map(row => row.id)).size > 1) throw new Error('Conflicting Instagram account identities');
  const existing = matches[0];
  const credentials = {
    ig_business_id: canonicalId,
    ig_username: identity.username, ig_access_token: input.accessToken,
    ig_token_expires_at: input.expiresAt, ig_token_refreshed_at: new Date().toISOString(),
    app_id: input.appId, app_secret: input.appSecret, active: false,
  };
  const saved = existing
    ? await repository.update(existing.id, input.userId, credentials)
    : await repository.insert({ ...credentials, owner_user_id: input.userId,
        name: `@${identity.username}`, ig_business_id: canonicalId, verify_token: input.verifyToken });
  if (!saved?.id) throw new Error('Failed to persist Instagram connection');
  return saved.id;
}

export function selectOwnedAccount<T extends { id: string; owner_user_id: string | null; ig_username: string | null }>(
  accounts: T[], owner: string, requestedId?: string,
): T | null {
  const owned = accounts.filter(a => a.owner_user_id === owner && a.ig_username?.toLowerCase() !== 'andreyogeek');
  if (requestedId) return owned.find(a => a.id === requestedId) ?? null;
  return owned.find(a => a.ig_username?.toLowerCase() === 'andrey.geek') ?? owned[0] ?? null;
}

export function canSendFollowup(
  account: { id: string; active: boolean; ig_username?: string | null },
  rule: { account_id: string; active: boolean }, accountId: string,
): boolean {
  return account.active === true && rule.active === true && account.id === accountId &&
    rule.account_id === accountId && account.ig_username?.toLowerCase() !== 'andreyogeek';
}
