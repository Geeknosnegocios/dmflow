/** Narrow service-role boundary for account-owned dashboard data.
 * Unknown tables and all unscoped mutation forms are deliberately unavailable.
 */
export function createAccountClient(raw: any, accountId: string) {
  if (!accountId) throw new Error('Owned account required');
  const owned = new Set(['rules','events','tracked_links','followups','dm_senders']);
  return { from(table: string): any {
    if (!owned.has(table) && table !== 'accounts' && table !== 'link_clicks') throw new Error('Table outside account scope');
    const filter = (query: any) => query.eq(table === 'accounts' ? 'id' : 'account_id', accountId);
    const validate = (value: any) => {
      if (!value || Array.isArray(value) || ('account_id' in value && value.account_id !== accountId)) throw new Error('Account mismatch');
    };
    return {
      select(columns = '*', options?: any) {
        if (table === 'link_clicks') return raw.from(table).select(`${columns},tracked_links!inner(account_id)`,options).eq('tracked_links.account_id',accountId);
        return filter(raw.from(table).select(columns,options));
      },
      insert(value: any) {
        if (!owned.has(table)) throw new Error('Mutation unavailable');
        validate(value);
        return raw.from(table).insert({ ...(table === 'rules' ? {active:false} : {}), ...value, account_id:accountId });
      },
      update(value: any) {
        if (!owned.has(table)) throw new Error('Mutation unavailable');
        validate(value);
        return filter(raw.from(table).update(value));
      },
      delete() {
        if (!owned.has(table)) throw new Error('Mutation unavailable');
        return filter(raw.from(table).delete());
      },
    };
  }};
}
