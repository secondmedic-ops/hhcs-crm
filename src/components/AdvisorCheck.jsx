// Settings > AI care advisor check (supervisors): the playbook's test calls, one per kind of call the contact centre
// gets, run against the live AI key and scored (call type, urgency, products wanted or not, the right products). Results
// are saved on the server, so the next person sees the last run. Calls are paced for the AI's free-tier limits.
import { useRef, useState } from 'react';
import { advisorCheck, advisorCheckRun } from '../lib/api.js';
import { useLoad } from '../lib/hooks.js';
import { ago } from '../lib/fmt.js';
import { AiTag, Badge, Button, Empty, Panel, Skeleton, useToast } from './ui.jsx';

const GAP_S = 30;            // between test calls: each is about 4,000 tokens, and Groq's free tier allows a few thousand a minute
const RETRY_S = 60;          // after a rate-limit answer, once
const GROUP_LABEL = { new_care: 'New care', existing: 'Existing customer', safety: 'Safety', other: 'Other calls' };
const sleep = (ms, stop) => new Promise((r) => { const t = setInterval(() => { ms -= 500; if (ms <= 0 || stop.current) { clearInterval(t); r(); } }, 500); });

export default function AdvisorCheck() {
  const toast = useToast();
  const s = useLoad(() => advisorCheck(), []);
  const [results, setResults] = useState(null);
  const [status, setStatus] = useState(null);
  const stop = useRef(false);
  const d = s.data;
  const res = results || d?.results || {};
  const types = Object.fromEntries((d?.call_types || []).map((t) => [t.id, t]));
  const cases = d?.cases || [];
  const ran = cases.filter((k) => res[k.id]);
  const passed = ran.filter((k) => res[k.id].ok);

  const runAll = async (only) => {
    const list = cases.filter((k) => !only || (only === 'failed' ? res[k.id] && !res[k.id].ok : !res[k.id]));
    if (!list.length) { toast('Nothing to run'); return; }
    stop.current = false;
    let acc = { ...res };
    for (let i = 0; i < list.length && !stop.current; i++) {
      setStatus(`Running ${i + 1} of ${list.length}: ${list[i].id}`);
      let r;
      try { r = await advisorCheckRun(list[i].id); } catch (e) { toast.error(e.message); break; }
      if (r.rate_limited && !stop.current) {
        setStatus(`The AI asked to slow down: waiting ${RETRY_S} s, then retrying ${list[i].id}`);
        await sleep(RETRY_S * 1000, stop);
        if (!stop.current) { try { r = await advisorCheckRun(list[i].id); } catch (e) { toast.error(e.message); break; } }
      }
      acc = { ...acc, [list[i].id]: r };
      setResults(acc);
      if (i < list.length - 1 && !stop.current) { setStatus(`Done ${i + 1} of ${list.length}, next in ${GAP_S} s`); await sleep(GAP_S * 1000, stop); }
    }
    setStatus(null);
  };

  const groups = Object.entries(GROUP_LABEL).map(([g, label]) => [label, cases.filter((k) => types[k.types[0]]?.group === g)]).filter(([, l]) => l.length);
  return (
    <Panel title={<h3 className="row">AI care advisor check <AiTag /></h3>}
      sub={`${cases.length || 'The'} test calls, one for each kind of call the contact centre gets, run against the live AI key and scored. About ${GAP_S} s each, to stay within the AI's free limits.`}
      actions={status ? <Button size="sm" kind="ghost" onClick={() => { stop.current = true; }}>Stop</Button> : (
        <div className="row gap-8">
          {ran.length > passed.length && <Button size="sm" kind="ghost" onClick={() => runAll('failed')} disabled={d?.demo}>Run failed again</Button>}
          <Button size="sm" kind="primary" icon="ai" onClick={() => runAll()} disabled={!cases.length || d?.demo}>Run all</Button>
        </div>
      )}>
      {s.error && <div className="small danger-text">{s.error.message || String(s.error)}</div>}
      {s.loading ? <Skeleton lines={5} /> : !cases.length ? <Empty title="No test calls" /> : (
        <div className="col gap-12">
          {d?.demo && <div className="small muted">Demo mode: the check runs on the live site, with its AI key.</div>}
          <div className="row wrap gap-8">
            <Badge kind={ran.length && passed.length === ran.length ? 'ok' : ran.length ? 'warn' : 'outline'} dot>{passed.length} of {ran.length} passed</Badge>
            {ran.length < cases.length && <Badge kind="outline">{cases.length - ran.length} not run yet</Badge>}
            {d?.updated_at && <span className="tiny muted">last saved {ago(d.updated_at)}</span>}
            {status && <span className="small">{status}</span>}
          </div>
          {groups.map(([label, list]) => (
            <div key={label}>
              <div className="section-title mb-8">{label}</div>
              <div className="quick-results" style={{ maxHeight: 'none' }}>
                {list.map((k) => {
                  const r = res[k.id];
                  const failed = r?.checks?.filter((c) => !c.ok) || [];
                  return (
                    <details key={k.id} className="list-row" style={{ display: 'block' }}>
                      <summary className="row gap-8" style={{ cursor: 'pointer' }}>
                        {!r ? <Badge kind="outline">Not run</Badge> : r.ok ? <Badge kind="ok">Pass</Badge> : r.rate_limited ? <Badge kind="warn">Rate limited</Badge> : <Badge kind="danger">Fail</Badge>}
                        <span className="small grow">{k.text}</span>
                        <span className="tiny muted nowrap">{types[k.types[0]]?.label}</span>
                      </summary>
                      <div className="small mt-8 col gap-4">
                        <div className="tiny muted">Expected: {k.types.map((t) => types[t]?.label || t).join(' or ')}</div>
                        {!r ? <div className="tiny muted">Not run yet.</div> : (
                          <>
                            {failed.map((c) => <div key={c.check} className="danger-text tiny">{c.check}: {c.detail}</div>)}
                            {r.error && <div className="danger-text tiny">{r.error}</div>}
                            {r.advice && (
                              <>
                                <div><strong>{types[r.advice.call_type]?.label || r.advice.call_type || 'No call type'}</strong>{r.advice.urgency !== 'routine' ? ` · ${r.advice.urgency}` : ''}{r.advice.area ? ` · area ${r.advice.area}` : ''}</div>
                                {r.advice.understanding && <div>{r.advice.understanding}</div>}
                                {r.advice.red_flags?.length > 0 && <div className="danger-text">Red flags: {r.advice.red_flags.join('; ')}</div>}
                                <div className="tiny">Products: {r.advice.products?.length ? r.advice.products.map((p) => `${p.code} (${p.priority})`).join(', ') : 'none'}</div>
                                {r.advice.ask_next?.length > 0 && <div className="tiny muted">Ask next: {r.advice.ask_next.join(' · ')}</div>}
                                {r.advice.talking_points?.length > 0 && <div className="tiny muted">Tell the caller: {r.advice.talking_points.join(' · ')}</div>}
                              </>
                            )}
                            <div className="tiny faint">{r.provider ? `${r.provider} · ` : ''}{r.ms ? `${(r.ms / 1000).toFixed(1)} s · ` : ''}{ago(r.ran_at)}</div>
                          </>
                        )}
                      </div>
                    </details>
                  );
                })}
              </div>
            </div>
          ))}
          <div className="tiny muted">Test calls are made up: no patient data is sent. Each one uses the same AI key and daily allowance as call summaries.</div>
        </div>
      )}
    </Panel>
  );
}
