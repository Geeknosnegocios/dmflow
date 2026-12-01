alter table dmflow.events add column flow_session_id uuid;
-- Opt-in feature. Existing rules, accounts and publication queues are unchanged.
alter table dmflow.rules
 add column follow_gate boolean not null default false,
 add column follow_prompt text,
 add column continuation_keyword text not null default 'PRONTO';
create table dmflow.instagram_flow_sessions (
 id uuid primary key default gen_random_uuid(),account_id uuid not null,rule_id uuid not null,
 source_event_id uuid not null,ig_user_id text not null,ig_username text,
 state text not null default 'opening' check(state in ('opening','waiting','delivering','delivered','needs_review','expired')),
 last_check text check(last_check in ('following','not_following','unknown')),
 pending_inbound_mid text,created_at timestamptz not null default clock_timestamp(),
 expires_at timestamptz not null default clock_timestamp()+interval '7 days',
 unique(account_id,rule_id,ig_user_id)
);
create unique index instagram_flow_one_open on dmflow.instagram_flow_sessions(account_id,ig_user_id)
 where state in ('opening','waiting','delivering','needs_review');
alter table dmflow.instagram_flow_sessions enable row level security;
revoke all on dmflow.instagram_flow_sessions from public,anon,authenticated;
grant select,insert,update on dmflow.instagram_flow_sessions to service_role;

create function dmflow.reserve_follow_gate(p_account_id uuid,p_rule_id uuid,p_event_id uuid,p_user_id text,p_username text)
returns uuid language plpgsql security invoker set search_path='' as $$
declare session_id uuid;
begin
 if p_user_id is null or p_user_id='' then return null; end if;
 perform id from dmflow.accounts where id=p_account_id and active=true and lower(ig_username) is distinct from 'andreyogeek' for update;
 if not found then return null; end if;
 select id into session_id from dmflow.instagram_flow_sessions where account_id=p_account_id and rule_id=p_rule_id and source_event_id=p_event_id;
 if found then return session_id; end if;
 perform r.id from dmflow.rules r join dmflow.events e on e.rule_id=r.id
 where r.id=p_rule_id and r.account_id=p_account_id and r.active=true and r.follow_gate=true
 and r.post_id is not null and r.post_id=e.ig_media_id and e.id=p_event_id and e.account_id=p_account_id and e.ig_user_id=p_user_id;
 if not found then return null; end if;
 update dmflow.instagram_flow_sessions set state='expired' where account_id=p_account_id and ig_user_id=p_user_id
 and state in ('opening','waiting') and expires_at<=clock_timestamp();
 select id into session_id from dmflow.instagram_flow_sessions where account_id=p_account_id and rule_id=p_rule_id
 and source_event_id=p_event_id and ig_user_id=p_user_id and state in ('opening','waiting') and expires_at>clock_timestamp();
 if found then return session_id; end if;
 insert into dmflow.instagram_flow_sessions(account_id,rule_id,source_event_id,ig_user_id,ig_username)
 values(p_account_id,p_rule_id,p_event_id,p_user_id,p_username) on conflict do nothing returning id into session_id;
 return session_id;
end $$;

create function dmflow.complete_follow_gate_opening(p_session_id uuid,p_recipient_id text)
returns boolean language plpgsql security invoker set search_path='' as $$
declare s dmflow.instagram_flow_sessions%rowtype;
begin
 if p_recipient_id is null or p_recipient_id='' then return false; end if;
 select * into s from dmflow.instagram_flow_sessions where id=p_session_id and state in ('opening','waiting');
 if not found then return false; end if;
 perform id from dmflow.accounts where id=s.account_id for update;
 if not exists(select 1 from dmflow.events where id=s.source_event_id and account_id=s.account_id and rule_id=s.rule_id and dm_sent=true) then return false; end if;
 -- Bind the continuation to the canonical recipient returned by the private-reply API.
 update dmflow.instagram_flow_sessions set ig_user_id=p_recipient_id,state='waiting' where id=s.id;
 update dmflow.events set ig_user_id=p_recipient_id where id=s.source_event_id;
 return true;
end $$;
revoke all on function dmflow.reserve_follow_gate(uuid,uuid,uuid,text,text) from public,anon,authenticated;
revoke all on function dmflow.complete_follow_gate_opening(uuid,text) from public,anon,authenticated;
grant execute on function dmflow.reserve_follow_gate(uuid,uuid,uuid,text,text) to service_role;
grant execute on function dmflow.complete_follow_gate_opening(uuid,text) to service_role;

create index automation_jobs_account_state on dmflow.automation_jobs(account_id,state,run_after,created_at);
create or replace function dmflow.claim_automation_jobs(p_limit integer default 4)
returns setof dmflow.automation_jobs language plpgsql security invoker set search_path='' as $$
declare candidate dmflow.automation_jobs%rowtype;
begin
 update dmflow.automation_jobs set state='needs_review',reason='expired_worker_lease',claim_token=null
 where state='processing' and lease_until<clock_timestamp();
 update dmflow.automation_jobs j set state='suppressed',reason='account_disabled_or_expired'
 where state='pending' and ((kind='comment' and created_at<=clock_timestamp()-interval '7 days')
   or not exists(select 1 from dmflow.accounts a where a.id=j.account_id and a.active=true and lower(a.ig_username) is distinct from 'andreyogeek'));
 -- FIFO within an account; fair head-of-line selection across accounts. A second
 -- worker must not race another conversation job for the same account.
 for candidate in
   with heads as (
     select distinct on(account_id) id from dmflow.automation_jobs
     where state='pending' and run_after<=clock_timestamp() order by account_id,run_after,created_at
   ) select j.* from dmflow.automation_jobs j join heads h on h.id=j.id
     where not exists(select 1 from dmflow.automation_jobs busy where busy.account_id=j.account_id and busy.state='processing' and busy.lease_until>clock_timestamp())
     order by j.run_after,j.created_at for update of j skip locked limit greatest(1,least(coalesce(p_limit,4),10))
 loop
   if not pg_try_advisory_xact_lock(hashtextextended('dmflow-job:'||candidate.account_id::text,0)) then continue; end if;
   if exists(select 1 from dmflow.automation_jobs busy where busy.account_id=candidate.account_id and busy.state='processing' and busy.lease_until>clock_timestamp()) then continue; end if;
   update dmflow.automation_jobs set state='processing',claim_token=gen_random_uuid(),
     lease_until=clock_timestamp()+interval '120 seconds',attempts=attempts+1
     where id=candidate.id and state='pending' returning * into candidate;
   if found then return next candidate; end if;
 end loop;
end $$;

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
 if p_kind in ('private_reply','direct_message') and e.dm_sent then return null; end if;
 if p_kind in ('private_reply','public_reply') then
   if e.ig_comment_id is distinct from p_target or p_source_id is distinct from p_target
     or e.created_at<=clock_timestamp()-interval '7 days' then return null; end if;
   if p_kind='public_reply' and not e.dm_sent then return null; end if;
 else
   if e.ig_user_id is distinct from p_target then return null; end if;
   select last_inbound_at into inbound from dmflow.dm_senders
     where account_id=p_account_id and ig_user_id=p_target;
   if inbound is null or inbound<=clock_timestamp()-interval '24 hours' or inbound>clock_timestamp() then return null; end if;
   if p_kind='direct_message' then
     if e.flow_session_id is not null and p_source_id=e.flow_session_id::text then
       perform id from dmflow.instagram_flow_sessions where id=e.flow_session_id and account_id=p_account_id
         and rule_id=p_rule_id and ig_user_id=p_target and state='waiting' and last_check='following'
         and pending_inbound_mid=e.ig_comment_id and expires_at>clock_timestamp() for update;
       if not found then return null; end if;
     elsif p_source_id is distinct from e.ig_comment_id then return null; end if;
   end if;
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
   if p_kind='direct_message' and e.flow_session_id is not null and p_source_id=e.flow_session_id::text then
     update dmflow.instagram_flow_sessions set state='delivering' where id=e.flow_session_id;
   end if;
   if p_kind='followup' then update dmflow.followups set send_state='started' where id::text=p_source_id;
   elsif p_kind='public_reply' then update dmflow.events set public_reply_state='started' where id=p_event_id;
   else update dmflow.events set dm_state='started' where id=p_event_id; end if;
 end if;
 return action_id;
end $$;
