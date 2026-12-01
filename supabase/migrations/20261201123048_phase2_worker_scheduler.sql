-- Product worker scheduler on the existing Supabase pg_cron/pg_net installation.
-- No job is installed by this migration. Owner-authenticated setup supplies only
-- a worker-specific hash derived inside the app from its existing CRON_SECRET.
create schema if not exists dmflow_private;
revoke all on schema dmflow_private from public,anon,authenticated;
grant usage on schema dmflow_private to service_role;
create function dmflow_private.configure_automation_worker(p_worker_token text)
returns bigint language plpgsql security definer set search_path='' as $configure$
declare existing_token text; job_id bigint;
begin
 if p_worker_token is null or p_worker_token !~ '^[0-9a-f]{64}$' then raise exception 'worker credential required'; end if;
 select decrypted_secret into existing_token from vault.decrypted_secrets where name='dmflow_automation_worker_token';
 if found then
   if existing_token<>p_worker_token then raise exception 'worker credential change requires review'; end if;
 else
   perform vault.create_secret(p_worker_token,'dmflow_automation_worker_token','Worker-only DMFlow credential; not the general cron secret');
 end if;
 select cron.schedule('dmflow-new-event-worker','* * * * *',$job$
   select net.http_get(
     url:='https://dmflow.vercel.app/api/cron/automation-worker',
     headers:=jsonb_build_object('Authorization','Bearer '||(select decrypted_secret from vault.decrypted_secrets where name='dmflow_automation_worker_token')),
     timeout_milliseconds:=60000
   );
 $job$) into job_id;
 return job_id;
end $configure$;
revoke all on function dmflow_private.configure_automation_worker(text) from public,anon,authenticated;
grant execute on function dmflow_private.configure_automation_worker(text) to service_role;
create function dmflow.configure_automation_worker(p_worker_token text)
returns bigint language sql security invoker set search_path='' as $$
 select dmflow_private.configure_automation_worker(p_worker_token);
$$;
revoke all on function dmflow.configure_automation_worker(text) from public,anon,authenticated;
grant execute on function dmflow.configure_automation_worker(text) to service_role;
