-- Volta a chamar o trabalhador todo minuto.
do $down$
declare v_id bigint; v_command text;
begin
 select jobid, command into v_id, v_command from cron.job where jobname='dmflow-new-event-worker';
 if v_id is null or position('/* only-when-due */' in v_command) = 0 then return; end if;
 perform cron.alter_job(job_id := v_id,
   command := regexp_replace(v_command, '\s*where /\* only-when-due \*/.*$', '') || ';');
end
$down$;
