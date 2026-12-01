# New-event queue rollout

Only signed notifications received after this code is deployed call enqueue_automation_job. No historical raw_webhooks, scheduled_reels, scheduled_carousels or legacy followups are imported. Eligible active rule IDs are captured at enqueue time, so a new rule cannot pick up an older waiting comment.

The worker takes two jobs with a 120-second lease. It starts bounded work after webhook acknowledgement and has a minute cron as a safety net. Expired worker leases and uncertain provider calls need human review; they are never replayed. A job can resume an already persisted event, but the action ledger admits only new actions or an explicit structured rate refusal after backoff. Up to four HTTP attempts for that refusal, never for a lost response. The rolling account budget is twelve outward calls per sixty seconds across private/public/direct/followup sends.

The minute worker also inspects only followups with automation_version=1 and not_started. Legacy version zero stays untouched. Both JavaScript and the last database reservation enforce the latest real inbound timestamp; an expired window suppresses the new followup. No click opens a window.

Migration: 20261201121207_phase2_new_event_queue.sql, additive. Apply after phase 1 and before deploying this code. Existing CRON_SECRET is required; no secret values change. All worker access requires the bearer secret, not user-agent. No Meta subscription or app-mode change.

Rollback: revert to the phase 1 application commit and retain the new schema. Remove only the new worker schedule as part of that deployment. Do not delete action/job/attempt records, restart expired processing jobs, or replay uncertain work. Any later reconciliation/send needs a separate approved scope. A request already in flight cannot be recalled by disabling a rule.

Validation: full Node suite and disposable PostgreSQL tests, TypeScript and production webpack build. PGlite serializes one connection; true multi-session load behavior is not claimed from it. SQL uniqueness, row locks, SKIP LOCKED and tests cover duplicate reservations; production load testing is outside this controlled rollout.

Vercel Hobby rejected a minute schedule (400 cron_jobs_limits_reached). The Vercel minute entry was removed. A separate reviewed scheduler migration adds an owner-authenticated setup endpoint using existing Supabase pg_cron/pg_net/Vault. It stores only a worker-specific hash derived from CRON_SECRET; no general cron secret is exposed to the scheduler or its command text. No job is installed until explicit setup. Rollback disables only cron job dmflow-new-event-worker; preserve all queue/action evidence and the encrypted worker credential.
