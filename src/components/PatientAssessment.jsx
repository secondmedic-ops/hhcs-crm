// PatientAssessment.jsx – coordinator patient form: basic details, diagnosis, general examination,
// then the case's assessment history (when `assessments` is passed) just above Save.
// Diagnosis and examination always open blank; earlier assessments are shown only in the history.
// Used on the coordinator review panel (CaseDetail) and PatientDetail.
// Mobile (<768 px or Capacitor native): collapsible sections, one open at a time, fixed Save bar.
// Desktop (>=768 px): all sections open, two-column where they fit.
import { forwardRef, useEffect, useRef, useState, useImperativeHandle } from 'react';
import { rpc } from '../lib/db.js';
import { useAuth } from '../lib/auth.jsx';
import { Field, Input, PhoneInput, Button } from './ui.jsx';
import { AIRephraseTextarea } from './AIRephraseTextarea.jsx';
import { AssessmentHistoryList } from './AssessmentHistory.jsx';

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

function SectionHeader({ title, filled, open, onClick, mobile, badge }) {
  if (!mobile) return <div className="pa-section-head">{title}</div>;
  return (
    <button type="button" className={'pa-section-toggle' + (open ? ' open' : '')} onClick={onClick}>
      <span className="pa-section-toggle-title">{title}</span>
      <span className={'badge ' + (filled ? 'ok' : '')}>{badge ?? (filled ? 'Filled' : 'Empty')}</span>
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

const PatientAssessment = forwardRef(function PatientAssessment({ caseId, patientId, caseData, assessments, onSaved }, ref) {
  const { profile, can } = useAuth();
  const mobile = useIsMobile();
  const canWrite = can('coordinator', 'supervisor', 'medical_desk');

  // Section open state (mobile: only one open): details, diagnosis, exam, history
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
  // Each secondary row carries a stable key so removing one does not hand its AI text to the next row.
  const nextKey = useRef(1);
  const [primaryDiag, setPrimaryDiag] = useState('');
  const [secondaryDiags, setSecondaryDiags] = useState(() => [{ key: 0, text: '' }]);

  // ---- Section 3: Exam ----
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

  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(null);

  const addSecondary = () => setSecondaryDiags((list) => [...list, { key: nextKey.current++, text: '' }]);
  const removeSecondary = (key) => setSecondaryDiags((list) => list.filter((s) => s.key !== key));
  const updateSecondary = (key, text) => setSecondaryDiags((list) => list.map((s) => (s.key === key ? { ...s, text } : s)));
  const secondaryTexts = secondaryDiags.map((s) => s.text);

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

      const diagHasData = primaryDiag.trim() || secondaryTexts.some((s) => s.trim());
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
            secondary: secondaryTexts.map((s) => s.trim()).filter(Boolean),
          },
        } : {}),
        ...(examHasData ? { exam } : {}),
      };

      await rpc('save_patient_assessment', { p_case: caseId, p });
      onSaved?.();
    } catch (e) {
      setErr(e.message || String(e));
      throw e; // keep values intact
    } finally {
      setBusy(false);
    }
  };

  useImperativeHandle(ref, () => ({ save }));

  // Filled markers
  const detailsFilled = !!(fullName.trim() || age || gender);
  const diagFilled = !!(primaryDiag.trim() || secondaryTexts.some((s) => s.trim()));
  const historyCount = (assessments?.data || []).length;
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
            <PhoneInput value={mobile2} onChange={(e) => setMobile2(e.target.value)} inputMode="tel" />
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
          {/* Manual text (left) is what gets saved; the AI rephrased text is display only */}
          <Field label="Primary diagnosis">
            <AIRephraseTextarea
              caseId={caseId}
              value={primaryDiag}
              onChange={setPrimaryDiag}
              placeholder="Primary condition"
              rows={2}
              maxLength={500}
              manualLabel="Assessment Addons"
              manualHint={null}
            />
            {/* what is filled under Secondary shows here too, each add-on on its own line */}
            {secondaryTexts.some((s) => s.trim()) && (
              <div className="pa-addons small mt-4">
                <div className="muted">Secondary add-ons</div>
                {secondaryDiags.filter((s) => s.text.trim()).map((s) => <div key={s.key} className="pd-text">{s.text.trim()}</div>)}
              </div>
            )}
          </Field>
          <Field label="Secondary diagnoses">
            <div className="col gap-6">
              {secondaryDiags.map((sec, idx) => (
                <div key={sec.key} className="col gap-4">
                  <AIRephraseTextarea
                    caseId={caseId}
                    value={sec.text}
                    onChange={(v) => updateSecondary(sec.key, v)}
                    placeholder={`Secondary condition ${idx + 1}`}
                    rows={2}
                    maxLength={500}
                    manualLabel="Assessment Addons"
                    manualHint={null}
                  />
                  <div><Button size="xs" kind="ghost" onClick={() => removeSecondary(sec.key)} disabled={secondaryDiags.length <= 1}>Remove</Button></div>
                </div>
              ))}
              <div><Button size="xs" kind="ghost" onClick={addSecondary}>Add secondary</Button></div>
            </div>
          </Field>
        </div>
      </div>

      {/* Section 3: General examination */}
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

      {/* Section 4: Assessment history (last section, above Save; the mobile root's bottom padding keeps it clear of the fixed Save bar) */}
      {assessments && <>
        <SectionHeader title="Assessment history" filled={historyCount > 0} badge={historyCount ? String(historyCount) : 'None'} open={isOpen('history')} onClick={() => toggleSection('history')} mobile={mobile} />
        <div className={contentCls('history')}>
          <AssessmentHistoryList assessments={assessments} />
        </div>
      </>}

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
});

export default PatientAssessment;
