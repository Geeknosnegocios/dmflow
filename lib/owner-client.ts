import { requireProfile } from './auth';
import { getSelectedAccount } from './selected-account';
import { supabaseAdmin } from './supabase';
import { createAccountClient } from './account-scope';

export async function selectedAccountClient() {
  const profile = await requireProfile();
  const account = await getSelectedAccount(profile.id);
  if (!account) throw new Error('Conta selecionada não disponível');
  return createAccountClient(supabaseAdmin(), account.id);
}
