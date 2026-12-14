# Missed-call callbacks: behavior and live verification

## Timing and settings

Settings > Telephony & integrations > Callback auto-dialer controls on/off, an initial callback delay (Immediate = the existing default, or 30/45/60 minutes), a 30/45/60-minute callback/retry window and 1-5 maximum attempts. These are three separate settings. The existing scheduler checks once per minute; an attempt starts on a scheduler run when the callback is eligible and an eligible agent is free. This is not a guarantee of connection within the window.

Initial delay: the first eligible time is calculated from the ORIGINAL missed/abandoned call end time, not from the callback creation time: `eligible_at = greatest(original call ended_at + initial delay, callback created_at)`. Fallback: when the original call end time is unavailable (the call row is missing or has no ended_at, e.g. an import without timestamps), the delay cannot be anchored to anything real, so the callback is treated as Immediate: eligible at creation. A late-imported call whose eligible time has already passed becomes eligible immediately and is never doubly delayed. The scheduler never dials before eligible_at; after eligibility the attempt starts on a scheduler run when an eligible available advisor is free. The retry window and deadline start at first eligibility, so the initial delay does not consume them. Timing example: a missed call ending at 10:00 with a 30-minute initial delay is not dialled at 10:15; if an advisor is Available at 10:30 the attempt starts on the 10:30 (or later) scheduler run; with a 30-minute window the deadline is 11:00 (the window runs 10:30-11:00, not 10:00-10:30). If every advisor is busy at 10:30 the attempt waits for the next available one inside that window. Attempt spacing remains `max(2 minutes, configured window / maximum attempts)` from the last attempt start. If the first attempt starts at 10:01 and fails, the next eligibility is 10:11, then 10:21 if that attempt also fails. Actual starts can be later. Spacing remains `max(2 minutes, configured window / maximum attempts)` from the last attempt start. No new automatic attempt starts at or after 10:30; an active call is not disconnected at the deadline. Attempt exhaustion, or a calculated next attempt at/after the deadline, keeps the existing Unreachable closure policy.

## Working hours

Automatic callbacks run 08:00 to 20:00 IST, every day (`callback_open_at()`, the same hours as the inbound call menu). A callback raised outside those hours becomes eligible at the next 08:00, and its retry window, deadline and SLA start there. A callback still waiting, or due a retry, when 20:00 arrives moves to the next 08:00 with a fresh window (attempts already made still count). Staff can still press Call back at any time. With the auto-dialer off nothing changes: callbacks go to the manual queue with the usual SLA.

## Follow-ups scheduled in the call wrap-up

A follow-up is first eligible at the time the agent chose, inside working hours (a time after 20:00 waits for the next 08:00); its window and deadline start there. Saving the wrap-up again never adds a second follow-up: the same time changes nothing, a new time moves the one still waiting. With the auto-dialer on, a missed call from the same customer is not merged into a callback planned for later; it gets its own callback.

## Agent and connection rules

Automatic selection retains the existing operational roles: agent, coordinator, supervisor. The account must be active, in the callback workspace, marked Available, have a nonblank MyOperator link and have no ringing/answered call or outstanding callback reservation. The least recently auto-dialled eligible agent is selected first. Manual calls share the profile reservation lock with automatic calls. A long answered call never becomes free merely because 30 minutes passed.

Calling remains in the CRM backend through the existing peer-to-peer user-dial API. The linked MyOperator campaign must be configured to ring the agent first and bridge the customer after the agent answers. The CRM cannot verify that campaign setting or reliable live partner busy state from the existing integration. CRM Available is a routing preference, separate from partner availability. A rejected or busy request is handled safely without a browser extension or number reveal.

MyOperator documents that a call.answered event can describe either leg. Outbound callbacks require customer-leg evidence (type/phone plus answered status/time/talk), or a correlated final answered call log; an agent-only answer and an accepted API request are not proof of reaching the customer. NOANSWER is not ANSWER. Uncorrelated same-number logs cannot adopt a CRM outbound reservation. Session, provider ID and correlation matches are workspace scoped. If actual customer answer time is unavailable, a final successful log uses the call end as the conservative reach time, rather than pretending the call start was the answer time.

## Queue, outcomes and recovery

Missed/abandoned inbound events create callbacks. Queue insertion is serialized by workspace and normalized number; repeat delivery of the same original call cannot recreate its callback after closure. A genuinely later missed call can create another follow-up.

Callback queue > Pending includes waiting and dialling items, attempts, eligibility and deadline. Customer connection moves the callback to Reached under Needs outcome and meets the callback SLA. Only its latest linked outbound attempt can reach or retry it. Done still requires an authorized closing outcome: Resolved, Follow-up needed, Wrong number, No longer needed. Follow-up needs a note. MIS distinguishes reaching the customer from recording an outcome. A completed conversation under 20 seconds returns to retry and reopens the SLA; exactly 20 seconds and missing talk time preserve the existing successful-completion rule.

Explicit provider rejection retries only if the call is still ringing. A timeout/uncertain response retains the correlation reference and reservation; it is not immediately redialled. Five minutes alone no longer converts an unresolved ringing call to failure. Existing call-log sync runs before the dialer. Its existing three-hour stale-ringing recovery can close a call when no log was found, with an unconfirmed-outcome reason; answered calls remain active. Terminal calls with a stuck callback can then recover through the existing retry process. Since callback windows are at most 60 minutes, a three-hour unresolved automatic attempt cannot start another automatic attempt in that window. If sync is unavailable, the reservation remains for investigation instead of risking a duplicate call.

Missing calling configuration leaves callbacks pending without creating a call. The queue and settings show that reason. Expiry without an eligible agent transitions to Agent Unavailable (`agent_unavailable`), with a note explicitly stating no customer attempt was made. This clearly separates internal capacity exhaustion from customer unreachability (`unreachable`, which is reserved strictly for attempts where the customer was dialed but did not answer).

## Local verification

All tests use disposable data or partner stand-ins. The backend suite covers the real migration chain, role/workspace isolation, all three windows and all five attempt limits, spacing/deadline boundaries, Away/inactive/unlinked/ineligible agents, long calls, repeated claims, fair selection, stale-attempt linkage, short-call recovery, missing talk time, outcomes, SLA and MIS. Transport tests distinguish explicit rejection from uncertainty and verify missing configuration makes no claim or provider request.

The real Worker rehearsal also checks concurrent manual claims, duplicate inbound deliveries, later follow-ups, agent-only answers, customer NOANSWER, unrelated same-number logs, real API permissions, cron initiation and readiness reporting through direct and batched screen reads. Project-required backend/frontend type checks, frontend build, API contract validation and lint accompany these checks. These checks do not prove live telephony works.

## Live verification: pending an authorized test number and partner access

No live test call is authorized by the deployment request. Use an agreed test number, never a real patient, and record timestamp, callback ID, call ID and correlation reference without publishing phone numbers or credentials.

1. Confirm required MyOperator settings, calling credits/access, the agent link and the campaign's Agent-first setting.
2. Confirm the minute scheduler, webhook deliveries and call-log sync are working.
3. Mark a test agent Available in CRM and available in MyOperator.
4. Generate a controlled missed inbound call and repeat with an abandoned call.
5. Verify exactly one callback for each eligible original call, including repeated webhook/log delivery.
6. Confirm first eligibility at queue creation and an attempt on an eligible scheduler run, without waiting for the full window.
7. Observe the agent phone ringing before customer connection. Agent answer alone must not mark Reached.
8. Confirm customer connection moves to Reached/Needs outcome, removes the pending count, and a recorded outcome alone marks Done.
9. Test Away/busy/no eligible agent and a failed customer connection; verify attempt count, truthful reason, spacing, deadline and no duplicate dial. Check a short call and an uncertain request only with a controlled partner test setup.
10. Restore all temporary settings/availability and record results separately from local evidence.

Before the next AI Studio session, load the latest GitHub version so its screen edits retain these changes.

Partner references: [Webhook event semantics](https://support.myoperator.com/portal/en/kb/articles/how-do-i-configure-and-manage-webhook-in-myoperator), [payload fields and correlation](https://support.myoperator.com/portal/en/kb/articles/what-is-the-exact-payload-structure-for-every-myoperator-webhook-v2-event).
