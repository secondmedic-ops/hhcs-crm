// Where the AI summary of a recorded call stands (calls.ai_status, set by the Worker): waiting, summarising, failed with
// the reason, too short. Staff who may run it get a "Summarise" / "Retry" button (POST /api/v1/ai/calls/{id}).
import { dateTime } from '../lib/fmt.js';
import { Button } from './ui.jsx';

export function formatAiError(error) {
  if (!error) return 'unknown error';
  if (/524|timeout|timed? ?out/i.test(error)) {
    return 'Gemini timed out while generating the summary. Click Retry AI summary to try again.';
  }
  if (/audio_too_short|audio.*too short/i.test(error)) {
    return 'Call audio was too short to summarise.';
  }
  return error;
}

export const SUMMARY_ROLES = ['agent', 'investigator', 'supervisor', 'client_manager', 'medical_desk'];
const STUCK_MS = 10 * 60e3;

/** One line for a recorded call that has no summary yet. `onRun(callId)` starts it; `busy` disables the button. */
export function AiCallState({ call, enabled, canRun, onRun, busy, showWhen }) {
  if ((!call?.has_recording && !call?.has_live_transcript) || call.ai_summary) return null;
  const processing = call.ai_status === 'processing' && Date.now() - new Date(call.ai_started_at).getTime() < STUCK_MS;
  const when = showWhen ? ` the call of ${dateTime(call.started_at)}` : '';
  const isShortAudio = call.ai_status === 'skipped' || /audio_too_short|audio.*too short/i.test(call.ai_error);
  let text;
  let kind = 'muted';
  if (enabled === false) text = 'AI summaries are off. A supervisor adds the Gemini key in Settings > Telephony & integrations.';
  else if (processing) text = `Summarising${when}…`;
  else if (isShortAudio) text = `Not summarised${when}: ${call.ai_error && !/error|400|json/i.test(call.ai_error) ? call.ai_error : 'call audio was too short'}.`;
  else if (call.ai_status === 'failed') { text = `Summary failed${when}: ${formatAiError(call.ai_error)}`; kind = 'danger-text'; }
  else text = `Summary pending${when}: it runs within a few minutes of the call.`;
  const button = enabled !== false && canRun && !processing && call.status === 'completed' && !isShortAudio;
  return (
    <div className="row wrap gap-8 mt-4" style={{ alignItems: 'center' }}>
      <span className={`small ${kind}`}>{text}</span>
      {button && <Button size="xs" icon="ai" disabled={busy} onClick={() => onRun(call.id)}>{busy ? 'Summarising…' : call.ai_status === 'failed' ? 'Retry' : 'Summarise now'}</Button>}
    </div>
  );
}
