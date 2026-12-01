create table dmflow.automation_jobs (
 id uuid primary key default gen_random_uuid(),account_id uuid not null,
 kind text not null check(kind in ('comment','message')),source_id text not null,payload jsonb not null,
 state text not null default 'pending' check(state in ('pending','processing','done','suppressed','needs_review')),
 created_at timestamptz not null default clock_timestamp(),run_after timestamptz not null default clock_timestamp(),
 lease_until timestamptz,claim_token uuid,attempts integer not null default 0,reason text,
 unique(account_id,kind,source_id)
);
create index automation_jobs_pending on dmflow.automation_jobs(run_after,created_at) where state='pending';
create table dmflow.automation_action_attempts (
 id bigint generated always as identity primary key,account_id uuid not null,action_id uuid not null,
 started_at timestamptz not null default clock_timestamp()
);
create index automation_action_budget on dmflow.automation_action_attempts(account_id,started_at);
alter table dmflow.automation_actions add column attempts integer not null default 1;
alter table dmflow.automation_jobs enable row level security;
alter table dmflow.automation_action_attempts enable row level security;
revoke all on dmflow.automation_jobs,dmflow.automation_action_attempts from public,anon,authenticated;
grant select,insert,update on dmflow.automation_jobs,dmflow.automation_action_attempts to service_role;
grant usage,select on sequence dmflow.automation_action_attempts_id_seq to service_role;

create function dmflow.enqueue_automation_job(p_account_id uuid,p_kind text,p_source_id text,p_payload jsonb)
returns uuid language plpgsql security invoker set search_path='' as $$
declare job_id uuid; rules jsonb;
begin
 if p_kind not in ('comment','message') or p_source_id is null or p_source_id='' or p_payload is null
   or jsonb_typeof(p_payload)<>'object' or octet_length(p_payload::text)>32000 then return null; end if;
 perform id from dmflow.accounts where id=p_account_id and active=true
   and ig_username is distinct from 'andreyogeek' for share;
 if not found then return null; end if;
 select coalesce(jsonb_agg(id),'[]'::jsonb) into rules from dmflow.rules where account_id=p_account_id and active=true;
 -- Only notifications received by the new code enter this queue. No INSERT SELECT/backfill.
 insert into dmflow.automation_jobs(account_id,kind,source_id,payload)
 values(p_account_id,p_kind,p_source_id,p_payload||jsonb_build_object('_eligible_rule_ids',rules))
 on conflict do nothing returning id into job_id;
 return job_id;
end $$;

create function dmflow.claim_automation_jobs(p_limit integer default 4)
returns setof dmflow.automation_jobs language plpgsql security invoker set search_path='' as $$
begin
 -- An expired worker may have called the provider. Never restart that job automatically.
 update dmflow.automation_jobs set state='needs_review',reason='expired_worker_lease',claim_token=null
 where state='processing' and lease_until<clock_timestamp();
 update dmflow.automation_jobs j set state='suppressed',reason='account_disabled'
 where state='pending' and not exists(select 1 from dmflow.accounts a where a.id=j.account_id and a.active=true and a.ig_username is distinct from 'andreyogeek');
 return query with picked as (
  select id from dmflow.automation_jobs where state='pending' and run_after<=clock_timestamp()
  order by run_after,created_at for update skip locked limit greatest(1,least(coalesce(p_limit,4),10))
 ) update dmflow.automation_jobs j set state='processing',claim_token=gen_random_uuid(),
 lease_until=clock_timestamp()+interval '120 seconds',attempts=attempts+1
 from picked where j.id=picked.id returning j.*;
end $$;

create function dmflow.settle_automation_job(p_job_id uuid,p_claim uuid,p_state text,p_reason text default null,p_delay_seconds integer default 60)
returns boolean language plpgsql security invoker set search_path='' as $$
declare affected integer;
begin
 if p_state not in ('done','pending','suppressed','needs_review') then return false; end if;
 update dmflow.automation_jobs set state=case when p_state='pending' and attempts>=8 then 'needs_review' else p_state end,
 reason=left(p_reason,80),run_after=clock_timestamp()+make_interval(secs=>greatest(5,least(coalesce(p_delay_seconds,60),1800))),claim_token=null,lease_until=null
 where id=p_job_id and claim_token=p_claim and state='processing';
 get diagnostics affected=row_count;return affected=1;
end $$;
revoke all on function dmflow.enqueue_automation_job(uuid,text,text,jsonb) from public,anon,authenticated;
revoke all on function dmflow.claim_automation_jobs(integer) from public,anon,authenticated;
revoke all on function dmflow.settle_automation_job(uuid,uuid,text,text,integer) from public,anon,authenticated;
grant execute on function dmflow.enqueue_automation_job(uuid,text,text,jsonb) to service_role;
grant execute on function dmflow.claim_automation_jobs(integer) to service_role;
grant execute on function dmflow.settle_automation_job(uuid,uuid,text,text,integer) to service_role;

create or replace function dmflow.claim_automation_action(
 p_account_id uuid,p_rule_id uuid,p_event_id uuid,p_kind text,p_source_id text,p_target text
) returns uuid language plpgsql security invoker set search_path='' as $$
declare e dmflow.events%rowtype; action_id uuid; inbound timestamptz; previous dmflow.automation_actions%rowtype;
begin
 if p_kind not in ('private_reply','direct_message','public_reply','followup')
   or p_source_id is null or p_source_id='' or p_target is null or p_target='' then return null; end if;
 perform id from dmflow.accounts where id=p_account_id and active=true
   and ig_username is distinct from 'andreyogeek' for update;
 if not found then return null; end if;
 perform id from dmflow.rules where id=p_rule_id and account_id=p_account_id and active=true for share;
 if not found then return null; end if;
 select * into e from dmflow.events where id=p_event_id and account_id=p_account_id and rule_id=p_rule_id for update;
 if not found then return null; end if;
 if p_kind in ('private_reply','public_reply') then
   if e.ig_comment_id is distinct from p_target or p_source_id is distinct from p_target
     or e.created_at<=clock_timestamp()-interval '7 days' then return null; end if;
   if p_kind='public_reply' and not e.dm_sent then return null; end if;
 else
   if e.ig_user_id is distinct from p_target then return null; end if;
   select last_inbound_at into inbound from dmflow.dm_senders
     where account_id=p_account_id and ig_user_id=p_target;
   if inbound is null or inbound<=clock_timestamp()-interval '24 hours' or inbound>clock_timestamp() then return null; end if;
   if p_kind='direct_message' and p_source_id is distinct from e.ig_comment_id then return null; end if;
   if p_kind='followup' then
     perform id from dmflow.followups where id::text=p_source_id and account_id=p_account_id
       and rule_id=p_rule_id and event_id=p_event_id and ig_user_id=p_target
       and automation_version=1 and scheduled_for<=clock_timestamp()
       and send_state='not_started' and sent_at is null and skipped_reason is null for update;
     if not found then return null; end if;
   end if;
 end if;
 -- Account row lock serializes the rolling budget and retry eligibility.
 select * into previous from dmflow.automation_actions where account_id=p_account_id and kind=p_kind and source_id=p_source_id;
 if found and not coalesce((previous.state='rejected' and previous.error_code in (4,17,32,613,80004)
   and previous.attempts<4 and previous.started_at<clock_timestamp()-make_interval(secs=>case previous.attempts when 1 then 60 when 2 then 300 else 1200 end)),false) then return null; end if;
 if (select count(*) from dmflow.automation_action_attempts where account_id=p_account_id
   and started_at>=clock_timestamp()-interval '60 seconds')>=12 then return null; end if;
 if previous.id is null then
   insert into dmflow.automation_actions(account_id,rule_id,event_id,source_id,kind,target)
   values(p_account_id,p_rule_id,p_event_id,p_source_id,p_kind,p_target) returning id into action_id;
 else
   if previous.event_id<>p_event_id or previous.rule_id<>p_rule_id or previous.target<>p_target then return null; end if;
   update dmflow.automation_actions set state='started',started_at=clock_timestamp(),finished_at=null,
     error_code=null,message_id=null,attempts=attempts+1 where id=previous.id returning id into action_id;
 end if;
 insert into dmflow.automation_action_attempts(account_id,action_id) values(p_account_id,action_id);
 if action_id is not null then
   if p_kind='followup' then update dmflow.followups set send_state='started' where id::text=p_source_id;
   elsif p_kind='public_reply' then update dmflow.events set public_reply_state='started' where id=p_event_id;
   else update dmflow.events set dm_state='started' where id=p_event_id; end if;
 end if;
 return action_id;
end $$;
