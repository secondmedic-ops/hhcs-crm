// PatientAssessment.jsx – five-section investigator patient form.
// Used on the investigator review panel (CaseDetail) and PatientDetail.
// Mobile (<768 px or Capacitor native): collapsible sections, one open at a time, fixed Save bar.
// Desktop (>=768 px): all sections open, two-column where they fit.
import { useEffect, useRef, useState } from 'react';
import { db, q, rpc } from '../lib/db.js';
import { useLoad } from '../lib/hooks.js';
import { useAuth } from '../lib/auth.jsx';
import { dateTime } from '../lib/fmt.js';
import { Field, Input, Select, Textarea, Button, Empty, Skeleton, ErrorNote } from './ui.jsx';
import { AIRephraseTextarea } from './AIRephraseTextarea.jsx';

const isNative = () => { try { return !!window.Capacitor?.isNativePlatform?.(); } catch { return false; } };
const useIsMobile = () => {
  const [mobile, setMobile] = useState(() => isNative() || window.innerWidth < 768);
  useEffect(() => {
    const mq = window.matchMedia('(max-width: 767px)');
    const handler = (e) => setMobile(isNative() || e.matches);
    mq.addEventListener('change', handler);
    return () => mq.removeEventListener('change', handler);
  }, []);
  return mobile;
};

const RELATION_CHIPS = ['Son', 'Daughter', 'Spouse', 'Parent', 'Sibling', 'Self', 'Other'];
const GENDER_CHIPS = [['M', 'Male'], ['F', 'Female'], ['O', 'Other']];
const CONSCIOUSNESS_CHIPS = [['alert', 'Alert'], ['drowsy', 'Drowsy'], ['unresponsive', 'Unresponsive']];
const MOBILITY_CHIPS = [['independent', 'Independent'], ['assisted', 'Assisted'], ['bedbound', 'Bedbound']];
const PRESSURE_CHIPS = [['none', 'None'], ['present', 'Present']];
const LINE_OPTIONS = [
  ['catheter', 'Catheter'],
  ['ryles_tube', 'Ryle\'s tube'],
  ['tracheostomy', 'Tracheostomy'],
  ['iv_line', 'IV line'],
  ['oxygen', 'Oxygen'],
];

function Chips({ label, options, value, onChange, multi = false }) {
  const toggle = (v) => {
    if (!multi) { onChange(value === v ? '' : v); return; }
    const arr = Array.isArray(value) ? value : [];
    onChange(arr.includes(v) ? arr.filter((x) => x !== v) : [...arr, v]);
  };
  return (
    <div className="pa-chips-wrap">
      {label && <div className="pa-chip-label">{label}</div>}
      <div className="pa-chips">
        {options.map(([v, l]) => (
          <button
            key={v}
            type="button"
            className={'pa-chip' + ((multi ? (Array.isArray(value) && value.includes(v)) : value === v) ? ' on' : '')}
            onClick={() => toggle(v)}
          >
            {l}
          </button>
        ))}
      </div>
    </div>
  );
}

function SectionHeader({ title, filled, open, onClick, mobile }) {
  if (!mobile) return <div className="pa-section-head">{title}</div>;
  return (
    <button type="button" className={'pa-section-toggle' + (open ? ' open' : '')} onClick={onClick}>
      <span className="pa-section-toggle-title">{title}</span>
      <span className={'badge ' + (filled ? 'ok' : '')}>{filled ? 'Filled' : 'Empty'}</span>
      <span className="pa-chevron">{open ? '▲' : '▼'}</span>
    </button>
  );
}

// Returns true if an object has at least one non-empty value
function anyFilled(obj) {
  if (!obj) return false;
  return Object.values(obj).some((v) => {
    if (Array.isArray(v)) return v.length > 0;
    return v != null && String(v).trim() !== '';
  });
}

export default function PatientAssessment({ caseId, patientId, caseData, assessmentsData, onSaved }) {
  const { profile, can } = useAuth();
  const mobile = useIsMobile();
  const canWrite = can('investigator', 'supervisor', 'medical_desk');

  // Section open state (mobile: only one open)
  const SECTIONS = ['details', 'diagnosis', 'relation', 'observations', 'exam'];
  const [openSection, setOpenSection] = useState(mobile ? 'details' : null);
  const toggleSection = (k) => setOpenSection((prev) => (prev === k ? null : k));
  const isOpen = (k) => !mobile || openSection === k;

  // ---- Section 1: Patient basic details ----
  const c = caseData || {};
  const [fullName, setFullName] = useState(c.patient_name || '');
  const [age, setAge] = useState(c.patient_age != null ? String(c.patient_age) : '');
  const [gender, setGender] = useState(c.patient_gender || '');
  const [mobile2, setMobile2] = useState(c.patient_mobile || '');
  const [address, setAddress] = useState(c.address || '');
  const [pincode, setPincode] = useState(c.pincode || '');
  const [city, setCity] = useState(c.city || '');

  // ---- Section 2: Diagnosis ----
  const [primaryDiag, setPrimaryDiag] = useState('');
  const [secondaryDiags, setSecondaryDiags] = useState(['']);
  const [comorbidities, setComorbidities] = useState('');
  const [allergies, setAllergies] = useState('');
  const [diagNotes, setDiagNotes] = useState('');

  // ---- Section 3: Relation ----
  const [callerRelation, setCallerRelation] = useState(c.caller_relation || '');
  const [callerRelationOther, setCallerRelationOther] = useState('');
  const [dmRelation, setDmRelation] = useState(c.decision_maker_relation || '');
  const [dmRelationOther, setDmRelationOther] = useState('');

  // ---- Section 4: Observations ----
  const [obsNote, setObsNote] = useState('');
  const observations = useLoad(
    () => caseId ? q(db.from('patient_observations').select('id,note,created_by,created_at').eq('case_id', caseId).order('created_at', { ascending: false })) : [],
    [caseId],
    ['patient_observations'],
  );
  const obsAuthorIds = [...new Set((observations.data || []).map((o) => o.created_by))];
  const obsAuthors = useLoad(
    () => obsAuthorIds.length ? q(db.from('profiles').select('id,full_name').in('id', obsAuthorIds)) : [],
    [obsAuthorIds.join(',')],
    ['profiles'],
  );
  const obsAuthorName = Object.fromEntries((obsAuthors.data || []).map((a) => [a.id, a.full_name]));

  // ---- Section 5: Exam ----
  const [bpSys, setBpSys] = useState('');
  const [bpDia, setBpDia] = useState('');
  const [pulse, setPulse] = useState('');
  const [spo2, setSpo2] = useState('');
  const [tempF, setTempF] = useState('');
  const [respRate, setRespRate] = useState('');
  const [sugar, setSugar] = useState('');
  const [consciousness, setConsciousness] = useState('');
  const [mobility, setMobility] = useState('');
  const [pressureSores, setPressureSores] = useState('');
  const [pressureSoreNote, setPressureSoreNote] = useState('');
  const [lines, setLines] = useState([]);
  const [examNotes, setExamNotes] = useState('');

  // Seed from latest assessment
  const latestAssessment = (assessmentsData || [])[0];
  const seeded = useRef(false);
  useEffect(() => {
    if (seeded.current || !latestAssessment) return;
    seeded.current = true;
    const d = latestAssessment.diagnosis || {};
    if (d.primary) setPrimaryDiag(d.primary);
    if (Array.isArray(d.secondary) && d.secondary.length > 0) setSecondaryDiags(d.secondary);
    if (d.comorbidities) setComorbidities(d.comorbidities);
    if (d.allergies) setAllergies(d.allergies);
    if (d.notes) setDiagNotes(d.notes);
    const ex = latestAssessment.exam || {};
    if (ex.bp_sys) setBpSys(String(ex.bp_sys));
    if (ex.bp_dia) setBpDia(String(ex.bp_dia));
    if (ex.pulse) setPulse(String(ex.pulse));
    if (ex.spo2) setSpo2(String(ex.spo2));
    if (ex.temp_f) setTempF(String(ex.temp_f));
    if (ex.resp_rate) setRespRate(String(ex.resp_rate));
    if (ex.sugar) setSugar(String(ex.sugar));
    if (ex.consciousness) setConsciousness(ex.consciousness);
    if (ex.mobility) setMobility(ex.mobility);
    if (ex.pressure_sores) setPressureSores(ex.pressure_sores);
    if (ex.pressure_sore_note) setPressureSoreNote(ex.pressure_sore_note);
    if (Array.isArray(ex.lines)) setLines(ex.lines);
    if (ex.notes) setExamNotes(ex.notes);
  }, [latestAssessment]);

  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(null);

  const addSecondary = () => setSecondaryDiags([...secondaryDiags, '']);
  const removeSecondary = (idx) => setSecondaryDiags(secondaryDiags.filter((_, i) => i !== idx));
  const updateSecondary = (idx, val) => { const next = [...secondaryDiags]; next[idx] = val; setSecondaryDiags(next); };

  const relVal = (chip, other) => (chip === 'Other' ? (other.trim() || 'Other') : chip) || '';
  const hasRelOther = (v) => v && !RELATION_CHIPS.slice(0, -1).includes(v);

  const save = async () => {
    setErr(null);
    setBusy(true);
    try {
      const exam = {};
      if (bpSys) exam.bp_sys = Number(bpSys);
      if (bpDia) exam.bp_dia = Number(bpDia);
      if (pulse) exam.pulse = Number(pulse);
      if (spo2) exam.spo2 = Number(spo2);
      if (tempF) exam.temp_f = Number(tempF);
      if (respRate) exam.resp_rate = Number(respRate);
      if (sugar) exam.sugar = Number(sugar);
      if (consciousness) exam.consciousness = consciousness;
      if (mobility) exam.mobility = mobility;
      if (pressureSores) exam.pressure_sores = pressureSores;
      if (pressureSoreNote.trim()) exam.pressure_sore_note = pressureSoreNote.trim();
      if (lines.length > 0) exam.lines = lines;
      if (examNotes.trim()) exam.notes = examNotes.trim();

      const callerRel = relVal(callerRelation, callerRelationOther);
      const dmRel = relVal(dmRelation, dmRelationOther);

      const diagHasData = primaryDiag.trim() || secondaryDiags.some((s) => s.trim()) || comorbidities.trim() || diagNotes.trim();
      const examHasData = Object.keys(exam).length > 0;

      const p = {
        patient: {
          full_name: fullName.trim() || null,
          age: age ? parseInt(age, 10) : null,
          gender: gender || null,
          mobile: mobile2.trim() || null,
          address: address.trim() || null,
          pincode: pincode.trim() || null,
          city: city.trim() || null,
        },
        ...(diagHasData ? {
           diagnosis: {
             primary: primaryDiag.trim() || null,
             secondary: secondaryDiags.map((s) => s.trim()).filter(Boolean),
             comorbidities: comorbidities.trim() || null,
             allergies: allergies.trim() || null,
             notes: diagNotes.trim() || null,
           },
        } : {}),
        ...(callerRel || dmRel ? {
          relation: {
            caller_relation: callerRel || null,
            decision_maker_relation: dmRel || null,
          },
        } : {}),
        ...(examHasData ? { exam } : {}),
        ...(obsNote.trim() ? { observation: { note: obsNote.trim() } } : {}),
      };

      await rpc('save_patient_assessment', { p_case: caseId, p });
      setObsNote('');
      observations.reload();
      onSaved?.();
    } catch (e) {
      setErr(e.message || String(e));
      throw e; // keep values intact
    } finally {
      setBusy(false);
    }
  };

  // Filled markers
  const detailsFilled = !!(fullName.trim() || age || gender);
  const diagFilled = !!(primaryDiag.trim() || secondaryDiags.some((s) => s.trim()));
  const relationFilled = !!(callerRelation || dmRelation);
  const obsFilled = !!(obsNote.trim() || (observations.data || []).length > 0);
  const examFilled = !!(bpSys || pulse || spo2 || tempF || consciousness || mobility);

  if (!canWrite) return null;

  const contentCls = (k) => (!mobile || isOpen(k) ? 'pa-section-body' : 'pa-section-body pa-hidden');

  return (
    <div className="pa-root">
      {/* Section 1: Patient basic details */}
      <SectionHeader title="Patient basic details" filled={detailsFilled} open={isOpen('details')} onClick={() => toggleSection('details')} mobile={mobile} />
      <div className={contentCls('details')}>
        <div className="pa-grid2">
          <Field label="Full name">
            <Input value={fullName} onChange={(e) => setFullName(e.target.value)} />
          </Field>
          <Field label="Mobile">
            <Input value={mobile2} onChange={(e) => setMobile2(e.target.value)} inputMode="tel" />
          </Field>
          <Field label="Age">
            <Input type="number" min="0" max="130" value={age} onChange={(e) => setAge(e.target.value)} inputMode="numeric" />
          </Field>
          <Field label="Gender">
            <Chips options={GENDER_CHIPS} value={gender} onChange={setGender} />
          </Field>
          <Field label="Address" className="pa-span2">
            <Input value={address} onChange={(e) => setAddress(e.target.value)} />
          </Field>
          <Field label="Pincode">
            <Input value={pincode} onChange={(e) => setPincode(e.target.value)} inputMode="numeric" maxLength={6} />
          </Field>
          <Field label="City">
            <Input value={city} onChange={(e) => setCity(e.target.value)} />
          </Field>
        </div>
      </div>

      {/* Section 2: Diagnosis */}
      <SectionHeader title="Diagnosis" filled={diagFilled} open={isOpen('diagnosis')} onClick={() => toggleSection('diagnosis')} mobile={mobile} />
      <div className={contentCls('diagnosis')}>
        <div className="col gap-8">
          <Field label="Primary diagnosis">
            <Input value={primaryDiag} onChange={(e) => setPrimaryDiag(e.target.value)} placeholder="Primary condition" />
          </Field>
          <Field label="Secondary diagnoses">
            <div className="col gap-6">
              {secondaryDiags.map((sec, idx) => (
                <div key={idx} className="row gap-8 items-center">
                  <Input className="grow" value={sec} onChange={(e) => updateSecondary(idx, e.target.value)} placeholder={`Secondary condition ${idx + 1}`} />
                  <Button size="xs" kind="ghost" onClick={() => removeSecondary(idx)} disabled={secondaryDiags.length <= 1}>Remove</Button>
                </div>
              ))}
              <div><Button size="xs" kind="ghost" onClick={addSecondary}>Add secondary</Button></div>
            </div>
          </Field>
          <Field label="Co-morbidities">
            <AIRephraseTextarea
              caseId={caseId}
              value={comorbidities}
              onChange={setComorbidities}
              placeholder="Diabetes, Hypertension, etc."
              rows={2}
              maxLength={1000}
            />
          </Field>
          <Field label="Allergies">
            <AIRephraseTextarea
              caseId={caseId}
              value={allergies}
              onChange={setAllergies}
              placeholder="Drug / food allergies"
              rows={2}
              maxLength={1000}
            />
          </Field>
          <Field label="Notes">
            <AIRephraseTextarea
              caseId={caseId}
              value={diagNotes}
              onChange={setDiagNotes}
              placeholder="Clinical assessment notes..."
              rows={3}
              maxLength={2000}
            />
          </Field>
        </div>
      </div>

      {/* Section 3: Relation to patient */}
      <SectionHeader title="Relation to patient" filled={relationFilled} open={isOpen('relation')} onClick={() => toggleSection('relation')} mobile={mobile} />
      <div className={contentCls('relation')}>
        <div className="col gap-12">
          <Field label="Caller relation">
            <Chips options={RELATION_CHIPS.map((r) => [r, r])} value={callerRelation} onChange={setCallerRelation} />
            {callerRelation === 'Other' && (
              <Input className="mt-6" value={callerRelationOther} onChange={(e) => setCallerRelationOther(e.target.value)} placeholder="Specify relation" />
            )}
            {hasRelOther(c.caller_relation) && !callerRelation && (
              <div className="tiny muted mt-4">Existing: {c.caller_relation}</div>
            )}
          </Field>
          <Field label="Decision-maker relation">
            <Chips options={RELATION_CHIPS.map((r) => [r, r])} value={dmRelation} onChange={setDmRelation} />
            {dmRelation === 'Other' && (
              <Input className="mt-6" value={dmRelationOther} onChange={(e) => setDmRelationOther(e.target.value)} placeholder="Specify relation" />
            )}
            {hasRelOther(c.decision_maker_relation) && !dmRelation && (
              <div className="tiny muted mt-4">Existing: {c.decision_maker_relation}</div>
            )}
          </Field>
        </div>
      </div>

      {/* Section 4: Manual observations */}
      <SectionHeader title="Observations" filled={obsFilled} open={isOpen('observations')} onClick={() => toggleSection('observations')} mobile={mobile} />
      <div className={contentCls('observations')}>
        <div className="col gap-8">
          <Field label="Add observation note">
            <AIRephraseTextarea
              caseId={caseId}
              value={obsNote}
              onChange={setObsNote}
              placeholder="Clinical observation note (max 2000 chars)..."
              rows={3}
              maxLength={2000}
            />
          </Field>
          {observations.error && <ErrorNote error={observations.error} />}
          {observations.loading ? <Skeleton lines={3} /> : (observations.data || []).length === 0 ? (
            <Empty title="No observations recorded yet" />
          ) : (
            <div className="pa-obs-list">
              {(observations.data || []).map((o) => (
                <div key={o.id} className="pa-obs-item">
                  <div className="pa-obs-meta tiny muted">{dateTime(o.created_at)} IST · {obsAuthorName[o.created_by] || 'Staff'}</div>
                  <div className="small pd-text mt-4">{o.note}</div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>

      {/* Section 5: General examination */}
      <SectionHeader title="General examination" filled={examFilled} open={isOpen('exam')} onClick={() => toggleSection('exam')} mobile={mobile} />
      <div className={contentCls('exam')}>
        <div className="pa-grid2">
          <Field label="BP systolic (mmHg)">
            <Input value={bpSys} onChange={(e) => setBpSys(e.target.value)} inputMode="numeric" placeholder="e.g. 120" />
          </Field>
          <Field label="BP diastolic (mmHg)">
            <Input value={bpDia} onChange={(e) => setBpDia(e.target.value)} inputMode="numeric" placeholder="e.g. 80" />
          </Field>
          <Field label="Pulse (bpm)">
            <Input value={pulse} onChange={(e) => setPulse(e.target.value)} inputMode="numeric" placeholder="20-250" />
          </Field>
          <Field label="SpO2 (%)">
            <Input value={spo2} onChange={(e) => setSpo2(e.target.value)} inputMode="numeric" placeholder="0-100" />
          </Field>
          <Field label="Temperature (F)">
            <Input value={tempF} onChange={(e) => setTempF(e.target.value)} inputMode="decimal" placeholder="90-110" />
          </Field>
          <Field label="Respiratory rate (/min)">
            <Input value={respRate} onChange={(e) => setRespRate(e.target.value)} inputMode="numeric" placeholder="4-60" />
          </Field>
          <Field label="Blood sugar (mg/dL)" className="pa-span2">
            <Input value={sugar} onChange={(e) => setSugar(e.target.value)} inputMode="decimal" placeholder="Random blood sugar" />
          </Field>
        </div>
        <div className="pa-grid2 mt-8">
          <Field label="Consciousness">
            <Chips options={CONSCIOUSNESS_CHIPS} value={consciousness} onChange={setConsciousness} />
          </Field>
          <Field label="Mobility">
            <Chips options={MOBILITY_CHIPS} value={mobility} onChange={setMobility} />
          </Field>
          <Field label="Pressure sores">
            <Chips options={PRESSURE_CHIPS} value={pressureSores} onChange={setPressureSores} />
            {pressureSores === 'present' && (
              <AIRephraseTextarea
                caseId={caseId}
                value={pressureSoreNote}
                onChange={setPressureSoreNote}
                placeholder="Location / grade"
                rows={2}
                maxLength={1000}
              />
            )}
          </Field>
          <Field label="Lines / devices" className="pa-span2">
            <Chips options={LINE_OPTIONS} value={lines} onChange={setLines} multi />
          </Field>
          <Field label="Exam notes" className="pa-span2">
            <AIRephraseTextarea
              caseId={caseId}
              value={examNotes}
              onChange={setExamNotes}
              placeholder="Additional examination notes..."
              rows={2}
              maxLength={2000}
            />
          </Field>
        </div>
      </div>

      {err && <div className="danger-text small mt-8">{err}</div>}

      {/* Save: fixed bar on mobile, inline on desktop */}
      {mobile ? (
        <div className="pa-save-bar">
          {err && <div className="danger-text small pa-save-err">{err}</div>}
          <Button kind="primary" onClick={save} disabled={busy} className="pa-save-btn">
            {busy ? 'Saving...' : 'Save'}
          </Button>
        </div>
      ) : (
        <div className="row mt-12">
          <Button kind="primary" onClick={save} disabled={busy}>{busy ? 'Saving...' : 'Save assessment'}</Button>
        </div>
      )}
    </div>
  );
}
