import { workerAuthorized } from '@/lib/worker-auth';
import { NextRequest, NextResponse } from 'next/server';
import { supabaseAdmin } from '@/lib/supabase';
import { processDueFollowups } from '@/lib/followup-worker';
import { drainAutomationJobs } from '@/lib/automation-worker';

export const runtime='nodejs';
export const dynamic='force-dynamic';
export const maxDuration=60;
export async function GET(req:NextRequest) {
  const secret=process.env.CRON_SECRET;
  if(!workerAuthorized(req,secret))return NextResponse.json({error:'unauthorized'},{status:401});
  try {return NextResponse.json({jobs:await drainAutomationJobs(supabaseAdmin()),followups:await processDueFollowups(req)});}
  catch {return NextResponse.json({error:'automation_worker_failed'},{status:503});}
}
