// AI care advisor on the Agent console: the agent types what the caller says (or uses the linked call's notes) and gets
// the call type with its CareDesk steps and script, and for calls about new care the rate-card services and products the
// patient is likely to need, ranked, with what to ask next and what to say. The Worker (services/ai.ts careAdvice, playbook
// in advisor-playbook.ts) lets the AI pick the call type and product codes only; steps, names and prices come from
// CareDesk. Advisory: nothing is added to the enquiry until the agent presses Add.
import { Fragment, useState } from 'react';
import { aiCareAdvice } from '../lib/api.js';
import { inr } from '../lib/fmt.js';
import { searchProducts } from '../lib/care-search.js';
import { AiTag, Badge, Button, Field, Skeleton, Textarea, useToast } from './ui.jsx';
import Icon from './icons.jsx';

const GROUPS = [['essential', 'Essential'], ['recommended', 'Recommended'], ['optional', 'Optional']];
const GROUP_BADGE = { new_care: 'ok', existing: 'info', safety: 'danger', other: 'outline' };

export default function CareAdvisor({ call, services, selectedIds, patient, patientId, pincode, scriptCodes, categoryLabel, providerFor, onAdd, onEmergency, onScript, onOpenCase, busy }) {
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
        patient_id: patientId || null,
        pincode: /^\d{6}$/.test(pincode || '') ? pincode : null,
        patient: { age: patient?.age ? Number(patient.age) : null, gender: patient?.gender || null },
        hints: searchProducts(text, services).results.map((r) => r.service.code),
        selected: selectedIds.map((id) => byId[id]?.code).filter(Boolean),
      }));
    } catch (e) { toast.error(e.message); } finally { setLoading(false); }
  };

  const recs = advice?.recommendations || [];
  const essentials = recs.filter((r) => r.priority === 'essential' && !selectedIds.includes(r.service_id));
  const alarm = advice && (advice.urgency === 'emergency' || advice.red_flags?.length > 0);
  const area = advice?.area;
  const script = advice?.call?.script && (scriptCodes || []).includes(advice.call.script) ? advice.call.script : null;

  return (
    <div className="col gap-8" aria-label="AI care advisor">
      <Field label="What does the caller need?" hint="in their words: the patient's condition or discharge, a booking, a report, a bill, a complaint">
        <Textarea rows={3} value={text} onChange={(e) => setText(e.target.value)}
          placeholder="e.g. Father, 72, discharged tomorrow after a stroke, cannot walk · or · the nurse did not come today" aria-label="Describe the caller's need" />
      </Field>
      <div className="row wrap gap-8">
        <Button size="sm" icon="ai" onClick={ask} disabled={loading || !services.length || (!text.trim() && !withCall)}>{loading ? 'Thinking…' : 'Guide this call'}</Button>
        {callNotes && (
          <label className="check small"><input type="checkbox" checked={useCall} onChange={(e) => setUseCall(e.target.checked)} /> Use the linked call's notes</label>
        )}
        {advice && <Button size="sm" kind="ghost" onClick={() => { setAdvice(null); setText(''); }}>Discard</Button>}
      </div>

      {loading && <Skeleton lines={4} />}
      {advice && !loading && (
        <div className="ai-box" aria-label="Call guidance">
          <div className="ai-head">
            <span className="row strong">Call guidance <AiTag /></span>
            {essentials.length > 0 && (
              <Button size="sm" kind="primary" icon="plus" onClick={() => essentials.forEach((r) => onAdd(r.service_id))}>
                Add essentials ({essentials.length})
              </Button>
            )}
          </div>
          <div className="row wrap gap-8 mb-8" aria-label="Call type">
            {advice.call && <Badge kind={GROUP_BADGE[advice.call.group] || 'outline'}>{advice.call.label}</Badge>}
            {advice.secondary?.map((x) => <Badge key={x.id} kind="outline">also: {x.label}</Badge>)}
            {advice.urgency === 'emergency' ? <Badge kind="danger">Possible emergency</Badge> : advice.urgency === 'urgent' ? <Badge kind="warn">Urgent</Badge> : null}
            {advice.language && !/^english$/i.test(advice.language) && <Badge kind="outline">Caller speaks {advice.language}</Badge>}
            {area && (area.status === 'zone' ? <Badge kind="ok">{area.pincode} · {area.zone}</Badge>
              : area.status === 'mmr' ? <Badge kind="warn">{area.pincode}: in no CareDesk zone yet, confirm coverage</Badge>
                : <Badge kind="danger">{area.pincode}: outside Mumbai (MMR)</Badge>)}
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

          {advice.call && (
            <div className="advice-group" aria-label="CareDesk steps">
              <div className="section-title">What to do · CareDesk process</div>
              <ol className="advice-list small">{advice.call.steps.map((x) => <li key={x}>{x}</li>)}</ol>
              {(script || advice.cases?.length > 0) && (
                <div className="row wrap gap-8 mt-8">
                  {script && <Button size="xs" icon="note" onClick={() => onScript(script)}>Open script {script}</Button>}
                  {advice.cases?.map((k) => <Button key={k.id} size="xs" icon="folder" onClick={() => onOpenCase(k.id)}>Open {k.case_no} · {k.stage}</Button>)}
                </div>
              )}
            </div>
          )}

          {recs.length > 0 ? GROUPS.map(([key, label]) => {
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
                            {categoryLabel(r.category)}{provider ? ` · ${provider}` : ''} · {Number(r.price) > 0 ? `Rate ${inr(r.price)}${r.unit && r.unit !== 'unit' ? ` per ${r.unit}` : ''}` : 'Rate after assessment'}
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
          }) : advice.call?.products !== false && (
            <div className="small muted mt-8">No rate-card product fits what was described yet. Ask more about the patient, then try again.</div>
          )}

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
            {advice.demo ? 'Demo: guidance from keywords and the condition list, no AI. ' : ''}The steps are the CareDesk process for this kind of call; the rest is an AI suggestion. Products and prices come from the approved rate card. Confirm with the caller; clinical questions go to the medical desk.
          </div>
        </div>
      )}
    </div>
  );
}
