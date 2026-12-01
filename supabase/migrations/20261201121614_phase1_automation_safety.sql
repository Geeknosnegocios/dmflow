-- Additive only. No activation, queue replay, backfill of consent, or cron changes.
alter table dmflow.dm_senders add column if not exists last_inbound_at timestamptz;
alter table dmflow.events
  add column if not exists dm_state text not null default 'not_started',
  add column if not exists dm_message_id text,
  add column if not exists dm_error_code integer,
  add column if not exists public_reply_state text not null default 'not_started',
  add column if not exists public_reply_id text;
alter table dmflow.followups
  add column if not exists automation_version smallint not null default 0,
  add column if not exists send_state text not null default 'not_started',
  add column if not exists message_id text;

create table dmflow.instagram_inbound_messages (
  account_id uuid not null, message_id text not null, ig_user_id text not null,
  inbound_at timestamptz not null, received_at timestamptz not null default clock_timestamp(),
  primary key(account_id,message_id)
);
create table dmflow.automation_actions (
  id uuid primary key default gen_random_uuid(), account_id uuid not null,
  rule_id uuid not null, event_id uuid not null, source_id text not null,
  kind text not null check(kind in ('private_reply','direct_message','public_reply','followup')),
  target text not null, state text not null default 'started'
    check(state in ('started','accepted','rejected','uncertain')),
  message_id text, error_code integer,
  started_at timestamptz not null default clock_timestamp(), finished_at timestamptz,
  unique(account_id,kind,source_id)
);
alter table dmflow.instagram_inbound_messages enable row level security;
alter table dmflow.automation_actions enable row level security;
revoke all on dmflow.instagram_inbound_messages,dmflow.automation_actions from public,anon,authenticated;
grant select,insert,update on dmflow.instagram_inbound_messages,dmflow.automation_actions to service_role;

create or replace function dmflow.record_instagram_inbound(
 p_account_id uuid,p_user_id text,p_message_id text,p_inbound_at timestamptz
) returns table(is_first_dm boolean) language plpgsql security invoker set search_path='' as $$
declare first_dm boolean; inserted integer;
begin
 if p_user_id is null or p_user_id='' or p_message_id is null or p_message_id=''
   or p_inbound_at is null or p_inbound_at>clock_timestamp() then return; end if;
 perform id from dmflow.accounts where id=p_account_id and active=true
   and ig_username is distinct from 'andreyogeek' for share;
 if not found then return; end if;
 perform pg_advisory_xact_lock(hashtextextended(p_account_id::text||':'||p_user_id,0));
 insert into dmflow.instagram_inbound_messages(account_id,message_id,ig_user_id,inbound_at)
 values(p_account_id,p_message_id,p_user_id,p_inbound_at) on conflict do nothing;
 get diagnostics inserted=row_count;
 if inserted<>1 then return; end if;
 first_dm:=not exists(select 1 from dmflow.dm_senders where account_id=p_account_id and ig_user_id=p_user_id);
 insert into dmflow.dm_senders(account_id,ig_user_id,message_count,last_inbound_at)
 values(p_account_id,p_user_id,1,p_inbound_at)
 on conflict(account_id,ig_user_id) do update set message_count=dmflow.dm_senders.message_count+1,
 last_inbound_at=greatest(dmflow.dm_senders.last_inbound_at,excluded.last_inbound_at);
 return query select first_dm;
end $$;

create or replace function dmflow.claim_automation_action(
 p_account_id uuid,p_rule_id uuid,p_event_id uuid,p_kind text,p_source_id text,p_target text
) returns uuid language plpgsql security invoker set search_path='' as $$
declare e dmflow.events%rowtype; action_id uuid; inbound timestamptz;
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
 insert into dmflow.automation_actions(account_id,rule_id,event_id,source_id,kind,target)
 values(p_account_id,p_rule_id,p_event_id,p_source_id,p_kind,p_target)
 on conflict(account_id,kind,source_id) do nothing returning id into action_id;
 if action_id is not null then
   if p_kind='followup' then update dmflow.followups set send_state='started' where id::text=p_source_id;
   elsif p_kind='public_reply' then update dmflow.events set public_reply_state='started' where id=p_event_id;
   else update dmflow.events set dm_state='started' where id=p_event_id; end if;
 end if;
 return action_id;
end $$;

create or replace function dmflow.finish_automation_action(
 p_action_id uuid,p_state text,p_message_id text,p_error_code integer
) returns boolean language plpgsql security invoker set search_path='' as $$
declare a dmflow.automation_actions%rowtype;
begin
 if p_state not in ('accepted','rejected','uncertain') then return false; end if;
 select * into a from dmflow.automation_actions where id=p_action_id;
 if not found then return false; end if;
 -- Same lock order as claim: serialize short database transactions per account.
 perform id from dmflow.accounts where id=a.account_id for update;
 if not found then return false; end if;
 if p_state='accepted' and (p_message_id is null or p_message_id='') then return false; end if;
 update dmflow.automation_actions set state=p_state,message_id=p_message_id,error_code=p_error_code,finished_at=clock_timestamp()
 where id=p_action_id and state='started' returning * into a;
 if not found then return false; end if;
 if a.kind='public_reply' then
   update dmflow.events set public_reply_state=p_state,public_reply_id=p_message_id,public_reply_sent=(p_state='accepted') where id=a.event_id;
 elsif a.kind='followup' then
   update dmflow.followups set send_state=p_state,message_id=p_message_id,
     sent_at=case when p_state='accepted' then clock_timestamp() else null end,
     skipped_reason=case when p_state='accepted' then null else 'automation_'||p_state end
   where id::text=a.source_id;
 else
   update dmflow.events set dm_state=p_state,dm_message_id=p_message_id,dm_error_code=p_error_code,
     dm_sent=(p_state='accepted'),dm_error=case when p_state='accepted' then null else 'automation_'||p_state end where id=a.event_id;
   if p_state='accepted' then update dmflow.rules set triggered_count=coalesce(triggered_count,0)+1 where id=a.rule_id; end if;
 end if;
 return true;
end $$;

revoke all on function dmflow.record_instagram_inbound(uuid,text,text,timestamptz) from public,anon,authenticated;
revoke all on function dmflow.claim_automation_action(uuid,uuid,uuid,text,text,text) from public,anon,authenticated;
revoke all on function dmflow.finish_automation_action(uuid,text,text,integer) from public,anon,authenticated;
grant execute on function dmflow.record_instagram_inbound(uuid,text,text,timestamptz) to service_role;
grant execute on function dmflow.claim_automation_action(uuid,uuid,uuid,text,text,text) to service_role;
grant execute on function dmflow.finish_automation_action(uuid,text,text,integer) to service_role;
