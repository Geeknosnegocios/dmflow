import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import {createAutomationDb} from './helpers/automation-db.mjs';
import {workerToken,workerAuthorized} from '../lib/worker-auth.ts';
test('worker credential is derived and scoped; cron UA and absent secret never authorize',()=>{
 const secret='fixture-general-secret';const token=workerToken(secret);assert.notEqual(token,secret);
 assert.equal(workerAuthorized(new Request('https://fixture.test',{headers:{'user-agent':'vercel-cron'}}),secret),false);
 assert.equal(workerAuthorized(new Request('https://fixture.test',{headers:{authorization:`Bearer ${token}`}}),secret),true);
 assert.equal(workerAuthorized(new Request('https://fixture.test'),undefined),false);
});
test('scheduler config is private, idempotent and keeps credentials out of cron command text',async()=>{
 const d=await createAutomationDb(2);try{
  await d.exec(`create schema vault; create schema cron;
   create table vault.secrets(id uuid primary key default gen_random_uuid(),name text unique,secret text);
   create view vault.decrypted_secrets as select id,name,secret as decrypted_secret from vault.secrets;
   create function vault.create_secret(s text,n text,descr text) returns uuid language sql as $$insert into vault.secrets(name,secret)values(n,s)returning id$$;
   create table cron.job(jobid bigint generated always as identity primary key,jobname text unique,schedule text,command text);
   create function cron.schedule(n text,s text,c text) returns bigint language sql as $$insert into cron.job(jobname,schedule,command)values(n,s,c)on conflict(jobname)do update set schedule=excluded.schedule,command=excluded.command returning jobid$$;`);
  const file=fs.readdirSync(new URL('../supabase/migrations/',import.meta.url)).find(n=>n.endsWith('_phase2_worker_scheduler.sql'));
  await d.exec(fs.readFileSync(new URL(`../supabase/migrations/${file}`,import.meta.url),'utf8'));
  const token='a'.repeat(64);const call=()=>d.query('select dmflow.configure_automation_worker($1) as id',[token]);
  assert.ok((await call()).rows[0].id);await call();
  const jobs=(await d.query('select * from cron.job')).rows;assert.equal(jobs.length,1);assert.equal(jobs[0].command.includes(token),false);
  assert.equal((await d.query('select count(*)::int n from vault.secrets')).rows[0].n,1);
  assert.equal((await d.query("select has_function_privilege('anon','dmflow.configure_automation_worker(text)','execute') allowed")).rows[0].allowed,false);
 }finally{await d.close();}
});
