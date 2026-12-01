import { cookies } from 'next/headers';
import { supabaseAdmin } from './supabase';
import { selectOwnedAccount } from './instagram-connection';
import type { Account } from '@/types/db';

export const ACCOUNT_COOKIE = 'dmflow_selected_account';

export async function getOwnedAccounts(userId: string): Promise<Account[]> {
  const { data, error } = await supabaseAdmin().from('accounts').select('*')
    .eq('owner_user_id', userId).neq('ig_username', 'andreyogeek')
    .order('created_at', { ascending: true });
  if (error) throw new Error('Não foi possível carregar as contas.');
  return (data ?? []) as Account[];
}

export async function getSelectedAccount(userId: string): Promise<Account | null> {
  const accounts = await getOwnedAccounts(userId);
  const requested = (await cookies()).get(ACCOUNT_COOKIE)?.value;
  return selectOwnedAccount(accounts, userId, requested);
}

export async function requireOwnedAccount(userId: string, accountId: string): Promise<Account> {
  const account = selectOwnedAccount(await getOwnedAccounts(userId), userId, accountId);
  if (!account) throw new Error('Conta não disponível para este usuário.');
  return account;
}
