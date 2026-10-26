// AI care advisor on the Agent console: the agent types what the caller describes (or uses the linked call's notes) and
// gets the rate-card services and products the patient is likely to need, ranked, with what to ask next and what to say.
// The Worker (services/ai.ts careAdvice) lets the AI pick product codes only; names and prices come from the rate card.
// Advisory: nothing is added to the enquiry until the agent presses Add.
import { Fragment, useState } from 'react';
import { aiCareAdvice } from '../lib/api.js';
import { inr } from '../lib/fmt.js';
import { searchProducts } from '../lib/care-search.js';
import { AiTag, Badge, Button, Field, Skeleton, Textarea, useToast } from './ui.jsx';
import Icon from './icons.jsx';

const GROUPS = [['essential', 'Essential'], ['recommended', 'Recommended'], ['optional', 'Optional']];

export default function CareAdvisor({ call, services, selectedIds, patient, categoryLabel, providerFor, onAdd, onEmergency, onScript, busy }) {
  const toast = useToast();
  const [text, setText] = useState('');
  const [useCall, setUseCall] = useState(true);
  const [advice, setAdvice] = useState(null);
  const [loading, setLoading] = useState(false);
  const callNotes = !!(call && (call.ai_summary || call.live_transcript || call.transcript));
  const withCall = callNotes && useCall;

  // the rate card must be on screen: its condition-list hints go to the AI, and Add needs it
  const ask = async () => {
    if (!services.length || (!text.trim() && !withCall)) return;
    setLoading(true);
    try {
      const byId = Object.fromEntries(services.map((s) => [s.id, s]));
      setAdvice(await aiCareAdvice({
        text: text.trim(),
        call_id: withCall ? call.id : null,
        patient: { age: patient?.age ? Number(patient.age) : null, gender: patient?.gender || null },
        hints: searchProducts(text, services).results.map((r) => r.service.code),
        selected: selectedIds.map((id) => byId[id]?.code).filter(Boolean),
      }));
    } catch (e) { toast.error(e.message); } finally { setLoading(false); }
  };

  const recs = advice?.recommendations || [];
  const essentials = recs.filter((r) => r.priority === 'essential' && !selectedIds.includes(r.service_id));
  const alarm = advice && (advice.urgency === 'emergency' || advice.red_flags?.length > 0);

  return (
    <div className="col gap-8" aria-label="AI care advisor">
      <Field label="What does the patient need?" hint="what the caller describes: condition, hospital discharge, mobility, who is at home">
        <Textarea rows={3} value={text} onChange={(e) => setText(e.target.value)}
          placeholder="e.g. Father, 72, discharged tomorrow after a stroke, cannot walk, wife alone at home" aria-label="Describe the patient's situation" />
      </Field>
      <div className="row wrap gap-8">
        <Button size="sm" icon="ai" onClick={ask} disabled={loading || !services.length || (!text.trim() && !withCall)}>{loading ? 'Thinking…' : 'Suggest care plan'}</Button>
        {callNotes && (
          <label className="check small"><input type="checkbox" checked={useCall} onChange={(e) => setUseCall(e.target.checked)} /> Use the linked call's notes</label>
        )}
        {advice && <Button size="sm" kind="ghost" onClick={() => { setAdvice(null); setText(''); }}>Discard</Button>}
      </div>

      {loading && <Skeleton lines={4} />}
      {advice && !loading && (
        <div className="ai-box" aria-label="Care plan suggestion">
          <div className="ai-head">
            <span className="row strong">Care plan suggestion <AiTag /></span>
            {essentials.length > 0 && (
              <Button size="sm" kind="primary" icon="plus" onClick={() => essentials.forEach((r) => onAdd(r.service_id))}>
                Add essentials ({essentials.length})
              </Button>
            )}
          </div>
          <div className="row wrap gap-8 mb-8">
            {advice.situation && <Badge kind="outline">{advice.situation}</Badge>}
            {advice.urgency === 'emergency' ? <Badge kind="danger">Possible emergency</Badge> : advice.urgency === 'urgent' ? <Badge kind="warn">Urgent</Badge> : null}
          </div>
          {advice.understanding && <div className="small">{advice.understanding}</div>}

          {alarm && (
            <div className="redflag mt-8">
              <div className="row strong"><Icon name="alert" /> {advice.red_flags?.[0] || 'The caller may be describing an emergency'}</div>
              {advice.red_flags?.slice(1).map((f) => <div key={f} className="small mt-4">{f}</div>)}
              <div className="small mt-4">Do not give clinical advice. If it is happening now, ask the caller to dial 108.</div>
              <div className="row wrap mt-8">
                <Button size="sm" kind="danger" icon="flag" disabled={busy} onClick={() => onEmergency(advice.red_flags?.[0] || advice.understanding)}>Raise emergency escalation</Button>
                <Button size="sm" onClick={() => onScript('S-09')}>Open script S-09</Button>
              </div>
            </div>
          )}

          {!recs.length ? (
            <div className="small muted mt-8">No rate-card product fits what was described yet. Ask more about the patient, then try again.</div>
          ) : GROUPS.map(([key, label]) => {
            const rows = recs.filter((r) => r.priority === key);
            if (!rows.length) return null;
            return (
              <div key={key} className="advice-group">
                <div className="section-title">{label}</div>
                <div className="quick-results">
                  {rows.map((r) => {
                    const added = selectedIds.includes(r.service_id);
                    const provider = providerFor(r.category);
                    return (
                      <div key={r.service_id} className="list-row">
                        <div className="grow">
                          <div className="small"><strong>{r.name}</strong> <span className="mono tiny faint">{r.code}</span></div>
                          <div className="tiny muted">
                            {categoryLabel(r.category)}{provider ? ` · ${provider}` : ''} · {Number(r.price) > 0 ? `${inr(r.price)}${r.unit && r.unit !== 'unit' ? ` per ${r.unit}` : ''}` : 'quote required'}
                          </div>
                          {r.reason && <div className="tiny mt-4">{r.reason}</div>}
                          {r.quantity_note && <div className="tiny muted">{r.quantity_note}</div>}
                        </div>
                        {added ? <Badge kind="ok">Added</Badge> : <Button size="xs" icon="plus" aria-label={`Add ${r.name}`} onClick={() => onAdd(r.service_id)}>Add</Button>}
                      </div>
                    );
                  })}
                </div>
              </div>
            );
          })}

          {advice.ask_next?.length > 0 && (
            <div className="advice-group">
              <div className="section-title">Ask next</div>
              <ul className="advice-list small">{advice.ask_next.map((x) => <li key={x}>{x}</li>)}</ul>
            </div>
          )}
          {advice.talking_points?.length > 0 && (
            <div className="advice-group">
              <div className="section-title">Tell the caller</div>
              <ul className="advice-list small">{advice.talking_points.map((x) => <li key={x}>{x}</li>)}</ul>
            </div>
          )}
          {advice.objections?.length > 0 && (
            <div className="advice-group">
              <div className="section-title">If the caller says</div>
              <dl className="kv small mt-4">
                {advice.objections.map((o) => <Fragment key={o.concern}><dt>{o.concern}</dt><dd>{o.reply}</dd></Fragment>)}
              </dl>
            </div>
          )}
          <div className="tiny faint mt-8">
            {advice.demo ? 'Demo: suggestions from the condition list, no AI. ' : ''}Suggestions only, from the approved rate card and its prices. Confirm each item with the caller; clinical questions go to the medical desk.
          </div>
        </div>
      )}
    </div>
  );
}
