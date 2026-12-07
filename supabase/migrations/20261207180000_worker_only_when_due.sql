-- O trabalhador (Vercel) só é chamado quando há o que ele faria: trabalho vencido, trabalho preso
-- ou retorno vencido. A cada 15 minutos é chamado de qualquer forma, por segurança.
-- As condições repetem claim_automation_jobs e processDueFollowups; mudou lá, mudar aqui.
do $migration$
declare v_id bigint; v_command text;
begin
 select jobid, command into v_id, v_command from cron.job where jobname='dmflow-new-event-worker';
 if v_id is null then raise exception 'dmflow-new-event-worker not scheduled'; end if;
 if position('/* only-when-due */' in v_command) > 0 then return; end if;
 if v_command !~ 'timeout_milliseconds:=60000\s*\);\s*$' then raise exception 'unexpected worker command'; end if;
 perform cron.alter_job(job_id := v_id, command := regexp_replace(v_command, ';\s*$', '') || $when$
   where /* only-when-due */
     extract(minute from now())::int % 15 = 0
     or exists (select 1 from dmflow.automation_jobs j
                 where (j.state='pending' and j.run_after<=now())
                    or (j.state='processing' and j.lease_until<now()))
     or exists (select 1 from dmflow.followups f
                  join dmflow.accounts a on a.id=f.account_id
                  join dmflow.rules r on r.id=f.rule_id and r.account_id=f.account_id
                 where a.active and a.ig_username is distinct from 'andreyogeek' and r.active
                   and f.automation_version=1 and f.send_state='not_started'
                   and f.sent_at is null and f.skipped_reason is null and f.scheduled_for<=now());
 $when$);
end
$migration$;
