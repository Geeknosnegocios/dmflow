import { NextRequest, NextResponse } from 'next/server';
import { getProfile } from '@/lib/auth';
import { requireOwnedAccount } from '@/lib/selected-account';
import { RECEIVE_ONLY_ACCOUNT_ID } from '@/lib/instagram-webhook-rollout';
import { supabaseAdmin } from '@/lib/supabase';
import { workerToken } from '@/lib/worker-auth';

export const runtime='nodejs';
export async function POST(req:NextRequest) {
 const profile=await getProfile();
 if(!profile)return NextResponse.json({error:'unauthorized'},{status:401});
 const origin=req.headers.get('origin');
 if(!origin||!['https://dmflow.vercel.app','https://dmflow.geekacademy.site'].includes(origin)||origin!==new URL(req.url).origin)return NextResponse.json({error:'forbidden_origin'},{status:403});
 try{await requireOwnedAccount(profile.id,RECEIVE_ONLY_ACCOUNT_ID);}catch{return NextResponse.json({error:'forbidden_account'},{status:403});}
 const body=await req.json().catch(()=>null);
 if(body?.confirmation!=='configure_new_event_worker')return NextResponse.json({error:'confirmation_required'},{status:400});
 try {
  const result=await supabaseAdmin().rpc('configure_automation_worker',{p_worker_token:workerToken(process.env.CRON_SECRET)});
  if(result.error||typeof result.data!=='number')throw new Error('configuration_failed');
  return NextResponse.json({installed:true,job_id:result.data,schedule:'* * * * *'},{headers:{'Cache-Control':'no-store'}});
 }catch{return NextResponse.json({error:'worker_configuration_failed'},{status:503});}
}
