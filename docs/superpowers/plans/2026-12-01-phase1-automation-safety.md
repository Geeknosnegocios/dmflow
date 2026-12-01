# Phase 1 automation safety implementation plan

> Execute inline using Superpowers TDD and verification. No production changes.

Goal: fail closed at every automated send, preserve uncertain outcomes, enforce inbound messaging windows and isolate owner/account reads and writes.

Architecture: service-role-only Postgres RPCs record unique inbound messages and reserve unique outbound actions. An outbound action is consumed before the HTTP call and never retried automatically, including after crashes. An expired/unknown messaging window blocks direct messages/followups. Existing comment private replies remain separate from the conversation window. No queue drainer or follower flow in this phase.

Base: fix/webhook-receive-inactive at 411c63e (production f38a3ec plus one local regression test commit). Main is older; PR must be stacked against that branch, never merged here.

- [x] Tests first: reject spoofed cron user-agent and missing secret; classify accepted/refused/uncertain HTTP results; forbid sends without a successful database claim.
- [x] Migration: inbound dedupe + monotonic last_inbound_at, unique action ledger, service-role-only RPCs with active/account/event/window checks. Test real SQL in disposable PGlite, including permissions and repeated claims. No production migration.
- [x] Wire all Instagram send call sites through claims; record message_id and uncertain state; prevent duplicate DM/story processing and unclaimed followups. No automatic replays.
- [x] Isolate dashboard/analytics/lead/leaderboard and admin endpoints/actions by selected owned account. Require explicit owned account on API rule creation; new rules default inactive.
- [x] Verify targeted tests, full existing suite, TypeScript/build, review diff. Prepare migration/rollback and exact approval card draft. Push/open draft PR only if no deployment is triggered; otherwise deliver local commit and review artifact with the reason.

Review focus: stale/future timestamps; missing schema/RPC; two simultaneous claims; database failure after provider acceptance; forged account IDs across owners; legacy rows with no window; shutdown during HTTP request.

Rollback: retain additive ledger/window schema; revert app commit only while outbound automations are paused under a separate approval. Never delete dedupe records or replay uncertain actions. Phases 2/3 remain separate.

Verified: 155 Node tests, PGlite migration behavior/permissions, tsc, Next webpack production build. No live sends. New authorization efb352ba (01/12) allows reviewed production migrations/deploy and phases 2/3, with only controlled tester E2E.
