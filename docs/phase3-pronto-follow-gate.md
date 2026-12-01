# PRONTO follower gate: MVP contract and rollout

The opening comment private reply contains only follow_prompt. It does not query a commenter profile, send the material/link or schedule a followup. A unique flow is reserved before the opening call; the canonical recipient returned by Meta is bound afterwards.

Only an actual signed inbound MID recorded in record_instagram_inbound can advance the flow. The person replies PRONTO (or the explicitly configured uppercase continuation_keyword), then the app requests is_user_follow_business using that sender's IGSID. True releases dm_message and its optional tracked link/buttons. False asks them to follow and explicitly reply again. Missing fields, denied access and transport errors remain unknown; they never release the material.

Final delivery is reserved once per flow session, not once per MID. Two different PRONTO messages cannot obtain two final deliveries. Uncertain delivery freezes the session for review. The standard 24h window is checked again in the database immediately before sending. An old accepted event cannot be resent just because it predates the new ledger. A followup is scheduled only after successful final delivery and only for a positive delay below 24h; the worker rechecks the latest inbound at send time.

Configuration is available through the authenticated owner-scoped v1 rules API. This MVP does not add a visual flow editor. POST requires an explicit owned account_id; new rules default inactive. Gate configuration requires follow_gate=true, trigger_type=comment, a numeric post_id, a nonempty follow_prompt (at most 1000 UTF-8 bytes), and an uppercase continuation_keyword. dm_message is the final material message; dm_buttons are used only after the consented follower check. PATCH validates the merged owned rule, preventing a gate on a global rule.

No Meta app-mode change, added webhook field or messaging_postbacks subscription is used. Existing messages subscription carries the typed PRONTO reply. This does not establish operation with the general public or resolve the conflicting Meta access requirements reported by Geek Instagram.

## Controlled E2E preparation

Create ONE new test rule, initially inactive, on @andrey.geek / account 40e19ad6-aee2-4197-ae0d-73a5570f9ccf, post 17901792744613567 (https://www.instagram.com/p/DgYb10PANsU/). Dedicated word GEEKPRONTO01DEZ, exact match, test_mode=true, follow_gate=true, continuation PRONTO. Keep public_reply, followup fields and outgoing webhooks empty. Existing allowlist must still contain only dicas_supremasgeek.

Opening: TESTE CONTROLADO DMFlow — siga @andrey.geek e responda PRONTO nesta conversa para concluir o teste.

Final: TESTE CONTROLADO DMFlow — etapa PRONTO e seguidor confirmado. Nenhuma ação necessária.

Optional final button: Abrir teste → https://dmflow.vercel.app . It is not present in the opening prompt and clicking it does not create/extend consent.

Coordinate with Geek Instagram/GeekMaster before arming. Only @dicas_supremasgeek comments ONCE, then replies PRONTO once in the received test conversation. Confirm beforehand that this controlled account follows @andrey.geek. Capture HMAC/association, one comment job and one inbound message job, provider message IDs and the final flow state, then disable the rule immediately. Confirm both test bubbles in the destination. If uncertain, do not repeat. A maximum 15-minute window ends with the rule disabled and a diagnosis.

## Return plan

Disable only the test rule first. If necessary disable only the new named Supabase cron dmflow-new-event-worker; retain all job, attempt, action, inbound and session evidence. Roll code back to phase 1 if the new queue/flow must stop, or to the reviewed prior version only while outgoing automation is disabled. Additive columns/tables are retained, not dropped. Do not reactivate old rules, requeue historical publications or replay uncertain calls.

Authorization: Geek Instagram relayed the Geek's “Programar e publicar” approval on 01/12 (message efb352ba-18cf-40b3-9e70-1c72ecdbe603): phases 1–3, reviewed database changes, required worker and controlled tester E2E; no public campaigns, old queues, posts, Meta mode/fields, business verification or spending. The earlier local-only restriction was superseded by that scoped approval.

Applied migration filenames for phases 1/2 are aligned to the versions returned by Supabase migration history, without editing their SQL. Phase 3 is aligned to provider version 20261201124632 as well.

Internal flow state delivered means the material send was accepted by Meta, not an inbox delivery/read receipt. The controlled destination must confirm receipt separately.
