// WardRequests.jsx — Hospital doctor ward requests (phone-first, 360px+)
import { useState, useMemo, useEffect } from 'react';
import { db, q, rpc } from '../lib/db.js';
import { useLoad } from '../lib/hooks.js';
import { useAuth } from '../lib/auth.jsx';
import { dateTime, isDay, isTimed, daySpan, PERIOD_PRESETS } from '../lib/fmt.js';
import {
  PageHead, Panel, Button, Badge, PriorityBadge, Skeleton, Empty, ErrorNote,
  Field, Input, PhoneInput, Select, Textarea, Check, Segmented, Switch, Modal, useToast, useAction,
} from '../components/ui.jsx';
import Icon from '../components/icons.jsx';
import { RELATIONS as ALL_RELATIONS } from '../lib/caller-relations.js';
import { SERVICE_GROUPS, serviceGroup } from '../lib/service-groups.js';

const RELATIONS = ALL_RELATIONS.filter(([v]) => v !== 'doctor');

const MANPOWER_CATEGORIES = [
  'nursing',
  'caretaker_attendant',
  'caretaker',
  'attendant',
  'eldercare',
  'elder care',
  'elder_care',
  'physio',
  'physiotherapy',
  'homecare',
  'home care',
  'home_care',
];
const isManpowerService = (s) => {
  if (!s) return false;
  const c = String(s.category || '').trim().toLowerCase().replace(/[\s_-]+/g, '');
  const u = String(s.unit || '').trim().toLowerCase();
  return MANPOWER_CATEGORIES.some((m) => m.replace(/[\s_-]+/g, '') === c)
    || c.includes('elder')
    || c.includes('caretaker')
    || c.includes('attendant')
    || c.includes('nurs')
    || c.includes('physio')
    || c.includes('homecare')
    || u === 'shift';
};

const GENDERS = [
  ['male', 'Male'],
  ['female', 'Female'],
  ['other', 'Other'],
];

function statusLabel(r) {
  if (r.stage === 'cancelled') return `Cancelled${r.cancel_reason ? `: ${r.cancel_reason}` : ''}`;
  if (r.stage === 'closed') return 'Closed';
  if (r.journey_state === 'completed') return 'Service completed';
  if (r.journey_state === 'in_progress' || r.stage === 'deployment') return 'Service started';
  if (r.stage === 'booking' || r.journey_state === 'booked') return 'Booked';
  if (r.validation_status === 'pending') return 'Assessment pending';
  if (r.desk_contacted_at) return 'Family contacted';
  return 'Received by desk';
}

function statusKind(r) {
  if (r.stage === 'cancelled') return 'danger';
  if (r.stage === 'closed' || r.journey_state === 'completed') return 'ok';
  if (r.stage === 'booking' || r.journey_state === 'in_progress') return 'accent';
  if (r.desk_contacted_at) return 'info';
  return 'warn';
}

const STORAGE_KEY = 'caredesk_last_ward_location';
function loadSavedLocation() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}
function saveLocation(loc) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(loc));
  } catch {}
}

const validDays = (v) => /^\d+$/.test(String(v || '').trim()) && Number(v) >= 1 && Number(v) <= 365;

function DaysPick({ value, onChange, name }) {
  const [manualOn, setManualOn] = useState(false);
  const preset = PERIOD_PRESETS.includes(Number(value)) && String(value || '').trim() !== '';
  const manual = manualOn || !preset;
  const toggle = (on) => {
    setManualOn(on);
    if (!on && !preset) {
      const n = Number(value) || PERIOD_PRESETS[0];
      onChange(PERIOD_PRESETS.reduce((a, b) => (Math.abs(b - n) < Math.abs(a - n) ? b : a)));
    }
  };
  return (
    <div className="days-pick row wrap gap-8 items-center mt-4">
      {manual ? (
        <div className="row gap-4 items-center">
          <Input
            type="number"
            inputMode="numeric"
            min="1"
            max="365"
            value={value || ''}
            style={{ width: 80 }}
            onChange={(e) => { setManualOn(true); onChange(e.target.value); }}
            aria-label={`Service days for ${name}`}
          />
          <span className="small muted">days</span>
        </div>
      ) : (
        <Segmented
          options={PERIOD_PRESETS.map((d) => [d, `${d}d`])}
          value={Number(value)}
          onChange={onChange}
        />
      )}
      <Switch label="Manual" checked={manual} onChange={toggle} />
    </div>
  );
}

export default function WardRequests() {
  const [tab, setTab] = useState('new');
  const [confirmed, setConfirmed] = useState(null); // { case_id, case_no, location_line }

  return (
    <div className="ward-page" style={{ maxWidth: 720, margin: '0 auto', paddingBottom: 40 }}>
      <PageHead
        title="Ward Requests"
        sub="Raise Care@Home requirements for admitted patients directly from the hospital ward"
      />
      <div className="mb-16">
        <Segmented
          options={[
            ['new', 'New request'],
            ['list', 'My requests'],
          ]}
          value={tab}
          onChange={(t) => { setTab(t); if (t === 'new') setConfirmed(null); }}
        />
      </div>

      {tab === 'new' && (
        confirmed ? (
          <SuccessPanel
            confirmed={confirmed}
            onNewRequest={() => setConfirmed(null)}
            onViewRequests={() => setTab('list')}
          />
        ) : (
          <NewRequestForm onSubmitted={(res) => setConfirmed(res)} />
        )
      )}

      {tab === 'list' && <MyRequestsList />}

      <footer className="mt-32 pt-16 border-t text-center small faint" style={{ borderTop: '1px solid var(--line)' }}>
        <a href="/terms" style={{ color: 'inherit' }}>Terms</a> · <a href="/privacy" style={{ color: 'inherit' }}>Privacy</a> · Hinduja Care@Home × SecondMedic
      </footer>
    </div>
  );
}

function SuccessPanel({ confirmed, onNewRequest, onViewRequests }) {
  return (
    <Panel tight>
      <div className="panel-body text-center" style={{ padding: '32px 16px' }}>
        <div style={{ color: 'var(--ok)', marginBottom: 12 }}>
          <Icon name="check" size={36} />
        </div>
        <h2 style={{ margin: '0 0 8px' }}>Request Submitted</h2>
        <div className="large mono mb-8" style={{ fontWeight: 600 }}>{confirmed.case_no}</div>
        <div className="small muted mb-24" style={{ maxWidth: 440, margin: '0 auto 24px' }}>
          {confirmed.location_line}
        </div>
        <p className="small mb-24">
          A care coordinator has been assigned and notified. They will contact the patient&apos;s family to confirm care options and pricing.
        </p>
        <div className="row wrap justify-center gap-12">
          <Button kind="primary" onClick={onNewRequest}>New request</Button>
          <Button onClick={onViewRequests}>View my requests</Button>
        </div>
      </div>
    </Panel>
  );
}

function NewRequestForm({ onSubmitted }) {
  const toast = useToast();
  const [run, busy] = useAction();
  const formOptions = useLoad(() => rpc('doctor_form_options', {}), []);

  const savedLoc = useMemo(() => loadSavedLocation(), []);

  // Form state
  const [branch, setBranch] = useState(savedLoc.branch || '');
  const [building, setBuilding] = useState(savedLoc.building || '');
  const [floor, setFloor] = useState(savedLoc.floor || '');
  const [block, setBlock] = useState(savedLoc.block || '');
  const [ward, setWard] = useState(savedLoc.ward || '');
  const [bed, setBed] = useState('');

  // Patient
  const [fullName, setFullName] = useState('');
  const [mrn, setMrn] = useState('');
  const [age, setAge] = useState('');
  const [gender, setGender] = useState('');

  // Family contact
  const [dmName, setDmName] = useState('');
  const [dmRelation, setDmRelation] = useState('');
  const [dmRelationOther, setDmRelationOther] = useState('');
  const [dmMobile, setDmMobile] = useState('');
  const [sameAsPatient, setSameAsPatient] = useState(false);

  // Auto-fill family contact from patient when "Self" is selected or checkbox checked
  useEffect(() => {
    if ((dmRelation === 'self' || sameAsPatient) && fullName.trim()) {
      setDmName(fullName.trim());
    }
  }, [dmRelation, sameAsPatient, fullName]);

  // Requirements
  const [serviceSearch, setServiceSearch] = useState('');
  const [selectedServiceIds, setSelectedServiceIds] = useState([]);
  const [serviceDays, setServiceDays] = useState({});
  const [serviceStaffCounts, setServiceStaffCounts] = useState({});
  const [otherReqs, setOtherReqs] = useState('');

  // Dates & priority
  const [expDischarge, setExpDischarge] = useState('');
  const [reqStart, setReqStart] = useState('');
  const [reqEnd, setReqEnd] = useState('');
  const [priority, setPriority] = useState('routine');
  const [clinicalNotes, setClinicalNotes] = useState('');
  const [familyAgreed, setFamilyAgreed] = useState(false);

  // Available locations filtered by cascade
  const allLocations = formOptions.data?.locations || [];
  const branches = formOptions.data?.branches || ['Khar', 'Mahim'];

  const availableBuildings = useMemo(() => {
    if (!branch) return [];
    return [...new Set(allLocations.filter((l) => l.branch === branch).map((l) => l.building))];
  }, [allLocations, branch]);

  const availableFloors = useMemo(() => {
    if (!branch || !building) return [];
    return [...new Set(allLocations.filter((l) => l.branch === branch && l.building === building).map((l) => l.floor))];
  }, [allLocations, branch, building]);

  const availableWards = useMemo(() => {
    if (!branch || !building || !floor) return [];
    return [...new Set(allLocations.filter((l) => l.branch === branch && l.building === building && l.floor === floor).map((l) => l.ward))];
  }, [allLocations, branch, building, floor]);

  const matchedLocation = useMemo(() => {
    if (!branch || !building || !floor || !ward) return null;
    return allLocations.find((l) => l.branch === branch && l.building === building && l.floor === floor && l.ward === ward);
  }, [allLocations, branch, building, floor, ward]);

  // Set default branch if only one or saved
  useEffect(() => {
    if (!branch && branches.length > 0) {
      const def = savedLoc.branch && branches.includes(savedLoc.branch) ? savedLoc.branch : branches[0];
      setBranch(def);
    }
  }, [branches, branch, savedLoc.branch]);

  // Reset cascade when parent changes
  const handleBranchChange = (b) => {
    setBranch(b);
    setBuilding('');
    setFloor('');
    setWard('');
  };
  const handleBuildingChange = (b) => {
    setBuilding(b);
    setFloor('');
    setWard('');
  };
  const handleFloorChange = (f) => {
    setFloor(f);
    setWard('');
  };

  // Remember chosen ward in localStorage
  useEffect(() => {
    if (branch && (building || ward)) {
      saveLocation({ branch, building, floor, block, ward });
    }
  }, [branch, building, floor, block, ward]);

  // Keep separate billing units (for example 12-hour and 24-hour nursing).
  const allServices = useMemo(() => {
    const list = formOptions.data?.services || [];
    const seen = new Set();
    return list.filter((s) => {
      const key = `${s.category}::${s.name}::${s.unit || ''}`.toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }, [formOptions.data?.services]);
  const servicesById = useMemo(() => {
    const map = {};
    allServices.forEach((s) => { map[s.id] = s; });
    return map;
  }, [allServices]);

  const filteredServices = useMemo(() => {
    const qStr = serviceSearch.trim().toLowerCase();
    if (!qStr) return allServices;
    return allServices.filter((s) => s.name.toLowerCase().includes(qStr) || (s.category && s.category.toLowerCase().includes(qStr)));
  }, [allServices, serviceSearch]);

  const servicesByCategory = useMemo(() => {
    const groups = {};
    filteredServices.forEach((s) => {
      const cat = serviceGroup(s);
      if (!groups[cat]) groups[cat] = [];
      groups[cat].push(s);
    });
    return groups;
  }, [filteredServices]);

  const toggleService = (id) => {
    setSelectedServiceIds((prev) => {
      if (prev.includes(id)) {
        return prev.filter((x) => x !== id);
      }
      return [...prev, id];
    });
    // Default days if timed
    const s = servicesById[id];
    if (s && isTimed(s) && !serviceDays[id]) {
      const span = daySpan(reqStart, reqEnd);
      setServiceDays((prev) => ({ ...prev, [id]: span || 7 }));
    }
    if (s && isManpowerService(s) && !serviceStaffCounts[id]) {
      setServiceStaffCounts((prev) => ({ ...prev, [id]: 1 }));
    }
  };

  const handleDaysChange = (id, days) => {
    setServiceDays((prev) => ({ ...prev, [id]: days }));
  };

  const handleStaffCountChange = (id, count) => {
    setServiceStaffCounts((prev) => ({ ...prev, [id]: Math.max(1, count) }));
  };

  const handleSubmit = (e) => {
    e.preventDefault();

    // Client-side validation mirrors SQL order
    if (!ward.trim()) {
      toast.error("Enter the patient's ward");
      return;
    }
    const trimmedBed = bed.trim();
    if (!trimmedBed || trimmedBed.length > 20 || !/^[A-Za-z0-9 /-]+$/.test(trimmedBed)) {
      toast.error('Enter the bed number');
      return;
    }
    const trimmedName = fullName.trim();
    if (trimmedName.length < 2 || trimmedName.length > 120) {
      toast.error("Enter the patient's full name");
      return;
    }
    const trimmedMrn = mrn.trim();
    if (!trimmedMrn) {
      toast.error("Enter the patient's MRN or IP number");
      return;
    }
    if (age && (Number(age) < 0 || Number(age) > 120)) {
      toast.error('Age must be between 0 and 120');
      return;
    }
    if (gender && !['male', 'female', 'other'].includes(gender.toLowerCase())) {
      toast.error('Gender must be male, female or other');
      return;
    }
    const trimmedDmName = dmName.trim();
    const cleanMobile = dmMobile.replace(/\D/g, '');
    if (!trimmedDmName || cleanMobile.length !== 10) {
      toast.error('Enter a valid 10-digit family mobile');
      return;
    }
    if (dmRelation === 'other' && !dmRelationOther.trim()) {
      toast.error('Specify the relationship when Other is selected');
      return;
    }
    if (!familyAgreed) {
      toast.error('Confirm the family agrees to be called by HHCS');
      return;
    }
    const trimmedOther = otherReqs.trim();
    if (selectedServiceIds.length === 0 && !trimmedOther) {
      toast.error('Add at least one requirement');
      return;
    }
    if (reqStart && reqEnd && reqEnd < reqStart) {
      toast.error('Requested service end date cannot be before start date');
      return;
    }

    // Build payload
    const payload = {
      location_id: matchedLocation?.id || null,
      branch: branch || 'Mahim',
      building: building.trim(),
      floor: floor.trim(),
      block: block.trim(),
      ward: ward.trim(),
      bed: trimmedBed,
      patient: {
        full_name: trimmedName,
        mrn: trimmedMrn,
        age: age ? Number(age) : null,
        gender: gender || null,
      },
      decision_maker_name: trimmedDmName,
      decision_maker_relation: dmRelation || null,
      decision_maker_relation_other: dmRelation === 'other' ? dmRelationOther.trim() : null,
      decision_maker_mobile: dmMobile,
      family_agreed: true,
      service_ids: selectedServiceIds,
      service_days: serviceDays,
      staff_counts: serviceStaffCounts,
      items: selectedServiceIds.map((id) => ({
        service_id: id,
        staff_count: serviceStaffCounts[id] || 1,
        period_days: serviceDays[id] || (isTimed(servicesById[id]) ? 7 : null),
        visit_time: null,
      })),
      requirements: trimmedOther || null,
      expected_discharge_on: expDischarge || null,
      requested_service_start_on: reqStart || null,
      requested_service_end_on: reqEnd || null,
      priority,
      clinical_notes: clinicalNotes.trim() || null,
    };

    run(async () => {
      const res = await rpc('doctor_raise_requirement', { p: payload });
      const locationLine = [branch, building, floor, block, ward, `bed ${trimmedBed}`].filter(Boolean).join(', ');
      onSubmitted({
        case_id: res.case_id,
        case_no: res.case_no,
        location_line: locationLine,
      });
      // Clear patient-specific fields while keeping location
      setBed('');
      setFullName('');
      setMrn('');
      setAge('');
      setGender('');
      setDmName('');
      setDmRelation('');
      setDmRelationOther('');
      setDmMobile('');
      setSameAsPatient(false);
      setSelectedServiceIds([]);
      setServiceDays({});
      setServiceStaffCounts({});
      setOtherReqs('');
      setExpDischarge('');
      setReqStart('');
      setReqEnd('');
      setClinicalNotes('');
      setFamilyAgreed(false);
    });
  };

  if (formOptions.loading) {
    return <Panel><div className="panel-body"><Skeleton lines={8} /></div></Panel>;
  }

  return (
    <form onSubmit={handleSubmit} className="col gap-16">
      {/* 1. Location */}
      <Panel title="1. Patient location" tight>
        <div className="panel-body col gap-12">
          <div className="grid grid-2 gap-12">
            <Field label="Hospital branch" required>
              <Select
                value={branch}
                onChange={(e) => handleBranchChange(e.target.value)}
                options={branches.map((b) => [b, b])}
              />
            </Field>
            <Field label="Building" hint="e.g. OPD building, IPD building, Khadki" required>
              <Input
                list="req-buildings"
                value={building}
                onChange={(e) => setBuilding(e.target.value)}
                placeholder="Building name"
              />
              <datalist id="req-buildings">
                {availableBuildings.map((b) => <option key={b} value={b} />)}
              </datalist>
            </Field>
          </div>
          <div className="grid grid-3 gap-12">
            <Field label="Floor" hint="e.g. S1, S2, 3rd floor" required>
              <Input
                list="req-floors"
                value={floor}
                onChange={(e) => setFloor(e.target.value)}
                placeholder="Floor"
              />
              <datalist id="req-floors">
                {availableFloors.map((f) => <option key={f} value={f} />)}
              </datalist>
            </Field>
            <Field label="Block / Wing" hint="e.g. West block, South block">
              <Input
                value={block}
                onChange={(e) => setBlock(e.target.value)}
                placeholder="Block / Wing"
              />
            </Field>
            <Field label="Ward" hint="e.g. ICU 4, Ward 5" required>
              <Input
                list="req-wards"
                value={ward}
                onChange={(e) => setWard(e.target.value)}
                placeholder="Ward"
              />
              <datalist id="req-wards">
                {availableWards.map((w) => <option key={w} value={w} />)}
              </datalist>
            </Field>
          </div>
          <Field label="Bed number" hint="e.g. 7, A-12, ICU-3" required>
            <Input
              value={bed}
              onChange={(e) => setBed(e.target.value)}
              placeholder="Bed number"
              maxLength={20}
              required
            />
          </Field>
        </div>
      </Panel>

      {/* 2. Patient details */}
      <Panel title="2. Patient details" tight>
        <div className="panel-body col gap-12">
          <Field label="Patient full name" required>
            <Input
              value={fullName}
              onChange={(e) => setFullName(e.target.value)}
              placeholder="Full name as in hospital record"
              required
            />
          </Field>
          <Field label="MRN / IP number" hint="Hinduja registration or IPD number" required>
            <Input
              value={mrn}
              onChange={(e) => setMrn(e.target.value)}
              placeholder="e.g. IP-12345 or MRN"
              required
            />
          </Field>
          <div className="grid grid-2 gap-12">
            <Field label="Age">
              <Input
                type="number"
                inputMode="numeric"
                min="0"
                max="120"
                value={age}
                onChange={(e) => setAge(e.target.value)}
                placeholder="Age in years"
              />
            </Field>
            <Field label="Gender">
              <Select
                value={gender}
                onChange={(e) => setGender(e.target.value)}
                options={GENDERS}
                placeholder="Select gender"
              />
            </Field>
          </div>
        </div>
      </Panel>

      {/* 3. Family contact */}
      <Panel title="3. Family contact (who HHCS will call)" tight>
        <div className="panel-body col gap-12">
          <Field label="Contact person name" required>
            <Input
              value={dmName}
              onChange={(e) => setDmName(e.target.value)}
              placeholder="Name of family member / attendant"
              required
            />
          </Field>
          <div className="grid grid-2 gap-12">
            <Field label="Relation to patient">
              <Select
                value={dmRelation}
                onChange={(e) => {
                  setDmRelation(e.target.value);
                  if (e.target.value !== 'other') setDmRelationOther('');
                  if (e.target.value === 'self') setSameAsPatient(true);
                  else setSameAsPatient(false);
                }}
                options={RELATIONS}
                placeholder="Select relation"
              />
            </Field>
            <Field label="10-digit mobile" required>
              <PhoneInput
                type="tel"
                inputMode="tel"
                value={dmMobile}
                onChange={(e) => setDmMobile(e.target.value)}
                placeholder="98XXXXXXXX"
                maxLength={14}
                required
              />
            </Field>
          </div>
          <Field label="Same as patient">
            <Check
              checked={sameAsPatient}
              onChange={(e) => {
                setSameAsPatient(e.target.checked);
                if (e.target.checked) setDmRelation('self');
                else setDmRelation('');
              }}
            />
          </Field>
          {dmRelation === 'other' && (
            <Field label="Specify relation" required>
              <Input
                value={dmRelationOther}
                onChange={(e) => setDmRelationOther(e.target.value)}
                placeholder="e.g. Neighbour, Family friend"
                required
              />
            </Field>
          )}
        </div>
      </Panel>

      {/* 4. Requirements */}
      <Panel title="4. Care@Home requirements" tight>
        <div className="panel-body col gap-12">
          <Field label="Search services">
            <Input
              value={serviceSearch}
              onChange={(e) => setServiceSearch(e.target.value)}
              placeholder="Search nursing, physio, equipment, blood tests…"
            />
          </Field>

          {/* Selected items list */}
          {selectedServiceIds.length > 0 && (
            <div className="col gap-8 p-8" style={{ background: 'var(--subtle)', border: '1px solid var(--line)' }}>
              <div className="small strong">Selected services ({selectedServiceIds.length})</div>
              {selectedServiceIds.map((id) => {
                const s = servicesById[id];
                if (!s) return null;
                const timed = isTimed(s);
                const manpower = isManpowerService(s);
                const staffCount = serviceStaffCounts[id] || 1;
                const isNursing = s.category === 'nursing' || String(s.name || '').toLowerCase().includes('nurs');
                const staffLabel = isNursing ? 'Nurses:' : 'Staff:';
                return (
                  <div key={id} className="row between items-center p-4 border-b" style={{ borderBottom: '1px solid var(--line)' }}>
                    <div className="grow">
                      <div className="small strong">{s.name}</div>
                      <div className="tiny muted">{s.category}{s.unit ? ` · per ${s.unit}` : ''}</div>
                      {manpower && (
                        <div className="row gap-4 items-center mt-4" title={`${staffLabel} required`}>
                          <span className="tiny muted">{staffLabel}</span>
                          <Button
                            size="xs"
                            kind="ghost"
                            disabled={staffCount <= 1}
                            onClick={() => handleStaffCountChange(id, staffCount - 1)}
                            aria-label={`Decrease ${staffLabel.toLowerCase().replace(':', '')} for ${s.name}`}
                          >−</Button>
                          <span className="mono small font-bold" style={{ minWidth: 20, textAlign: 'center' }}>{staffCount}</span>
                          <Button
                            size="xs"
                            kind="ghost"
                            onClick={() => handleStaffCountChange(id, staffCount + 1)}
                            aria-label={`Increase ${staffLabel.toLowerCase().replace(':', '')} for ${s.name}`}
                          >+</Button>
                        </div>
                      )}
                      {timed && (
                        <DaysPick
                          value={serviceDays[id] || 7}
                          onChange={(v) => handleDaysChange(id, v)}
                          name={s.name}
                        />
                      )}
                    </div>
                    <Button
                      size="xs"
                      kind="ghost"
                      icon="x"
                      onClick={() => toggleService(id)}
                      aria-label={`Remove ${s.name}`}
                    />
                  </div>
                );
              })}
            </div>
          )}

          {/* Service options grouped by category */}
          <div style={{ maxHeight: 220, overflowY: 'auto', border: '1px solid var(--line)', padding: 8 }}>
            {Object.keys(servicesByCategory).length === 0 ? (
              <div className="small muted p-8">No matching services</div>
            ) : (
              SERVICE_GROUPS.filter(([cat]) => servicesByCategory[cat]?.length).map(([cat, label]) => (
                <div key={cat} className="mb-12">
                  <div className="tiny strong muted uppercase mb-4" style={{ letterSpacing: '0.05em' }}>{label}</div>
                  <div className="col gap-4">
                    {servicesByCategory[cat].map((s) => {
                      const sel = selectedServiceIds.includes(s.id);
                      return (
                        <label key={s.id} className="row gap-8 items-center click small" style={{ padding: '2px 0' }}>
                          <input
                            type="checkbox"
                            checked={sel}
                            onChange={() => toggleService(s.id)}
                          />
                          <span>{s.name}{s.unit ? ` · per ${s.unit}` : ''}</span>
                        </label>
                      );
                    })}
                  </div>
                </div>
              ))
            )}
          </div>

          <Field label="Other requirements" hint="Any specific needs not listed above">
            <Textarea
              rows={2}
              value={otherReqs}
              onChange={(e) => setOtherReqs(e.target.value)}
              placeholder="e.g. Tracheostomy dressing twice daily, BiPAP machine on rent…"
            />
          </Field>
        </div>
      </Panel>

      {/* 5. Dates & clinical notes */}
      <Panel title="5. Dates & clinical notes" tight>
        <div className="panel-body col gap-12">
          <div className="grid grid-3 gap-12">
            <Field label="Expected discharge">
              <Input
                type="date"
                value={expDischarge}
                onChange={(e) => setExpDischarge(e.target.value)}
              />
            </Field>
            <Field label="Service start">
              <Input
                type="date"
                value={reqStart}
                onChange={(e) => setReqStart(e.target.value)}
              />
            </Field>
            <Field label="Service end">
              <Input
                type="date"
                value={reqEnd}
                onChange={(e) => setReqEnd(e.target.value)}
              />
            </Field>
          </div>

          <Field label="Priority">
            <Segmented
              options={[
                ['routine', 'Routine'],
                ['urgent', 'Urgent'],
              ]}
              value={priority}
              onChange={(p) => setPriority(p)}
            />
          </Field>

          <Field label="Clinical notes for Care@Home team" hint="Diagnosis, precautions, specific instructions (optional, max 1000 chars)">
            <Textarea
              rows={3}
              value={clinicalNotes}
              onChange={(e) => setClinicalNotes(e.target.value)}
              maxLength={1000}
              placeholder="e.g. Post-op CABG day 5, sternal precautions, wound clean and dry…"
            />
          </Field>

          <div className="mt-8">
            <Check
              checked={familyAgreed}
              onChange={(e) => setFamilyAgreed(e.target.checked)}
              label="The family agrees to be called by HHCS about Care@Home."
              required
            />
          </div>
        </div>
      </Panel>

      <div className="mt-8">
        <Button
          type="submit"
          kind="primary"
          size="lg"
          disabled={busy}
          style={{ width: '100%', justifyContent: 'center' }}
        >
          {busy ? 'Sending request…' : 'Send to service desk'}
        </Button>
      </div>
    </form>
  );
}

function MyRequestsList() {
  const toast = useToast();
  const [noteModal, setNoteModal] = useState(null); // request row
  const [moveModal, setMoveModal] = useState(null); // request row

  const requests = useLoad(
    () => rpc('my_ward_requests', { p_limit: 50 }),
    [],
    ['cases', 'interactions']
  );

  const formOptions = useLoad(() => rpc('doctor_form_options', {}), []);

  if (requests.loading) {
    return <Panel><div className="panel-body"><Skeleton lines={6} /></div></Panel>;
  }

  const rows = requests.data || [];
  if (rows.length === 0) {
    return (
      <Panel>
        <Empty title="No requests yet">
          Requests you raise for admitted patients will appear here with live updates.
        </Empty>
      </Panel>
    );
  }

  return (
    <div className="col gap-12">
      {rows.map((r) => {
        const locationLine = [r.branch, r.hospital_building, r.hospital_floor, r.hospital_ward, r.hospital_bed ? `bed ${r.hospital_bed}` : ''].filter(Boolean).join(', ');
        const closed = ['closed', 'cancelled'].includes(r.stage);
        return (
          <Panel key={r.id} tight>
            <div className="panel-body col gap-8">
              <div className="row between items-center wrap gap-8">
                <div className="row gap-8 items-center">
                  <span className="mono strong">{r.case_no}</span>
                  <PriorityBadge p={r.priority} />
                </div>
                <Badge kind={statusKind(r)}>{statusLabel(r)}</Badge>
              </div>

              <div>
                <strong className="large">{r.patient_name}</strong>
                {r.mrn && <span className="mono muted ml-8">MRN: {r.mrn}</span>}
              </div>

              <div className="small muted">
                <Icon name="pin" size={14} /> {locationLine}
              </div>

              {r.services_requested && (
                <div className="small p-8" style={{ background: 'var(--subtle)' }}>
                  <strong>Needs:</strong> {r.services_requested}
                </div>
              )}

              <div className="row between items-center wrap gap-8 pt-8 border-t mt-4" style={{ borderTop: '1px solid var(--line)' }}>
                <span className="tiny faint">{dateTime(r.created_at)}</span>
                {!closed && (
                  <div className="row gap-8">
                    <Button size="xs" onClick={() => setNoteModal(r)}>Add note</Button>
                    <Button size="xs" onClick={() => setMoveModal(r)}>Patient moved</Button>
                  </div>
                )}
              </div>
            </div>
          </Panel>
        );
      })}

      {noteModal && (
        <AddNoteModal
          req={noteModal}
          onClose={() => setNoteModal(null)}
          onSaved={() => { setNoteModal(null); requests.reload(); toast.ok('Note added'); }}
        />
      )}

      {moveModal && (
        <PatientMovedModal
          req={moveModal}
          formOptions={formOptions.data}
          onClose={() => setMoveModal(null)}
          onSaved={() => { setMoveModal(null); requests.reload(); toast.ok('Patient location updated'); }}
        />
      )}
    </div>
  );
}

function AddNoteModal({ req, onClose, onSaved }) {
  const [note, setNote] = useState('');
  const [run, busy] = useAction();
  const toast = useToast();

  const handleSave = () => {
    const trimmed = note.trim();
    if (!trimmed) {
      toast.error('Enter note text');
      return;
    }
    run(async () => {
      await rpc('ward_request_note', { p_case: req.id, p_note: trimmed });
      onSaved();
    });
  };

  return (
    <Modal
      title={`Add note · ${req.case_no}`}
      onClose={onClose}
      footer={<>
        <Button onClick={onClose}>Cancel</Button>
        <Button kind="primary" disabled={busy || !note.trim()} onClick={handleSave}>
          {busy ? 'Saving…' : 'Save note'}
        </Button>
      </>}
    >
      <div className="col gap-12">
        <div className="small muted">
          Patient: <strong>{req.patient_name}</strong> (MRN: {req.mrn})
        </div>
        <Field label="Follow-up note for service desk" required>
          <Textarea
            rows={4}
            value={note}
            onChange={(e) => setNote(e.target.value)}
            maxLength={1000}
            placeholder="e.g. Patient condition stable, discharge confirmed for tomorrow morning…"
            autoFocus
          />
        </Field>
      </div>
    </Modal>
  );
}

function PatientMovedModal({ req, formOptions, onClose, onSaved }) {
  const toast = useToast();
  const [run, busy] = useAction();

  const allLocations = formOptions?.locations || [];
  const branches = formOptions?.branches || ['Khar', 'Mahim'];

  const [branch, setBranch] = useState(req.branch || branches[0] || 'Khar');
  const [building, setBuilding] = useState(req.hospital_building || '');
  const [floor, setFloor] = useState(req.hospital_floor || '');
  const [block, setBlock] = useState(req.hospital_block || '');
  const [ward, setWard] = useState(req.hospital_ward || '');
  const [bed, setBed] = useState(req.hospital_bed || '');

  const availableBuildings = useMemo(() => {
    if (!branch) return [];
    return [...new Set(allLocations.filter((l) => l.branch === branch).map((l) => l.building))];
  }, [allLocations, branch]);

  const availableFloors = useMemo(() => {
    if (!branch || !building) return [];
    return [...new Set(allLocations.filter((l) => l.branch === branch && l.building === building).map((l) => l.floor))];
  }, [allLocations, branch, building]);

  const availableWards = useMemo(() => {
    if (!branch || !building || !floor) return [];
    return [...new Set(allLocations.filter((l) => l.branch === branch && l.building === building && l.floor === floor).map((l) => l.ward))];
  }, [allLocations, branch, building, floor]);

  const matchedLocation = useMemo(() => {
    if (!branch || !building || !floor || !ward) return null;
    return allLocations.find((l) => l.branch === branch && l.building === building && l.floor === floor && l.ward === ward);
  }, [allLocations, branch, building, floor, ward]);

  const handleSave = () => {
    if (!ward.trim()) {
      toast.error("Enter the patient's ward");
      return;
    }
    const trimmedBed = bed.trim();
    if (!trimmedBed || trimmedBed.length > 20 || !/^[A-Za-z0-9 /-]+$/.test(trimmedBed)) {
      toast.error('Enter the bed number');
      return;
    }
    run(async () => {
      await rpc('ward_request_move', {
        p_case: req.id,
        p_location: matchedLocation?.id || null,
        p_bed: trimmedBed,
        p_branch: branch,
        p_building: building.trim(),
        p_floor: floor.trim(),
        p_block: block.trim(),
        p_ward: ward.trim(),
      });
      onSaved();
    });
  };

  return (
    <Modal
      title={`Patient moved · ${req.case_no}`}
      onClose={onClose}
      footer={<>
        <Button onClick={onClose}>Cancel</Button>
        <Button kind="primary" disabled={busy || !ward.trim() || !bed.trim()} onClick={handleSave}>
          {busy ? 'Updating…' : 'Update location'}
        </Button>
      </>}
    >
      <div className="col gap-12">
        <div className="small muted">
          Patient: <strong>{req.patient_name}</strong> (MRN: {req.mrn})
        </div>
        <div className="grid grid-2 gap-12">
          <Field label="Branch" required>
            <Select
              value={branch}
              onChange={(e) => setBranch(e.target.value)}
              options={branches.map((b) => [b, b])}
            />
          </Field>
          <Field label="Building" hint="e.g. OPD building, IPD building, Khadki" required>
            <Input
              list="move-buildings"
              value={building}
              onChange={(e) => setBuilding(e.target.value)}
              placeholder="Building name"
            />
            <datalist id="move-buildings">
              {availableBuildings.map((b) => <option key={b} value={b} />)}
            </datalist>
          </Field>
        </div>
        <div className="grid grid-3 gap-12">
          <Field label="Floor" hint="e.g. S1, S2, 3rd floor" required>
            <Input
              list="move-floors"
              value={floor}
              onChange={(e) => setFloor(e.target.value)}
              placeholder="Floor"
            />
            <datalist id="move-floors">
              {availableFloors.map((f) => <option key={f} value={f} />)}
            </datalist>
          </Field>
          <Field label="Block / Wing" hint="e.g. West block, South block">
            <Input
              value={block}
              onChange={(e) => setBlock(e.target.value)}
              placeholder="Block / Wing"
            />
          </Field>
          <Field label="Ward" hint="e.g. ICU 4, Ward 5" required>
            <Input
              list="move-wards"
              value={ward}
              onChange={(e) => setWard(e.target.value)}
              placeholder="Ward"
            />
            <datalist id="move-wards">
              {availableWards.map((w) => <option key={w} value={w} />)}
            </datalist>
          </Field>
        </div>
        <Field label="Bed number" required>
          <Input
            value={bed}
            onChange={(e) => setBed(e.target.value)}
            placeholder="e.g. Bed 12"
            maxLength={20}
            required
          />
        </Field>
      </div>
    </Modal>
  );
}

