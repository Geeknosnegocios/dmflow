// O agendador só chama o trabalhador quando há o que fazer (e a cada 15 min, por segurança).
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import { createAutomationDb } from './helpers/automation-db.mjs';

const read = (path) => fs.readFileSync(new URL(path, import.meta.url), 'utf8');
const account = '00000000-0000-0000-0000-000000000001';
const rule = '00000000-0000-0000-0000-000000000002';
const event = '00000000-0000-0000-0000-000000000003';

async function scheduled() {
  const db = await createAutomationDb(3);
  await db.exec(`create schema vault; create schema cron; create schema net;
    create table vault.secrets(id uuid primary key default gen_random_uuid(),name text unique,secret text);
    create view vault.decrypted_secrets as select id,name,secret as decrypted_secret from vault.secrets;
    create function vault.create_secret(s text,n text,descr text) returns uuid language sql as $$insert into vault.secrets(name,secret)values(n,s)returning id$$;
    create table cron.job(jobid bigint generated always as identity primary key,jobname text unique,schedule text,command text);
    create function cron.schedule(n text,s text,c text) returns bigint language sql as $$insert into cron.job(jobname,schedule,command)values(n,s,c)returning jobid$$;
    create function cron.alter_job(job_id bigint,command text) returns void language sql as $$update cron.job set command=$2 where jobid=$1$$;
    create table net.calls(url text);
    create function net.http_get(url text,headers jsonb,timeout_milliseconds int) returns bigint language sql as $$insert into net.calls values(url) returning 1::bigint$$;`);
  const file = fs.readdirSync(new URL('../supabase/migrations/', import.meta.url)).find((n) => n.endsWith('_phase2_worker_scheduler.sql'));
  await db.exec(read(`../supabase/migrations/${file}`));
  await db.query('select dmflow.configure_automation_worker($1)', ['a'.repeat(64)]);
  return db;
}
const command = async (db) => (await db.query('select command from cron.job')).rows[0].command;
// roda o comando agendado como se o relógio estivesse no minuto dado; devolve quantas chamadas saíram
async function tick(db, minute = 7) {
  await db.exec('truncate net.calls');
  await db.exec((await command(db)).replace('extract(minute from now())::int', String(minute)));
  return (await db.query('select count(*)::int n from net.calls')).rows[0].n;
}
const job = (db, source, extra) => db.exec(`insert into dmflow.automation_jobs(account_id,kind,source_id,payload${extra[0]}) values('${account}','message','${source}','{}'${extra[1]})`);
const followup = (db, id, when) => db.exec(`insert into dmflow.followups(id,event_id,account_id,rule_id,ig_user_id,scheduled_for,automation_version,send_state)
  values('00000000-0000-0000-0000-0000000000${id}','${event}','${account}','${rule}','person',${when},1,'not_started')`);

test('fila vazia não chama; o minuto de segurança chama', async () => {
  const db = await scheduled();
  const original = await command(db);
  assert.equal(await tick(db), 1, 'antes: chamava sempre');
  await db.exec(read('../supabase/migrations/20261207180000_worker_only_when_due.sql'));
  assert.equal(await tick(db), 0);
  for (const minute of [0, 15, 30, 45]) assert.equal(await tick(db, minute), 1);
  const changed = await command(db);
  await db.exec(read('../supabase/migrations/20261207180000_worker_only_when_due.sql'));
  assert.equal(await command(db), changed, 'rodar de novo não duplica');
  await db.exec(read('../supabase/rollback/20261207180000_worker_only_when_due_down.sql'));
  assert.equal((await command(db)).trim(), original.trim());
  assert.equal(await tick(db), 1);
  await db.close();
});

test('chama quando há trabalho vencido, inclusive repetição agendada e trabalho preso', async () => {
  const db = await scheduled();
  await db.exec(read('../supabase/migrations/20261207180000_worker_only_when_due.sql'));
  await job(db, 'futuro', [',run_after', ",now()+interval '20 minutes'"]);
  assert.equal(await tick(db), 0, 'repetição ainda não venceu');
  await db.exec(`update dmflow.automation_jobs set run_after=now()-interval '1 second'`);
  assert.equal(await tick(db), 1);
  await db.exec(`update dmflow.automation_jobs set state='processing',lease_until=now()+interval '1 minute'`);
  assert.equal(await tick(db), 0, 'em andamento');
  await db.exec(`update dmflow.automation_jobs set lease_until=now()-interval '1 second'`);
  assert.equal(await tick(db), 1, 'trabalho preso precisa de revisão');
  await db.exec(`update dmflow.automation_jobs set state='done'`);
  assert.equal(await tick(db), 0);
  await db.close();
});

test('chama quando um retorno (follow-up) vence, e não para retorno de regra desligada', async () => {
  const db = await scheduled();
  await db.exec(read('../supabase/migrations/20261207180000_worker_only_when_due.sql'));
  await followup(db, '11', "now()+interval '3 hours'");
  assert.equal(await tick(db), 0);
  await db.exec(`update dmflow.followups set scheduled_for=now()-interval '1 second'`);
  assert.equal(await tick(db), 1);
  await db.exec('update dmflow.rules set active=false');
  assert.equal(await tick(db), 0);
  await db.close();
});
