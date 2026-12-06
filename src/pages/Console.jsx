// Agent console (slides 5-7): one screen while handling a call. Capture the enquiry against the live call,
// quote only from the locked rate card, follow the approved scripts, and work the personal queue.
import { Component, Fragment, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { db, q, rpc } from '../lib/db.js';
import { useLoad, useNow } from '../lib/hooks.js';
import { useAuth } from '../lib/auth.jsx';
import { useDial } from '../lib/useDial.js';
import { sendWhatsAppChat } from '../lib/api.js';
import { inr, num, pct, dur, time, ago, istDayRange, istDateStr, toLocalInput, fromLocalInput, isDay, REFERRAL_SOURCES, isTimed, PRODUCT_CATEGORIES, unitKey, daySpan, PERIOD_PRESETS } from '../lib/fmt.js';
import {
  PageHead, Panel, Kpi, Button, Badge, StageBadge, Countdown, TableSkeleton, Skeleton, Empty, AiTag,
  Field, Input, Select, Textarea, Tabs, Segmented, Switch, useToast, useAction,
} from '../components/ui.jsx';
import { LiveCallBar, useCalls } from '../components/CallCenter.jsx';
import Icon from '../components/icons.jsx';
import { KnowledgePanel } from '../components/ProductKnowledge.jsx';
import { searchProducts } from '../lib/care-search.js';
import { RELATIONS } from '../lib/caller-relations.js';
import { SERVICE_GROUPS, serviceGroup } from '../lib/service-groups.js';
import { buildEnquiryItem } from '../lib/enquiry-items.js';

const BLANK = {
  service_location: '',
  branch: '',
  hospital_location_id: null,
  hospital_building: '',
  hospital_floor: '',
  hospital_ward: '',
  hospital_room: '',
  hospital_bed: '',
  caller_name: '', caller_relation: '', caller_relation_other: '', caller_mobile: '',
  full_name: '', age: '', gender: '', mobile: '', email: '', mrn: '',
  address: '', landmark: '', locality: '', pincode: '',
  preferred_slot: '', source_channel: 'phone', referral_subtype: '', clinical_notes: '',
  nursing_shift: '', service_ids: [], service_days: {}, consent: false, confirm_mobile: '', additional_info: '',
  expected_discharge_on: '', requested_service_start_on: '', requested_service_end_on: '',
  // Ward request fields
  decision_maker_name: '', decision_maker_relation: '', decision_maker_relation_other: '', decision_maker_mobile: '',
  priority: 'routine',
};
const GENDERS = [['M', 'Male'], ['F', 'Female'], ['O', 'Other']];
const CHANNELS = [['phone', 'Phone'], ['whatsapp', 'WhatsApp'], ['email', 'Email'], ['chat', 'Chat'], ['walkin', 'Walk-in'], ['referral', 'Referral']];
const CATEGORY = { lab: 'Blood tests · sample collection', xray: 'Portable X-ray', ecg: 'ECG at home', visit: 'Visit charges', nursing: 'Nursing', physio: 'Physiotherapy',
  beds: 'Hospital beds', eldercare: 'Elder care', homecare: 'Other home healthcare', equipment: 'Equipment', icu: 'ICU setup', consumables: 'Consumables',
  caretaker_attendant: 'Caretaker / Attendant', ambulance: 'Ambulance', other: 'Other' };
const NURSING_SHIFTS = [['day', 'Day Shift'], ['night', 'Night Shift']];
const SHIFTS = [['day', 'Day (12h)'], ['night', 'Night (12h)'], ['24h', '24-hour']];
const VISIT_TIME_SLOTS = ['06:00', '07:00', '08:00', '09:00', '10:00', '11:00', '12:00', '13:00', '14:00', '15:00', '16:00', '17:00', '18:00', '19:00', '20:00', '21:00', '22:00'];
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
const isManpowerCat = (cat) => {
  if (!cat) return false;
  const c = String(cat).trim().toLowerCase().replace(/[\s_-]+/g, '');
  return MANPOWER_CATEGORIES.some((m) => m.replace(/[\s_-]+/g, '') === c)
    || c.includes('elder')
    || c.includes('caretaker')
    || c.includes('attendant')
    || c.includes('nurs')
    || c.includes('physio')
    || c.includes('homecare');
};
const MANPOWER_PICK_CATS = new Set(['nursing', 'eldercare', 'caretaker_attendant', 'caretaker', 'attendant']);
const isManpowerPick = (s) => Boolean(s && MANPOWER_PICK_CATS.has(String(s.category || '').trim().toLowerCase()));
const SHIFT_CATS = new Set(['nursing', 'caretaker_attendant', 'caretaker', 'attendant', 'eldercare', 'homecare']);
const isManpowerShift = (s) => Boolean(s && SHIFT_CATS.has(String(s.category || '').trim().toLowerCase().replace(/[\s_-]+/g, '')));
const isShiftService = (s) => Boolean(s && (s.category === 'nursing' || unitKey(s.unit) === 'shift' || isManpowerShift(s)));
const isEquipment = (s) => Boolean(s && s.category !== 'consumables' && PRODUCT_CATEGORIES.includes(s.category));
const needsPeriod = (s) => Boolean(s && s.category !== 'consumables' && (isEquipment(s) || isTimed(s)));
const clampInt = (v, min, max) => Math.max(min, Math.min(max, Math.trunc(Number(v) || min)));
const addDays = (day, days) => {
  if (!isDay(day) || !days || Number(days) < 1) return '';
  const d = new Date(day + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + (Number(days) - 1));
  return d.toISOString().slice(0, 10);
};

const PATIENT_KEYS = ['full_name', 'age', 'gender', 'mobile'];
const FALLBACK_CONSENT = 'This call is recorded for quality and your records. May we record and use these details to arrange your service?';

const empty = (v) => v == null || v === '' || (Array.isArray(v) && v.length === 0);
const greetingTime = () => {
  const h = Number(new Date().toLocaleString('en-IN', { hour: 'numeric', hour12: false, timeZone: 'Asia/Kolkata' }));
  return h < 12 ? 'morning' : h < 17 ? 'afternoon' : 'evening';
};
// "+919820012345" from what the agent typed
const normMobile = (s) => {
  const d = String(s || '').replace(/\D/g, '');
  if (d.length === 10) return '+91' + d;
  if (d.length === 12 && d.startsWith('91')) return '+' + d;
  if (d.length === 11 && d.startsWith('0')) return '+91' + d.slice(1);
  return null;
};
// masked numbers keep the first 5 and last 3 characters (mask_mobile in 0002_logic.sql)
const matchesMask = (typed, masked) => {
  const n = normMobile(typed);
  if (!n || !masked) return false;
  if (!/X/.test(masked)) return n === masked;
  return n.slice(0, 5) === masked.slice(0, 5) && n.slice(-3) === masked.slice(-3);
};
// "tomorrow 08:00" → datetime-local value in IST
function parsePreferred(s) {
  if (!s) return '';
  const m = String(s).toLowerCase().match(/(today|tomorrow)?\s*(\d{1,2})[:.](\d{2})/);
  if (!m) return '';
  const day = istDateStr(m[1] === 'tomorrow' ? 1 : 0);
  return `${day}T${m[2].padStart(2, '0')}:${m[3]}`;
}

class ServicesBoundary extends Component {
  constructor(props) {
    super(props);
    this.state = { error: null };
  }
  static getDerivedStateFromError(error) { return { error }; }
  componentDidCatch(error) { console.error('Services section failed', error); }
  componentDidUpdate(previousProps) {
    if (previousProps.resetKey !== this.props.resetKey && this.state.error) this.setState({ error: null });
  }
  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div className="panel-body col gap-8" role="alert">
        <strong>Services could not be displayed</strong>
        <div className="small muted">Your other enquiry details are still here. Clear the selected products to continue.</div>
        <Button size="sm" kind="outline" onClick={this.props.onReset}>Clear selected products</Button>
      </div>
    );
  }
}

export default function Console() {
  const nav = useNavigate();
  const toast = useToast();
  const now = useNow(30000);
  const { profile, workspace, can } = useAuth();
  const doDial = useDial();
  const { active, calls: liveCalls } = useCalls();
  const [sp, setSp] = useSearchParams();
  const callParam = sp.get('call');
  const linkedId = callParam || active?.id || null;
  const isAgent = profile.role === 'agent';

  // ---------- form state
  const [f, setF] = useState(BLANK);

  // ---------- data
  const call = useLoad(() => (linkedId ? q(db.from('v_calls').select('*').eq('id', linkedId).maybeSingle()) : Promise.resolve(null)), [linkedId], ['calls']);
  const c = call.data || liveCalls.find((row) => row.id === linkedId) || null;
  const mobileLookup = normMobile(f.mobile) || (f.caller_relation === 'self' ? normMobile(f.caller_mobile) : '');
  const known = useLoad(async () => {
    let patId = c?.patient_id;
    if (!patId && mobileLookup && mobileLookup.length >= 10) {
      const match = await q(db.from('patients').select('id').eq('mobile', mobileLookup).maybeSingle());
      if (match?.id) patId = match.id;
    }
    if (patId) {
      return q(db.from('v_patients').select('id,full_name,age,gender,mobile,email,address,landmark,locality,pincode,zone_name,case_count,last_case_at,consent_verbal_at').eq('id', patId).maybeSingle());
    }
    return null;
  }, [c?.patient_id, mobileLookup]);
  const services = useLoad(() => q(db.from('services').select('id,code,name,category,price,tat_hours,unit').is('active', true).order('category').order('name')), []);
  const vendorOffers = useLoad(() => q(db.from('vendor_offers').select('id,service_id,provider_id,price,unit,variant,status,effective_from,effective_to').eq('status', 'active')), [], ['vendor_offers']);
  const providers = useLoad(() => q(db.from('providers').select('id,code,name,categories').is('active', true)), []);
  const providerFor = (cat) => (providers.data || []).find((p) => (p.categories || []).includes(cat))?.name;
  const branches = workspace?.settings?.branches || [];
  const scripts = useLoad(() => q(db.from('templates').select('id,code,title,body,version').eq('kind', 'script').eq('status', 'approved').order('code')), []);
  const queue = useLoad(() => q(db.from('v_cases').select('id,case_no,patient_name,stage,priority,next_sla_due,next_sla_key,service_names,created_at')
    .eq('owner_id', profile.id).not('stage', 'in', '(closed,cancelled)').order('next_sla_due', { ascending: true }).limit(12)), [], ['cases']);
  const callbacks = useLoad(() => q(db.from('v_callbacks').select('id,number,patient_name,reason,due_at,status,attempts,created_at')
    .in('status', ['pending', 'in_progress']).order('due_at', { ascending: true }).limit(5)), [], ['callbacks', 'calls']);
  const hospitalLocations = useLoad(() => q(db.from('hospital_locations').select('id,branch,building,floor,ward,security_email').eq('active', true).order('branch').order('sort_order')), [], ['hospital_locations']);
  const stats = useLoad(async () => {
    const [from, to] = istDayRange(0);
    const weekAgo = new Date(Date.now() - 7 * 86400e3).toISOString();
    const [calls, qa] = await Promise.all([
      q(db.from('v_calls').select('id,status,talk_seconds,ring_seconds').eq('agent_id', profile.id).gte('started_at', from).lt('started_at', to)),
      q(db.from('qa_reviews').select('total_pct').eq('agent_id', profile.id).gte('created_at', weekAgo)),
    ]);
    const talked = calls.filter((x) => x.talk_seconds > 0);
    const scored = qa.filter((x) => x.total_pct != null);
    return {
      calls: calls.length,
      answered: calls.filter((x) => ['answered', 'completed'].includes(x.status)).length,
      avgTalk: talked.length ? talked.reduce((a, x) => a + x.talk_seconds, 0) / talked.length : null,
      qa: scored.length ? scored.reduce((a, x) => a + Number(x.total_pct), 0) / scored.length : null,
      qaN: scored.length,
    };
  }, [], ['calls']);

  // (after the form state: it reads f) the IVR department of the call names the branch (Press 1 Khar, 2 Mahim): pre-select it only when hospital is chosen
  useEffect(() => {
    if (f.service_location !== 'hospital') return;
    const d = (c?.department || '').toLowerCase();
    const b = branches.find((x) => d && d.includes(x.toLowerCase()));
    if (b) setF((x) => (x.branch ? x : { ...x, branch: b }));
  }, [c?.id, c?.department, f.service_location, branches]);
  const [aiKeys, setAiKeys] = useState({});
  const [mode, setMode] = useState('known'); // known patient on file vs a different patient for this caller
  const [serviceCategory, setServiceCategory] = useState('');
  const [servicePick, setServicePick] = useState('');
  const [pickStaffCount, setPickStaffCount] = useState(1);
  const [pickDays, setPickDays] = useState(null); // service days for the product being picked; null = the default below // known patient on file vs a different patient for this caller
  const [quick, setQuick] = useState(''); // quick search: condition ("accident") or product word ("oxygen")
  const [scriptTab, setScriptTab] = useState(null);
  const [run, busy] = useAction();
  const firstRef = useRef(null);
  const quickRef = useRef(null);
  const formRef = useRef(null);
  const submittingRef = useRef(false);
  const [submitting, setSubmitting] = useState(false);
  const [additionalInfoOpen, setAdditionalInfoOpen] = useState(false);

  const useKnown = !!known.data && mode === 'known';

  const switchServiceLocation = (loc) => {
    setF((x) => {
      if (loc === 'home') {
        return {
          ...x,
          service_location: 'home',
          branch: '',
          hospital_location_id: null,
          hospital_building: '',
          hospital_floor: '',
          hospital_ward: '',
          hospital_room: '',
          hospital_bed: '',
        };
      }
      const d = (c?.department || '').toLowerCase();
      const preBranch = branches.find((b) => d && d.includes(b.toLowerCase())) || x.branch || '';
      return {
        ...x,
        service_location: 'hospital',
        branch: preBranch,
      };
    });
  };

  // Picking the branch clears the typed hospital location, so the coordinator enters it for the chosen branch.
  const handleBranchChange = (b) => {
    setF((x) => ({
      ...x,
      branch: b,
      hospital_location_id: null,
      hospital_building: '',
      hospital_floor: '',
      hospital_ward: '',
    }));
  };
  // building / floor / ward / room / bed are typed by the coordinator, so they never link to a hospital_locations row.
  const setHospital = (k) => (e) => setF((x) => ({ ...x, [k]: e.target.value, hospital_location_id: null }));
  const set = (k) => (e) => {
    const v = e?.target ? (e.target.type === 'checkbox' ? e.target.checked : e.target.value) : e;
    setF((x) => ({
      ...x,
      [k]: v,
      ...(k === 'source_channel' && v !== 'referral' ? { referral_subtype: '' } : {}),
      ...(k === 'caller_relation' && v !== 'other' ? { caller_relation_other: '' } : {}),
      ...(k === 'caller_relation' ? {
        // Only copy caller_name to full_name when relation is "self"
        full_name: v === 'self' ? (x.caller_name || x.full_name) : x.full_name,
        mobile: x.caller_mobile || x.mobile,
        decision_maker_name: x.decision_maker_name || x.caller_name || x.full_name,
        decision_maker_relation: x.decision_maker_relation || x.caller_relation,
        decision_maker_mobile: x.decision_maker_mobile || x.caller_mobile || x.mobile,
      } : {}),
      ...(k === 'caller_name' ? {
        // Only copy caller_name to full_name when relation is "self"
        full_name: x.caller_relation === 'self' ? v : x.full_name,
      } : {}),
      ...(k === 'caller_mobile' ? {
        mobile: v,
      } : {}),
    }));
    setAiKeys((a) => (a[k] ? { ...a, [k]: false } : a));
  };
  const cls = (k) => (aiKeys[k] ? 'ai-filled' : '');

  // fresh form per call
  useEffect(() => { setF(BLANK); setAiKeys({}); setMode('known'); setServiceCategory(''); setServicePick(''); setPickStaffCount(1); setPickDays(null); setQuick(''); setAdditionalInfoOpen(false); }, [linkedId]);
  // visit address defaults to the address on file
  useEffect(() => {
    const p = known.data;
    if (!p) return;
    setF((x) => ({ ...x, address: x.address || p.address || '', landmark: x.landmark || p.landmark || '', locality: x.locality || p.locality || '', pincode: x.pincode || p.pincode || '' }));
  }, [known.data?.id]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (sp.get('new') === '1') { formRef.current?.scrollIntoView({ block: 'start' }); setTimeout(() => firstRef.current?.focus(), 50); }
  }, [sp]);
  useEffect(() => { if (!scriptTab && scripts.data?.length) setScriptTab(scripts.data[0].code); }, [scripts.data, scriptTab]);

  const svcById = useMemo(() => Object.fromEntries((services.data || []).map((s) => [s.id, s])), [services.data]);
  const todayStr = istDateStr(0);
  const activeOffers = useMemo(() => {
    return (vendorOffers.data || []).filter((o) => o.status === 'active' && o.effective_from <= todayStr && (!o.effective_to || o.effective_to > todayStr));
  }, [vendorOffers.data, todayStr]);

  const offersBySvc = useMemo(() => {
    const map = {};
    activeOffers.forEach((o) => {
      (map[o.service_id] = map[o.service_id] || []).push(o);
    });
    return map;
  }, [activeOffers]);

  const serviceRateText = (s) => {
    if (!s) return '';
    const sOffers = offersBySvc[s.id];
    if (sOffers && sOffers.length > 0) {
      const prices = sOffers.map((o) => Number(o.price));
      const minP = Math.min(...prices);
      const maxP = Math.max(...prices);
      const u = sOffers[0].unit || s.unit || 'unit';
      const uText = u && u !== 'unit' ? ` per ${u}` : '';
      const nVendors = new Set(sOffers.map((o) => o.provider_id)).size;
      const vText = ` · ${nVendors} vendor${nVendors === 1 ? '' : 's'}`;
      if (minP === maxP) {
        return `Rate ${inr(minP)}${uText}${vText}`;
      }
      return `Rate ${inr(minP)} to ${inr(maxP)}${uText}${vText}`;
    }
    return Number(s.price) > 0 ? `Rate ${inr(s.price)}${s.unit && s.unit !== 'unit' ? ` per ${s.unit}` : ''}` : 'Rate after assessment';
  };
  const svcGroups = useMemo(() => {
    return SERVICE_GROUPS.map(([key, label]) => [key, label, (services.data || []).filter((s) => serviceGroup(s) === key)]);
  }, [services.data]);
  const availableServices = svcGroups.find(([key]) => key === serviceCategory)?.[2] || [];
  // Default: the requested start-to-end span when both dates are filled, else 7 days.
  const defaultDays = daySpan(f.requested_service_start_on, f.requested_service_end_on) || 7;
  const toBaseItems = (x) => {
    if (!x || typeof x !== 'object') return [];
    if (Array.isArray(x.items) && x.items.length > 0) {
      return x.items.filter((it) => it && typeof it === 'object' && it.service_id);
    }
    const ids = Array.isArray(x.service_ids) ? x.service_ids : [];
    return ids.map((id) => {
      const s = svcById?.[id];
      return {
        entry_id: id,
        service_id: id,
        shift: isShiftService(s) ? (x.nursing_shift || '') : '',
        staff_count: 1,
        period_days: needsPeriod(s) ? (x.service_days?.[id] ?? defaultDays) : null,
        qty: 1,
      };
    });
  };
  const selectedItems = toBaseItems(f);
  const selectedServices = Array.isArray(selectedItems) ? selectedItems.map((it) => svcById?.[it?.service_id]).filter(Boolean) : [];
  const hasShiftSvc = selectedServices.some(isShiftService);
  const hasNursing = selectedServices.some((s) => s.category === 'nursing');
  const nursingShiftLabel = SHIFTS.find(([value]) => value === f.nursing_shift)?.[1];
  const daysOf = (id) => f.service_days?.[id] ?? defaultDays;
  const setDays = (id, v) => setF((x) => ({ ...x, service_days: { ...(x.service_days ?? {}), [id]: v } }));
  const pickedSvc = svcById[servicePick] || null;
  const isPickedManpower = isManpowerPick(pickedSvc);
  const pickedNeedsShift = isShiftService(pickedSvc);
  const shiftReady = !pickedNeedsShift || Boolean(nursingShiftLabel);
  const showManpowerNurses = isPickedManpower && shiftReady;
  const showQuantity = Boolean(pickedSvc && (isEquipment(pickedSvc) || !needsPeriod(pickedSvc)));
  const showDaysPicker = Boolean(needsPeriod(pickedSvc) && (!isPickedManpower || shiftReady));
  const hasManpower = serviceCategory === 'manpower'
    || isManpowerCat(pickedSvc?.category)
    || isTimed(pickedSvc)
    || selectedServices.some((svc) => isManpowerCat(svc.category) || isTimed(svc));

  const handleEndChange = (e) => {
    const val = e.target.value;
    setF((x) => {
      const next = { ...x, requested_service_end_on: val };
      if (x.requested_service_start_on && val && isDay(x.requested_service_start_on) && isDay(val)) {
        const span = daySpan(x.requested_service_start_on, val);
        if (span) setPickDays(span);
      }
      return next;
    });
  };

  const handleDaysPick = (v) => {
    setPickDays(v);
    if (f.requested_service_start_on && isDay(f.requested_service_start_on) && validDays(v)) {
      setF((x) => ({ ...x, requested_service_end_on: addDays(f.requested_service_start_on, v) }));
    }
  };
  const timedSelected = selectedServices.filter(isTimed);
  const hasTimed = timedSelected.length > 0
    || selectedServices.some((svc) => isManpowerCat(svc.category) || isTimed(svc))
    || Boolean(f.requested_service_start_on || f.requested_service_end_on);
  const badItems = selectedItems.filter((it) => needsPeriod(svcById[it.service_id]) && !validDays(it.period_days ?? daysOf(it.service_id)));
  const appendItem = (id, { shift = '', staffCount = 1, days = null, qty = 1, dutyLocation = '', pickupHospitalLocationId = '', pickupWard = '', pickupRoom = '', pickupBed = '', dischargeAt = '' } = {}) => {
    const newItem = buildEnquiryItem(svcById?.[id], {
      entryId: `${id}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      shift,
      staffCount,
      days,
      qty,
      dutyLocation,
      pickupHospitalLocationId,
      pickupWard,
      pickupRoom,
      pickupBed,
      dischargeAt,
    });
    if (!newItem) {
      toast.error('The selected rate-card product is incomplete. Refresh the rate card and try again.');
      return false;
    }
    setF((x) => {
      const nextItems = [...toBaseItems(x), newItem];
      return {
        ...x,
        items: nextItems,
        service_ids: nextItems.map((i) => i.service_id),
        service_days: { ...(x.service_days ?? {}), ...(days ? { [id]: days } : {}) },
      };
    });
    return true;
  };
  const addSvc = () => {
    if (!servicePick) return;
    const s = svcById[servicePick];
    if (isShiftService(s) && !nursingShiftLabel) return;
    const days = needsPeriod(s) ? clampInt(pickDays ?? defaultDays, 1, 365) : null;
    const staffCount = isEquipment(s) ? clampInt(pickStaffCount, 1, 20) : needsPeriod(s) && isManpowerPick(s) ? clampInt(pickStaffCount, 1, 10) : 1;
    if (!appendItem(servicePick, {
      shift: isShiftService(s) ? f.nursing_shift : '',
      staffCount,
      days,
      qty: !needsPeriod(s) ? clampInt(pickStaffCount, 1, 100) : 1,
    })) return;
    setServicePick(''); setPickDays(null); setPickStaffCount(1);
  };
  const quickFound = useMemo(() => searchProducts(quick, services.data || [], (cat) => CATEGORY[cat] || cat), [quick, services.data]);
  const quickResults = quickFound?.results ?? [];
  const quickNeeds = quickFound?.needs ?? [];
  // from the quick search: added straight away, then the search clears for the next need; a Nursing product asks for its shift below before the enquiry can be saved
  const addById = (id) => {
    const s = svcById[id];
    if (!appendItem(id, {
      shift: isShiftService(s) ? 'day' : '',
      staffCount: 1,
      days: needsPeriod(s) ? 30 : null,
    })) return;
    setQuick('');
    quickRef.current?.focus();
  };
  // from the AI care advisor: added and marked as AI-filled, without moving the agent away from the suggestions
  const addFromAdvisor = (id) => {
    const s = svcById[id];
    if (!appendItem(id, {
      shift: isShiftService(s) ? 'day' : '',
      staffCount: 1,
      days: needsPeriod(s) ? 30 : null,
    })) return;
    setAiKeys((a) => ({ ...a, service_ids: true }));
  };
  const updateItemCount = (entryId, count) => {
    setF((x) => ({
      ...x,
      items: toBaseItems(x).map((it) => {
        if (it.entry_id !== entryId) return it;
        const s = svcById[it.service_id];
        if (!needsPeriod(s)) return { ...it, qty: clampInt(count, 1, 100) };
        return { ...it, staff_count: clampInt(count, 1, isEquipment(s) ? 20 : 10) };
      }),
    }));
  };
  const updateItemDays = (entryId, days) => {
    const nextDays = clampInt(days, 1, 365);
    setF((x) => {
      const base = toBaseItems(x);
      const hit = base.find((it) => it.entry_id === entryId);
      return {
        ...x,
        items: base.map((it) => it.entry_id === entryId ? { ...it, period_days: nextDays } : it),
        service_days: hit ? { ...x.service_days, [hit.service_id]: nextDays } : x.service_days,
      };
    });
  };
  const updateItemVisitTime = (entryId, time) => {
    setF((x) => ({
      ...x,
      items: toBaseItems(x).map((it) => it.entry_id === entryId ? { ...it, visit_time: time || null } : it),
    }));
  };
  const updateItemDutyLocation = (entryId, location) => setF((x) => ({
    ...x,
    items: toBaseItems(x).map((it) => {
      if (it.entry_id !== entryId) return it;
      return {
        ...it,
        duty_location: location,
        ...(location === 'home' ? {
          pickup_hospital_location_id: '',
          pickup_ward: '',
          pickup_room: '',
          pickup_bed: '',
          discharge_at: '',
        } : {}),
      };
    }),
  }));
  const updateItemPickupHospital = (entryId, id) => setF((x) => ({
    ...x,
    items: toBaseItems(x).map((it) => it.entry_id === entryId ? { ...it, pickup_hospital_location_id: id || null } : it),
  }));
  const updateItemPickupWard = (entryId, v) => setF((x) => ({
    ...x,
    items: toBaseItems(x).map((it) => it.entry_id === entryId ? { ...it, pickup_ward: v } : it),
  }));
  const updateItemPickupRoom = (entryId, v) => setF((x) => ({
    ...x,
    items: toBaseItems(x).map((it) => it.entry_id === entryId ? { ...it, pickup_room: v } : it),
  }));
  const updateItemPickupBed = (entryId, v) => setF((x) => ({
    ...x,
    items: toBaseItems(x).map((it) => it.entry_id === entryId ? { ...it, pickup_bed: v } : it),
  }));
  const updateItemDischargeAt = (entryId, v) => setF((x) => ({
    ...x,
    items: toBaseItems(x).map((it) => it.entry_id === entryId ? { ...it, discharge_at: v || null } : it),
  }));
  const removeSvc = (idOrEntryId) => setF((x) => {
    const nextItems = toBaseItems(x).filter((i) => i.entry_id !== idOrEntryId && i.service_id !== idOrEntryId);
    const ids = nextItems.map((i) => i.service_id);
    return {
      ...x,
      items: nextItems,
      service_ids: ids,
      nursing_shift: ids.some((i) => isShiftService(svcById[i])) ? x.nursing_shift : '',
    };
  });

  const splitItem = (entryId) => setF((x) => {
    if (!x || typeof x !== 'object') return x;
    const base = toBaseItems(x);
    if (!Array.isArray(base)) return x;
    const idx = base.findIndex((it) => it && it.entry_id === entryId);
    if (idx === -1) return x;
    const item = base[idx];
    if (!item) return x;
    const s = svcById?.[item.service_id];
    if (!s || (!isManpowerPick(s) && !isShiftService(s))) return x;
    const staff = Number(item.staff_count) || 1;
    if (staff < 2) return x;
    const dayStaff = Math.ceil(staff / 2);
    const nightStaff = Math.floor(staff / 2);
    const groupId = `split-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const defaultDuty = item.duty_location || (f.service_location === 'hospital' ? 'hospital' : 'home');
    const dayItem = {
      ...item,
      entry_id: `${item.service_id}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      shift: 'day',
      staff_count: dayStaff,
      split_group: groupId,
      duty_location: defaultDuty,
      ...(defaultDuty === 'home' ? {
        pickup_hospital_location_id: '',
        pickup_ward: '',
        pickup_room: '',
        pickup_bed: '',
        discharge_at: '',
      } : {}),
    };
    const nightItem = {
      ...item,
      entry_id: `${item.service_id}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      shift: 'night',
      staff_count: nightStaff,
      split_group: groupId,
      duty_location: defaultDuty,
      ...(defaultDuty === 'home' ? {
        pickup_hospital_location_id: '',
        pickup_ward: '',
        pickup_room: '',
        pickup_bed: '',
        discharge_at: '',
      } : {}),
    };
    const nextItems = [
      ...base.slice(0, idx),
      dayItem,
      nightItem,
      ...base.slice(idx + 1),
    ];
    return {
      ...x,
      items: nextItems,
      service_ids: nextItems.map((i) => i?.service_id).filter(Boolean),
    };
  });

  const undoSplit = (entryId) => setF((x) => {
    if (!x || typeof x !== 'object') return x;
    const base = toBaseItems(x);
    if (!Array.isArray(base)) return x;
    const item = base.find((it) => it && it.entry_id === entryId);
    if (!item?.split_group) return x;
    const groupId = item.split_group;
    const pair = base.filter((it) => it && it.split_group === groupId);
    if (pair.length !== 2) return x;
    const dayItem = pair.find((it) => it.shift === 'day');
    const nightItem = pair.find((it) => it.shift === 'night');
    const dayDuty = dayItem?.duty_location || (f.service_location === 'hospital' ? 'hospital' : 'home');
    const nightDuty = nightItem?.duty_location || (f.service_location === 'hospital' ? 'hospital' : 'home');
    if (dayDuty !== nightDuty) {
      toast.error('Set both shifts to the same place before merging');
      return x;
    }
    const mergedStaff = (Number(dayItem?.staff_count) || 1) + (Number(nightItem?.staff_count) || 1);
    const mergedItem = {
      ...dayItem || nightItem,
      entry_id: `${(dayItem || nightItem).service_id}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      shift: x.nursing_shift || 'day',
      staff_count: mergedStaff,
      split_group: null,
      duty_location: dayDuty,
      ...(dayDuty === 'home' ? {
        pickup_hospital_location_id: '',
        pickup_ward: '',
        pickup_room: '',
        pickup_bed: '',
        discharge_at: '',
      } : {}),
    };
    const nextItems = base.filter((it) => !it || it.split_group !== groupId);
    const insertIdx = base.findIndex((it) => it && it.split_group === groupId);
    nextItems.splice(insertIdx >= 0 ? insertIdx : 0, 0, mergedItem);
    return {
      ...x,
      items: nextItems,
      service_ids: nextItems.map((i) => i?.service_id).filter(Boolean),
    };
  });

  const scriptVars = (body) => body
    .replaceAll('{{brand}}', workspace?.brand_name || 'Hinduja Home Care Services')
    .replaceAll('{{agent_name}}', (profile.full_name || '').split(' ')[0])
    .replaceAll('{{case_no}}', 'the case ID shown after you save')
    .replaceAll('{{greeting_time}}', greetingTime())
    .replaceAll('{{support_number}}', workspace?.support_number || '');
  const consentLine = useMemo(() => {
    const s01 = scripts.data?.find((s) => s.code === 'S-01');
    const m = s01?.body.match(/CONSENT:\s*"?([^"\n]+)"?/);
    return m ? m[1].trim() : FALLBACK_CONSENT;
  }, [scripts.data]);

  const [flagged, setFlagged] = useState(new Set());

  // what is still needed before this can be saved
  const req = {
    caller_relation: true,
    caller_relation_other: f.caller_relation === 'other',
    patient_name: !useKnown,
    patient_mobile: !useKnown && f.caller_relation === 'self' && !f.email.trim() && !c,
    service_location: true,
    home_address: false,
    hospital_branch: f.service_location === 'hospital',
    // hospital_mrn removed - HHNumber is now optional
    hospital_dm_name: f.service_location === 'hospital',
    hospital_dm_mobile: f.service_location === 'hospital',
    hospital_dm_relation_other: f.service_location === 'hospital' && f.caller_relation === 'self' && f.decision_maker_relation === 'other',
    services: !f.service_ids.length,
    nursing_shift: hasShiftSvc,
    service_days: timedSelected.length > 0 || isTimed(pickedSvc),
    referral_subtype: !c && f.source_channel === 'referral',
    consent: true,
  };

  const problems = [];
  if (req.patient_name && !f.full_name.trim()) problems.push({ key: 'full_name', label: 'patient name' });
  if (req.patient_mobile && !normMobile(f.mobile)) problems.push({ key: 'mobile', label: 'patient mobile' });
  else if (!useKnown && f.mobile && !normMobile(f.mobile)) problems.push({ key: 'mobile', label: 'valid 10-digit mobile' });
  if (req.caller_relation && !f.caller_relation) problems.push({ key: 'caller_relation', label: 'relation to patient' });
  if (req.caller_relation_other && !f.caller_relation_other?.trim()) problems.push({ key: 'caller_relation_other', label: 'specific relationship for Other' });
  if (req.service_location && !f.service_location) problems.push({ key: 'service_location', label: 'service location' });
  const kp = known.data;
  const effectiveHomeAddress = f.address.trim() || (useKnown ? (kp?.address || '') : '');
  if (req.home_address && !effectiveHomeAddress) problems.push({ key: 'address', label: 'home address' });
  if (f.pincode && !/^\d{6}$/.test(f.pincode)) problems.push({ key: 'pincode', label: '6-digit pincode' });
  if (req.hospital_branch && !f.branch) problems.push({ key: 'branch', label: 'hospital branch' });
  // HHNumber (mrn) is optional - no validation required
  // the family contact is the relative on the call unless the caller is the patient (same rule as submit)
  const dmFromCaller = f.caller_relation !== 'self';
  if (req.hospital_dm_name && !(dmFromCaller ? f.caller_name : f.decision_maker_name).trim()) {
    problems.push(dmFromCaller ? { key: 'caller_name', label: 'relative name' } : { key: 'decision_maker_name', label: 'family contact name' });
  }
  if (req.hospital_dm_mobile) {
    if (!dmFromCaller && !normMobile(f.decision_maker_mobile)) problems.push({ key: 'decision_maker_mobile', label: 'valid 10-digit family mobile' });
    else if (dmFromCaller && !f.caller_mobile) problems.push({ key: 'caller_mobile', label: 'relative mobile' });
  }
  if (req.hospital_dm_relation_other && !f.decision_maker_relation_other?.trim()) problems.push({ key: 'decision_maker_relation_other', label: 'specific relationship for Other' });
  if (req.services && !f.service_ids.length) problems.push({ key: 'service_ids', label: 'services' });
  if (req.nursing_shift && !nursingShiftLabel) problems.push({ key: 'nursing_shift', label: 'nursing shift' });
  if (badItems.length) problems.push({ key: 'items', label: `service days (1 to 365) for ${badItems.map((it) => svcById[it.service_id]?.name).filter(Boolean).join(', ')}` });
  (selectedItems ?? []).forEach((it) => {
    const s = svcById[it.service_id];
    if (!s) return;
    const isManpowerLine = isManpowerPick(s) || isShiftService(s);
    const quantityLine = isEquipment(s) || !needsPeriod(s);
    if (isManpowerLine && !quantityLine) {
      const rowDuty = it.duty_location || (f.service_location === 'hospital' ? 'hospital' : 'home');
      if (rowDuty === 'hospital' && !it.pickup_hospital_location_id) {
        const shiftLabel = it.shift === 'day' ? 'Day' : it.shift === 'night' ? 'Night' : it.shift ? it.shift : '';
        const labelSuffix = shiftLabel ? ` (${shiftLabel} shift)` : '';
        problems.push({ key: `pickup_hospital_${it.entry_id}`, label: `${s.name}${labelSuffix}: pickup hospital` });
      }
    }
  });
  if (f.caller_mobile && !normMobile(f.caller_mobile)) problems.push({ key: 'caller_mobile', label: 'valid caller mobile' });
  if (req.referral_subtype && !f.referral_subtype) problems.push({ key: 'referral_subtype', label: 'referring source' });
  const baseItems = toBaseItems(f);
  const hasEquipmentOrBeds = baseItems.some((it) => {
    const s = svcById[it.service_id];
    return s && (s.category === 'equipment' || s.category === 'beds');
  }) || f.service_ids.some((id) => {
    const s = svcById[id];
    return s && (s.category === 'equipment' || s.category === 'beds');
  });
  if (f.service_location !== 'hospital' && hasEquipmentOrBeds && !f.expected_discharge_on) {
    problems.push({ key: 'expected_discharge_on', label: 'expected discharge date (needed for equipment)' });
  }
  if (f.expected_discharge_on && !isDay(f.expected_discharge_on)) problems.push({ key: 'expected_discharge_on', label: 'valid expected discharge date' });
  if (hasManpower || f.requested_service_start_on || f.requested_service_end_on) {
    if (f.requested_service_start_on && !isDay(f.requested_service_start_on)) problems.push({ key: 'requested_service_start_on', label: 'valid service start date' });
    if (f.requested_service_end_on && !isDay(f.requested_service_end_on)) problems.push({ key: 'requested_service_end_on', label: 'valid service end date' });
    if (f.requested_service_start_on && f.requested_service_end_on && f.requested_service_end_on < f.requested_service_start_on) problems.push({ key: 'requested_service_end_on', label: 'service end date on or after start date' });
  }
  if (req.consent && !f.consent) problems.push({ key: 'consent', label: 'consent' });

  const problemKeys = useMemo(() => new Set(problems.map(p => p.key)), [problems]);
  const activeErrors = useMemo(() => {
    const errs = {};
    for (const k of flagged) {
      if (problemKeys.has(k)) errs[k] = true;
    }
    return errs;
  }, [flagged, problemKeys]);

  useEffect(() => {
    setFlagged(prev => {
      const next = new Set([...prev].filter(k => problemKeys.has(k)));
      return next.size === prev.size ? prev : next;
    });
  }, [problemKeys]);

  const scrollToField = (key) => {
    if (key === 'additional_info') setAdditionalInfoOpen(true);
    if (['branch', 'mrn', 'decision_maker_name', 'decision_maker_mobile', 'decision_maker_relation_other', 'hospital_location_id'].includes(key) && f.service_location !== 'hospital') {
      setF(prev => ({ ...prev, service_location: 'hospital' }));
    }
    requestAnimationFrame(() => {
      const el = document.querySelector(`[data-field="${key}"]`);
      if (el) {
        el.scrollIntoView({ behavior: 'smooth', block: 'center' });
        const input = el.querySelector('input, select, textarea') || el;
        input.focus?.({ preventScroll: true });
        el.classList.add('field-pulse');
        setTimeout(() => el.classList.remove('field-pulse'), 1500);
      }
    });
  };

  const submit = async (e) => {
    e?.preventDefault();
    if (submittingRef.current || submitting || busy) return;
    if (problems.length) {
      toast.error(`Still needed: ${problems.map(p => p.label).join(', ')}`);
      setFlagged(new Set(problems.map(p => p.key)));
      scrollToField(problems[0].key);
      return;
    }
    submittingRef.current = true;
    setSubmitting(true);
    const effectiveAddress = f.address.trim() || (useKnown ? (kp?.address || '') : '');
    const effectiveLandmark = f.landmark.trim() || (useKnown ? (kp?.landmark || '') : '');
    const effectiveLocality = f.locality.trim() || (useKnown ? (kp?.locality || '') : '');
    const effectivePincode = f.pincode.trim() || (useKnown ? (kp?.pincode || '') : '');
    
    // Use caller details as family contact when caller is not the patient (self)
    const dmName = f.caller_relation === 'self' ? (f.decision_maker_name.trim() || null) : (f.caller_name.trim() || null);
    const dmRelation = f.caller_relation === 'self' ? (f.decision_maker_relation || null) : (f.caller_relation || null);
    const dmRelationOther = f.caller_relation === 'self' ? (f.decision_maker_relation === 'other' ? f.decision_maker_relation_other.trim() : null) : (f.caller_relation === 'other' ? f.caller_relation_other.trim() : null);
    const dmMobile = f.caller_relation === 'self' ? (normMobile(f.decision_maker_mobile) || null) : (normMobile(f.caller_mobile) || null);

    const patient = useKnown
      ? {
        // the patient on file is referenced by id, so agents never handle the full number
        patient_id: kp.id,
        address: effectiveAddress, landmark: effectiveLandmark, locality: effectiveLocality, pincode: effectivePincode,
      }
      : {
        full_name: f.full_name.trim(), age: f.age, gender: f.gender, mobile: normMobile(f.mobile) || '', email: f.email.trim(),
        address: effectiveAddress, landmark: effectiveLandmark, locality: effectiveLocality, pincode: effectivePincode,
        mrn: f.mrn.trim() || null,
      };
    try {
      const out = await run(() => rpc('create_enquiry', {
        p: {
          patient,
          service_location: f.service_location || 'home',
          hospital_location_id: f.service_location === 'hospital' ? (f.hospital_location_id || null) : null,
          hospital_building: f.service_location === 'hospital' ? (f.hospital_building || null) : null,
          hospital_floor: f.service_location === 'hospital' ? (f.hospital_floor || null) : null,
          hospital_ward: f.service_location === 'hospital' ? (f.hospital_ward || null) : null,
          hospital_room: f.service_location === 'hospital' ? (f.hospital_room || null) : null,
          hospital_bed: f.service_location === 'hospital' ? (f.hospital_bed || null) : null,
          caller_name: f.caller_name, caller_relation: f.caller_relation, caller_relation_other: f.caller_relation === 'other' ? f.caller_relation_other.trim() : null, caller_mobile: normMobile(f.caller_mobile) || '',
          source_channel: c ? 'phone' : f.source_channel,
          referral_subtype: !c && f.source_channel === 'referral' ? (f.referral_subtype || null) : null,
          clinical_notes: f.clinical_notes, branch: f.service_location === 'hospital' ? (f.branch || null) : null, additional_info: [f.additional_info.trim(), hasShiftSvc && nursingShiftLabel ? `Nursing shift: ${nursingShiftLabel}` : ''].filter(Boolean).join('\n') || null,
          preferred_slot: fromLocalInput(f.preferred_slot),
          expected_discharge_on: f.expected_discharge_on || null, requested_service_start_on: f.requested_service_start_on || null, requested_service_end_on: f.requested_service_end_on || null,
          consent: !!f.consent, call_id: c?.id || null, service_ids: f.service_ids,
          service_days: Object.fromEntries((selectedItems ?? []).filter((it) => needsPeriod(svcById[it.service_id])).map((it) => [it.service_id, Number(it.period_days ?? daysOf(it.service_id))])),
          // Ward request fields
          decision_maker_name: dmName,
          decision_maker_relation: dmRelation,
          decision_maker_relation_other: dmRelationOther,
          decision_maker_mobile: dmMobile,
          priority: 'urgent',
          items: (selectedItems ?? []).map((it) => ({
            service_id: it.service_id,
            shift: it.shift || null,
            staff_count: it.staff_count || 1,
            period_days: it.period_days || null,
            qty: it.qty || 1,
            visit_time: it.visit_time || null,
            duty_location: it.duty_location || null,
            pickup_hospital_location_id: it.pickup_hospital_location_id || null,
            pickup_ward: it.pickup_ward || null,
            pickup_room: it.pickup_room || null,
            pickup_bed: it.pickup_bed || null,
            discharge_at: it.discharge_at || null,
          })),
        },
      }));
      if (out?.case_id) {
        toast.ok(out.coordinator_name
          ? `Case ${out.case_no} created · Forwarded to ${out.coordinator_name}`
          : `Case ${out.case_no} created · No coordinator available`);
        nav(`/cases/${out.case_id}`);
        setF(BLANK); setAiKeys({});
        setServiceCategory(''); setServicePick(''); setPickStaffCount(1); setPickDays(null); setQuick('');
      } else {
        submittingRef.current = false;
        setSubmitting(false);
      }
    } catch (err) {
      submittingRef.current = false;
      setSubmitting(false);
      throw err;
    }
  };


  const validMobile = normMobile(f.mobile);
  const validCallerMobile = normMobile(f.caller_mobile);

  const isCoordinator = profile?.role === 'coordinator';

  const dialMobile = (targetNumber, label = 'patient') => {
    const num = targetNumber;
    if (!num) return;
    run(async () => {
      const r = await doDial({ number: num }, num);
      if (r?.mobile) toast('Opening your phone dialer');
    }, `Dialling ${label} · your phone rings first`);
  };

  const openWhatsApp = (targetNumber, message = '') => {
    const num = targetNumber;
    if (!num) return;
    const cleanNum = String(num).replace(/\D/g, '');
    const fullNum = cleanNum.length === 10 ? '91' + cleanNum : cleanNum;
    const url = `https://wa.me/${fullNum}${message ? `?text=${encodeURIComponent(message)}` : ''}`;
    if (isCoordinator) {
      window.location.href = url;
      toast('Opening WhatsApp');
    } else {
      // For non-coordinators, use integrated WhatsApp
      run(async () => {
        await sendWhatsAppChat({ number: num, message: message || undefined });
      }, 'Opening WhatsApp chat');
    }
  };

  const liveIsLinked = active && active.id === c?.id;

  return (
    <>
      <PageHead title="Agent console" sub={<>{workspace?.name || 'Hinduja Home Care Services'} · ECG, X-ray and blood tests by SecondMedic; nursing, physiotherapy, beds and elder care by Book My Medicare</>}>
        {(callParam || f !== BLANK) && <Button size="sm" icon="refresh" onClick={() => { setF(BLANK); setAiKeys({}); setExtracted(null); setServiceCategory(''); setServicePick(''); setPickStaffCount(1); setPickDays(null); if (callParam) setSp({}); }}>Clear form</Button>}
      </PageHead>

      {active && <div className="mb-12"><LiveCallBar call={active} /></div>}

      <div className="kpis mb-16">
        <Kpi label="My calls today" value={stats.data && num(stats.data.calls)} detail={stats.data && `${stats.data.answered} answered`} to="/calls" />
        <Kpi label="Avg talk time" value={stats.data && dur(stats.data.avgTalk)} detail="answered calls today" />
        <Kpi label="My QA score" value={stats.data && pct(stats.data.qa)} detail={stats.data && `${stats.data.qaN} review${stats.data.qaN === 1 ? '' : 's'} · 7 days`} tone={stats.data?.qa != null ? (stats.data.qa < 75 ? 'warn' : 'ok') : ''} />
        <Kpi label="My open cases" value={queue.data && num(queue.data.length)} detail={queue.data && `${queue.data.filter((x) => x.next_sla_due && new Date(x.next_sla_due) < now).length} past SLA`} to="/cases" />
        <Kpi label="Callbacks waiting" value={callbacks.data && num(callbacks.data.length)} detail={callbacks.data && `${callbacks.data.filter((x) => new Date(x.due_at) < now).length} overdue`} tone={callbacks.data?.some((x) => new Date(x.due_at) < now) ? 'danger' : ''} to="/callbacks" />
      </div>

      <div className="grid g-main-side">
        <div className="col gap-12">
          {/* linked call strip */}
          {linkedId && (call.loading ? <Skeleton height={44} /> : c ? (
            <div className="panel console-link">
              <Icon name={c.direction === 'inbound' ? 'callin' : 'callout'} />
              <div className="grow">
                <div><span className="mono">{c.customer_number}</span> · {c.patient_name || 'New caller'} · {time(c.started_at)}</div>
                <div className="tiny muted">Linked call · {c.status}{c.talk_seconds ? ` · talk ${dur(c.talk_seconds)}` : ''}{liveIsLinked ? ' · live' : ''} · the enquiry will be attached to this call and its recording</div>
              </div>
              {c.case_no && <Button size="sm" icon="folder" onClick={() => nav(`/cases/${c.case_id}`)}>{c.case_no}</Button>}
              {callParam && <Button size="sm" kind="ghost" onClick={() => setSp({})}>Unlink</Button>}
            </div>
          ) : <div className="badge warn">This call is not visible to you</div>)}
          {c?.case_id && <div className="badge info" style={{ height: 'auto', padding: '6px 10px', whiteSpace: 'normal' }}>This call already has case {c.case_no}. Saving below creates a second case for the same call, only do that for a different patient.</div>}

          {/* enquiry form */}
          <form ref={formRef} onSubmit={submit} className="col gap-12">
            <Panel
              title="New enquiry"
              sub={
                <>
                  <div>{c ? 'Linked to the call above · case ID is generated on save' : 'Case ID is generated on save'}</div>
                  <div className="tiny muted mt-2"><span className="req">*</span> required</div>
                </>
              }
            >
              <div className="col gap-16">
                <section>
                  <div className="section-title mb-8">{f.caller_relation === 'self' ? 'Self' : 'Relative'}</div>
                  <div className="form-grid">
                    <Field label={f.caller_relation === 'self' ? 'Self name' : 'Relative name'} fieldKey="caller_name" error={activeErrors.caller_name}><input ref={firstRef} className={`input ${cls('caller_name')}`} value={f.caller_name} onChange={set('caller_name')} autoComplete="off" /></Field>
                    <Field label="Relation to patient" required={req.caller_relation} fieldKey="caller_relation" error={activeErrors.caller_relation}><Select className={cls('caller_relation')} value={f.caller_relation} onChange={set('caller_relation')} options={RELATIONS} placeholder="Select" /></Field>
                    {f.caller_relation === 'other' && (
                      <Field label="Specify relationship" required={req.caller_relation_other} fieldKey="caller_relation_other" error={activeErrors.caller_relation_other}>
                        <Input className={cls('caller_relation_other')} value={f.caller_relation_other} onChange={set('caller_relation_other')} placeholder="e.g. Neighbor, Friend, Guardian" required />
                      </Field>
                    )}
                    <Field label={f.caller_relation === 'self' ? 'Self mobile' : 'Relative mobile'} hint={c ? 'from call' : (f.service_location === 'hospital' && f.caller_relation !== 'self' ? undefined : 'optional')} required={f.service_location === 'hospital' && f.caller_relation !== 'self'} fieldKey="caller_mobile" error={activeErrors.caller_mobile}>
                      {!c ? (
                        <div className="row gap-4" style={{ alignItems: 'stretch' }}>
                          <Input inputMode="tel" className="grow" value={f.caller_mobile} onChange={set('caller_mobile')} placeholder="98XXXXXXXX" />
                          <Button
                            type="button"
                            kind="call"
                            icon="phone"
                            disabled={!validCallerMobile || busy || !!active}
                            onClick={() => dialMobile(validCallerMobile, 'caller')}
                            title={
                              !validCallerMobile
                                ? 'Enter a valid 10-digit mobile number to call'
                                : active
                                ? 'Already on an active call'
                                : isCoordinator
                                ? 'Call caller via phone dialer'
                                : 'Call caller via MyOperator'
                            }
                            style={{ height: 32, flexShrink: 0 }}
                          >
                            Call
                          </Button>
                          {isCoordinator && validCallerMobile && (
                            <Button
                              type="button"
                              kind="outline"
                              icon="message-square"
                              disabled={busy || !!active}
                              onClick={() => openWhatsApp(validCallerMobile)}
                              title="Open WhatsApp chat with caller"
                              style={{ height: 32, flexShrink: 0 }}
                            >
                              WhatsApp
                            </Button>
                          )}
                        </div>
                      ) : (
                        <Input inputMode="tel" value={f.caller_mobile} onChange={set('caller_mobile')} placeholder={`On the call record (${c.customer_number})`} />
                      )}
                    </Field>
                    {!c && <Field label="Source of Lead" fieldKey="source_channel"><Select value={f.source_channel} onChange={set('source_channel')} options={CHANNELS} /></Field>}
                    {!c && f.source_channel === 'referral' && (
                      <Field label="Referring source" hint="needed for a referral" required={req.referral_subtype} fieldKey="referral_subtype" error={activeErrors.referral_subtype}>
                        <Select value={f.referral_subtype} onChange={set('referral_subtype')} options={REFERRAL_SOURCES} placeholder="Select" />
                      </Field>
                    )}
                  </div>
                </section>

                <section>
                  <div className="row between mb-8">
                    <div className="section-title">Patient</div>
                    {known.data && <div className="btn-group">
                      <button type="button" className={`btn xs ${mode === 'known' ? 'on' : ''}`} onClick={() => setMode('known')}>On file</button>
                      <button type="button" className={`btn xs ${mode === 'other' ? 'on' : ''}`} onClick={() => setMode('other')}>Different patient</button>
                    </div>}
                  </div>
                  {c?.patient_id && known.loading ? <Skeleton lines={2} /> : useKnown ? (
                    <div className="known-patient">
                      <div className="row wrap">
                        <strong>{known.data.full_name}</strong>
                        <span className="muted">{known.data.age ? `${known.data.age}${known.data.gender || ''}` : ''}</span>
                        <Badge kind="ok">Known patient</Badge>
                        {known.data.consent_verbal_at && <Badge kind="outline">Consent on file</Badge>}
                        <a className="small" href={`/patients/${known.data.id}`} onClick={(e) => { e.preventDefault(); nav(`/patients/${known.data.id}`); }} style={{ marginLeft: 'auto' }}>History</a>
                      </div>
                      <div className="small muted mt-4"><span className="mono">{known.data.mobile}</span> · {known.data.locality || known.data.zone_name || 'locality not set'} · {known.data.case_count} previous case{known.data.case_count === 1 ? '' : 's'}{known.data.last_case_at ? `, last ${ago(known.data.last_case_at, now)}` : ''}</div>

                    </div>
                  ) : (
                    <div className="form-grid">
                      <Field label="Patient name" className="span2" required={req.patient_name} fieldKey="full_name" error={activeErrors.full_name}><Input className={cls('full_name')} value={f.full_name} onChange={set('full_name')} autoComplete="off" /></Field>
                      <Field label="Age" fieldKey="age" error={activeErrors.age}><Input inputMode="numeric" className={cls('age')} value={f.age} onChange={set('age')} /></Field>
                      <Field label="Gender" fieldKey="gender" error={activeErrors.gender}><Select className={cls('gender')} value={f.gender} onChange={set('gender')} options={GENDERS} placeholder="Select" /></Field>
                      <Field label="Patient mobile" hint={c ? 'leave blank to use the calling number' : "Patient's WhatsApp number"} required={req.patient_mobile} fieldKey="mobile" error={activeErrors.mobile}>
                        <div className="row gap-4" style={{ alignItems: 'stretch' }}>
                          <Input inputMode="tel" className={`grow ${cls('mobile')}`} value={f.mobile} onChange={set('mobile')} placeholder="98XXXXXXXX" />
                          <Button
                            type="button"
                            kind="call"
                            icon="phone"
                            disabled={!validMobile || busy || !!active}
                            onClick={() => dialMobile(validMobile, 'patient')}
                            title={
                              !validMobile
                                ? 'Enter a valid 10-digit mobile number to call'
                                : active
                                ? 'Already on an active call'
                                : isCoordinator
                                ? 'Call patient via phone dialer'
                                : 'Call patient via MyOperator'
                            }
                            style={{ height: 32, flexShrink: 0 }}
                          >
                            Call
                          </Button>
                          {isCoordinator && validMobile && (
                            <Button
                              type="button"
                              kind="outline"
                              icon="message-square"
                              disabled={busy || !!active}
                              onClick={() => openWhatsApp(validMobile)}
                              title="Open WhatsApp chat with patient"
                              style={{ height: 32, flexShrink: 0 }}
                            >
                              WhatsApp
                            </Button>
                          )}
                        </div>
                      </Field>
                      <Field label="Email" hint="optional" fieldKey="email"><Input type="email" value={f.email} onChange={set('email')} /></Field>
                    </div>
                  )}
                </section>

                <section>
                  <div className="section-title mb-8">Service location</div>
                  <div className="form-grid">
                    <Field label="Service location" className="span2" required={req.service_location} fieldKey="service_location" error={activeErrors.service_location}>
                      <div className="btn-group">
                        <button
                          type="button"
                          className={`btn ${f.service_location === 'home' ? 'on' : ''}`}
                          onClick={() => switchServiceLocation('home')}
                        >
                          Home
                        </button>
                        <button
                          type="button"
                          className={`btn ${f.service_location === 'hospital' ? 'on' : ''}`}
                          onClick={() => switchServiceLocation('hospital')}
                        >
                          Hospital
                        </button>
                      </div>
                    </Field>
                  </div>

                  {f.service_location === 'hospital' && (
                    <div className="col gap-8 mt-12">
                      <div className="section-title mb-8">Hospital location</div>
                      <div className="form-grid">
                        {branches.length > 0 && (
                          <Field label="Hospital branch" className="span2" required={req.hospital_branch} fieldKey="branch" error={activeErrors.branch}>
                            <div className="btn-group">
                              {branches.map((b) => (
                                <button
                                  key={b}
                                  type="button"
                                  className={`btn ${f.branch === b ? 'on' : ''}`}
                                  onClick={() => handleBranchChange(b)}
                                >
                                  {b}
                                </button>
                              ))}
                            </div>
                          </Field>
                        )}
                        <Field label="Building" hint="as written on the ward board" fieldKey="hospital_building">
                          <Input value={f.hospital_building} onChange={setHospital('hospital_building')} placeholder="e.g. Main building" />
                        </Field>
                        <Field label="Floor" fieldKey="hospital_floor">
                          <Input value={f.hospital_floor} onChange={setHospital('hospital_floor')} placeholder="e.g. 4th floor" />
                        </Field>
                        <Field label="Ward" fieldKey="hospital_ward">
                          <Input value={f.hospital_ward} onChange={setHospital('hospital_ward')} placeholder="e.g. Ward 4B" />
                        </Field>
                        <Field label="Room" fieldKey="hospital_room">
                          <Input value={f.hospital_room} onChange={setHospital('hospital_room')} placeholder="e.g. 402" />
                        </Field>
                        <Field label="Bed" fieldKey="hospital_bed">
                          <Input value={f.hospital_bed} onChange={setHospital('hospital_bed')} placeholder="e.g. B-12" />
                        </Field>
                      </div>

                      {/* Ward request fields */}
                      <div className="section-title mb-8">Patient details (for ward request)</div>
                      <div className="form-grid">
                        <Field label="HHNumber" hint="Hinduja Hospital patient number (optional)" fieldKey="mrn">
                          <Input value={f.mrn} onChange={set('mrn')} placeholder="e.g. HH-12345 or IP number" />
                        </Field>
                      </div>

                      <div className="section-title mb-8">Family contact (who HHCS will call)</div>
                      {f.caller_relation === 'self' && (
                        <div className="form-grid">
                          <Field label="Contact person name" fieldKey="decision_maker_name" error={activeErrors.decision_maker_name}>
                            <Input value={f.decision_maker_name} onChange={set('decision_maker_name')} placeholder="Name of family member / attendant" />
                          </Field>
                          <div className="grid grid-2 gap-12">
                            <Field label="Relation to patient" fieldKey="decision_maker_relation">
                              <Select
                                value={f.decision_maker_relation}
                                onChange={(e) => {
                                  set('decision_maker_relation')(e);
                                  if (e.target.value !== 'other') set('decision_maker_relation_other')('');
                                }}
                                options={RELATIONS}
                                placeholder="Select relation"
                              />
                            </Field>
                            <Field label="10-digit mobile" fieldKey="decision_maker_mobile" error={activeErrors.decision_maker_mobile}>
                              <Input
                                type="tel"
                                inputMode="tel"
                                value={f.decision_maker_mobile}
                                onChange={set('decision_maker_mobile')}
                                placeholder="98XXXXXXXX"
                                maxLength={14}
                              />
                            </Field>
                          </div>
                          {f.decision_maker_relation === 'other' && (
                            <Field label="Specify relation" fieldKey="decision_maker_relation_other" error={activeErrors.decision_maker_relation_other}>
                              <Input
                                value={f.decision_maker_relation_other}
                                onChange={set('decision_maker_relation_other')}
                                placeholder="e.g. Neighbour, Family friend"
                              />
                            </Field>
                          )}
                        </div>
                      )}
                      {f.caller_relation !== 'self' && (
                        <div className="small muted">Using relative details from above (caller is not the patient)</div>
                      )}
                    </div>
                  )}

                  <div className="section-title mb-8 mt-12">Home address <span className="tiny muted" style={{ fontWeight: 400 }}>(optional at enquiry, required before quote)</span></div>
                  <div className="form-grid">
                    <Field label="Address" className="span2" fieldKey="address" error={activeErrors.address}><Input className={cls('address')} value={f.address} onChange={set('address')} placeholder="Flat, building, road" /></Field>
                    <Field label="Landmark" fieldKey="landmark"><Input className={cls('landmark')} value={f.landmark} onChange={set('landmark')} /></Field>
                    <Field label="Locality" fieldKey="locality"><Input className={cls('locality')} value={f.locality} onChange={set('locality')} placeholder="e.g. Andheri West" /></Field>
                    <Field label="Pincode" fieldKey="pincode" error={activeErrors.pincode}><Input inputMode="numeric" maxLength={6} className={cls('pincode')} value={f.pincode} onChange={set('pincode')} /></Field>
                  </div>
                </section>
              </div>
            </Panel>


            {/* Services · rate card */}
            <Panel
              title={<span className="row">Services · rate card {aiKeys.service_ids && <AiTag />}</span>}
              actions={f.service_ids.length > 0 ? <span className="small">{f.service_ids.length} product{f.service_ids.length === 1 ? '' : 's'} selected</span> : null}
            >
              <ServicesBoundary
                resetKey={(selectedItems ?? []).map((item) => item?.entry_id ?? item?.service_id ?? '').join('|')}
                onReset={() => setF((x) => ({ ...x, items: [], service_ids: [], service_days: {}, nursing_shift: '' }))}
              >
                <div className="col gap-16">
                <section>
                  {services.loading ? <Skeleton lines={3} /> : services.error ? <div className="badge danger">{services.error}</div> : !services.data?.length ? <Empty title="No active services on the rate card" /> : (
                    <div className="col gap-12">
                      <div>
                        <Field label="Quick search" hint="what happened or what is needed: accident, stroke, bedsore, oxygen, wheelchair">
                          <input ref={quickRef} className="input" type="search" value={quick} onChange={(e) => setQuick(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') e.preventDefault(); if (e.key === 'Escape') setQuick(''); }}
                            placeholder="e.g. accident, fracture, post surgery, breathing" aria-label="Quick search products by condition or name" autoComplete="off" />
                        </Field>
                        {quick.trim() && (quickResults.length ? (
                          <div className="mt-8">
                            <div className="tiny muted" style={{ marginBottom: 4 }}>
                              {quickResults.length} product{quickResults.length === 1 ? '' : 's'}
                              {quickNeeds.length > 0 && <> for {quickNeeds.join(', ')}</>}
                            </div>
                            <div className="quick-results" aria-label="Quick search results">
                              {quickResults.map(({ service: s, needs }) => {
                                const added = f.service_ids.includes(s.id);
                                return (
                                  <div key={s.id} className="list-row">
                                    <div className="grow">
                                      <div className="small"><strong>{s.name}</strong> <span className="mono tiny faint">{s.code}</span></div>
                                      <div className="tiny muted">
                                        {CATEGORY[s.category] || s.category}{providerFor(s.category) ? ` · ${providerFor(s.category)}` : ''} · {serviceRateText(s)}
                                        {needs.length > 0 && <> · for {needs.join(', ').toLowerCase()}</>}
                                      </div>
                                    </div>
                                    {added ? <Badge kind="ok">Added</Badge> : <Button size="xs" icon="plus" aria-label={`Add ${s.name}`} onClick={() => addById(s.id)}>Add</Button>}
                                  </div>
                                );
                              })}
                            </div>
                          </div>
                        ) : <div className="tiny muted mt-8">No rate-card product matches "{quick.trim()}". Try another word, or choose a category below.</div>)}
                      </div>
                      {/* Quick-add caretaker/field staff for hospital ward requests */}
                      {f.service_location === 'hospital' && services.data && (
                        <div className="mt-12 p-8" style={{ background: 'var(--subtle)', border: '1px solid var(--line)', borderRadius: 8 }}>
                          <div className="small strong mb-8">Quick-add: Caretaker / Field Staff for In-Hospital Service</div>
                          <div className="row wrap gap-8">
                            {(services.data || []).filter((s) => s.category === 'caretaker_attendant' || s.category === 'caretaker' || s.category === 'attendant' || s.category === 'eldercare' || (s.category === 'nursing' && !isShiftService(s))).map((s) => (
                              <div key={s.id} className="row gap-4 items-center" style={{ flex: '1 1 280px' }}>
                                <span className="small" style={{ flex: 1 }}><strong>{s.name}</strong> <span className="mono tiny faint">({serviceRateText(s)})</span></span>
                                <Button size="xs" icon="plus" onClick={() => addById(s.id)} disabled={f.service_ids.includes(s.id)}>Add</Button>
                              </div>
                            ))}
                          </div>
                          {(services.data || []).filter((s) => s.category === 'caretaker_attendant' || s.category === 'caretaker' || s.category === 'attendant' || s.category === 'eldercare' || (s.category === 'nursing' && !isShiftService(s))).length === 0 && (
                            <div className="tiny muted">No caretaker/field staff services on rate card</div>
                          )}
                        </div>
                      )}
                      <div className="form-grid" data-field="service_ids" style={activeErrors.service_ids ? { border: '1px solid var(--danger)', padding: 8, borderRadius: 4 } : undefined}>
                        <Field label="Service category">
                          <Select value={serviceCategory}
                            onChange={(e) => { setServiceCategory(e.target.value); setServicePick(''); setPickDays(null); setPickStaffCount(1); }}
                            options={SERVICE_GROUPS} placeholder="Choose a category" aria-label="Rate card service category" />
                        </Field>
                        <Field label="Rate-card product" required={req.services}>
                          <Select value={servicePick} onChange={(e) => { setServicePick(e.target.value); setPickDays(null); setPickStaffCount(1); }}
                            options={(availableServices ?? []).map((s) => [s.id, `${s.name} · ${serviceRateText(s)}`])}
                            placeholder={!serviceCategory ? 'Choose a category first' : availableServices.length ? 'Choose a product' : 'No active products'}
                            disabled={services.loading || !serviceCategory || !availableServices.length} aria-label="Rate card product" />
                        </Field>
                        {(pickedNeedsShift || hasShiftSvc) && (
                          <Field label="Shift" hint="applies to manpower / nursing products in this enquiry" required={req.nursing_shift} fieldKey="nursing_shift" error={activeErrors.nursing_shift}>
                            <Select value={f.nursing_shift} onChange={set('nursing_shift')} options={SHIFTS}
                              placeholder="Choose a shift" aria-label="Shift" />
                          </Field>
                        )}
                        {showManpowerNurses && !showQuantity && (
                          <Field label="Nurses required" hint="1 to 10">
                            <Stepper
                              value={pickStaffCount}
                              min={1}
                              max={10}
                              onChange={setPickStaffCount}
                              label={`Nurses required for ${pickedSvc.name}`}
                              decLabel="Decrease nurses required"
                              incLabel="Increase nurses required"
                            />
                          </Field>
                        )}
                        {showQuantity && (
                          <Field label="Quantity" hint={isEquipment(pickedSvc) ? '1 to 20' : '1 to 100'}>
                            <Stepper value={pickStaffCount} min={1} max={isEquipment(pickedSvc) ? 20 : 100}
                              onChange={setPickStaffCount} label={`Quantity for ${pickedSvc.name}`} />
                          </Field>
                        )}
                        {showDaysPicker && (
                          <Field label={isPickedManpower || isEquipment(pickedSvc) ? 'Days required' : 'Service days'} hint="how long the customer needs it" required={req.service_days}>
                            <DaysPick value={pickDays ?? defaultDays} onChange={handleDaysPick} name={pickedSvc.name} />
                          </Field>
                        )}
                        <div className="row" style={{ alignItems: 'flex-end' }}>
                          <Button
                            icon="plus"
                            className="console-add-btn"
                            disabled={!servicePick || (pickedNeedsShift && !nursingShiftLabel) || (needsPeriod(pickedSvc) && !validDays(pickDays ?? defaultDays))}
                            onClick={addSvc}
                          >
                            Add product
                          </Button>
                        </div>
                      </div>
                      {selectedItems.length > 0 && (
                        <>
                          <div className={`col gap-4 ${activeErrors.items ? 'field-error' : ''}`} data-field="items" aria-label="Selected rate-card products" style={activeErrors.items ? { border: '1px solid var(--danger)', padding: 8, borderRadius: 4 } : undefined}>
                            {(selectedItems ?? []).map((item) => {
                              const s = svcById[item.service_id];
                              if (!s) return null;
                              const isManpowerLine = isManpowerPick(s) || isShiftService(s);
                              const quantityLine = isEquipment(s) || !needsPeriod(s);
                              const lineDays = item.period_days ?? daysOf(s.id);
                              return (
                                <div key={item.entry_id || item.service_id} className="list-row">
                                  <div className="grow">
                                    <div className="small"><strong>{s.name}</strong>{item.shift ? <span className="badge outline ml-4">{item.shift === 'day' ? 'Day Shift (12h)' : item.shift === 'night' ? 'Night Shift (12h)' : item.shift}</span> : null}</div>
                                    <div className="tiny muted">{CATEGORY[s.category] || s.category} · {serviceRateText(s)}</div>
                                    {quantityLine && <div className="small mono">{isEquipment(s) ? `${item.staff_count || 1} units x ${lineDays} days` : `${item.qty || 1} units`}</div>}
                                    {(quantityLine || isManpowerLine || needsPeriod(s)) && (
                                      <div className="console-line-controls mt-6">
                                        {quantityLine && (
                                          <div className="row gap-4 items-center">
                                            <span className="tiny muted">Quantity:</span>
                                            <Stepper compact value={isEquipment(s) ? item.staff_count || 1 : item.qty || 1}
                                              min={1} max={isEquipment(s) ? 20 : 100}
                                              onChange={(v) => updateItemCount(item.entry_id, v)} label={`Quantity for ${s.name}`} />
                                          </div>
                                        )}
                                        {isManpowerLine && !quantityLine && (
                                          <div className="row gap-4 items-center" title="Nurses required">
                                            <span className="tiny muted">Nurses:</span>
                                            <Stepper
                                              compact
                                              value={item.staff_count || 1}
                                              min={1}
                                              max={10}
                                              onChange={(v) => updateItemCount(item.entry_id, v)}
                                              label={`Nurses for ${s.name}`}
                                              decLabel="Decrease nurses"
                                              incLabel="Increase nurses"
                                            />
                                          </div>
                                        )}
                                        {needsPeriod(s) && (
                                          <div className="row gap-4 items-center" title="Days required">
                                            <span className="tiny muted">Days:</span>
                                            <Stepper
                                              compact
                                              value={lineDays}
                                              min={1}
                                              max={365}
                                              onChange={(v) => updateItemDays(item.entry_id, v)}
                                              label={`Days for ${s.name}`}
                                              decLabel="Decrease days"
                                              incLabel="Increase days"
                                              suffix="d"
                                            />
                                          </div>
                                        )}
                                        {isManpowerLine && !quantityLine && !item.split_group && (item.staff_count || 1) >= 2 && (
                                          <div className="row gap-4 items-center">
                                            <Button size="xs" kind="outline" icon="split" onClick={() => splitItem(item.entry_id)}>
                                              Split into Day + Night
                                            </Button>
                                          </div>
                                        )}
                                        {(isManpowerLine || isTimed(s)) && !quantityLine && (
                                          <div className="row gap-4 items-center" title="Visit time (clock time for daily visits)">
                                            <span className="tiny muted">Visit time:</span>
                                            <Select value={item.visit_time || ''} onChange={(e) => updateItemVisitTime(item.entry_id, e.target.value)} options={(VISIT_TIME_SLOTS ?? []).map((t) => [t, t])} placeholder="Select visit time" style={{ width: 140 }} />
                                          </div>
                                        )}
                                        {isManpowerLine && !quantityLine && (
                                          <div className="row gap-4 items-center ml-auto flex-wrap" style={{ minWidth: 0 }} title="Duty location">
                                            <span className="tiny muted">Duty at:</span>
                                            <Segmented
                                              value={item.duty_location || (f.service_location === 'hospital' ? 'hospital' : 'home')}
                                              onChange={(v) => updateItemDutyLocation(item.entry_id, v)}
                                              options={[['hospital', 'Hospital'], ['home', 'Home']]}
                                            />
                                            {item.split_group && (
                                              <Button size="xs" kind="ghost" onClick={() => undoSplit(item.entry_id)}>Merge shifts</Button>
                                            )}
                                          </div>
                                        )}
                                        {isManpowerLine && !quantityLine && (() => {
                                          const rowDuty = item.duty_location || (f.service_location === 'hospital' ? 'hospital' : 'home');
                                          if (rowDuty === 'hospital') {
                                            const hasErr = activeErrors[`pickup_hospital_${item.entry_id}`];
                                            return (
                                              <div className={`row gap-4 items-center flex-wrap mt-4 ${hasErr ? 'field-error' : ''}`} style={{ gap: 8, borderTop: '1px solid var(--line-2)', paddingTop: 8 }} data-field={`pickup_hospital_${item.entry_id}`}>
                                                <span className="badge outline">Hospital pickup</span>
                                                <Select value={item.pickup_hospital_location_id || ''} onChange={(e) => updateItemPickupHospital(item.entry_id, e.target.value)} options={(hospitalLocations.data ?? []).map((h) => [h.id, `${h.branch} · ${h.building} · ${h.floor} · ${h.ward}`])} placeholder="Choose hospital" aria-label="Hospital for pickup" style={{ minWidth: 200 }}>
                                                </Select>
                                                <Input type="text" value={item.pickup_ward || ''} onChange={(v) => updateItemPickupWard(item.entry_id, v)} placeholder="Ward" aria-label="Ward" style={{ width: 100 }} />
                                                <Input type="text" value={item.pickup_room || ''} onChange={(v) => updateItemPickupRoom(item.entry_id, v)} placeholder="Room" aria-label="Room" style={{ width: 100 }} />
                                                <Input type="text" value={item.pickup_bed || ''} onChange={(v) => updateItemPickupBed(item.entry_id, v)} placeholder="Bed" aria-label="Bed" style={{ width: 80 }} />
                                                <Input type="datetime-local" value={item.discharge_at ? item.discharge_at.slice(0, 16) : ''} onChange={(v) => updateItemDischargeAt(item.entry_id, v)} placeholder="Discharge date-time" aria-label="Expected discharge date-time" style={{ width: 180 }} />
                                              </div>
                                            );
                                          }
                                          return (
                                            <div className="row gap-4 items-center ml-auto flex-wrap mt-4" style={{ minWidth: 0 }}>
                                              <span className="badge outline">Home</span>
                                            </div>
                                          );
                                        })()}
                                      </div>
                                    )}
                                  </div>
                                  <Button size="xs" kind="ghost" icon="x" className="console-line-remove" aria-label={`Remove ${s.name}`} onClick={() => removeSvc(item.entry_id)} />
                                </div>
                              );
                            })}
                          </div>

                          <div className={`form-grid ${hasTimed ? 'g3' : ''} mt-10`}>
                            <Field label="Service start date" hint="IST - when the first visit/service should begin">
                              <Input type="datetime-local" className={cls('preferred_slot')} value={f.preferred_slot} onChange={(e) => {
                                const val = e.target.value;
                                setF((x) => ({ ...x, preferred_slot: val, requested_service_start_on: val ? val.slice(0, 10) : '' }));
                              }} />
                            </Field>
                            {hasTimed && (
                              <>
                                {/* Hidden: legacy date-only Service start date - replaced by datetime field above */}
                                <input type="hidden" name="requested_service_start_on" value={f.requested_service_start_on || ''} />
                                <Field label="Service end / renewal date" hint="optional, when care ends or should be renewed" fieldKey="requested_service_end_on" error={activeErrors.requested_service_end_on}>
                                  <Input type="date" value={f.requested_service_end_on} onChange={handleEndChange} />
                                </Field>
                                <div className="tiny faint" style={{ gridColumn: '1 / -1' }}>
                                  The service start date above sets the authoritative start date and time. The end date defines the service period.
                                </div>
                              </>
                            )}
                          </div>
                        </>
                      )}
                      <div className="tiny faint">Rates are shown from the approved rate card. "Rate after assessment" = priced by the provider after assessment.</div>
                    </div>
                  )}
                  <div className="form-grid mt-12">
                    <div className="span2">
                      <div className="section-title mb-8">Discharge</div>
                      <div className="form-grid">
                        <Field label="Expected discharge date" hint="when the family expects discharge, not confirmed" fieldKey="expected_discharge_on" error={activeErrors.expected_discharge_on}><Input type="date" value={f.expected_discharge_on} onChange={set('expected_discharge_on')} /></Field>
                      </div>
                      {f.expected_discharge_on && selectedItems.some((it) => {
                        const s = svcById[it.service_id];
                        return s && ['equipment', 'beds', 'consumables', 'icu', 'homecare'].includes(s.category);
                      }) && (() => {
                        const deliverBy = new Date(new Date(f.expected_discharge_on + 'T00:00:00Z').getTime() - 6 * 3600000);
                        const isPast = deliverBy < new Date();
                        const isSoon = deliverBy < new Date(Date.now() + 2 * 3600000);
                        return (
                          <Field label="Deliver by" className="span2" hint={isSoon ? '⚠ Less than 2 hours away or already past' : ''}>
                            <div className={`small mono ${isPast ? 'danger-text' : isSoon ? 'warn-text' : ''}`}>
                              {deliverBy.toLocaleString('en-IN', { dateStyle: 'short', timeStyle: 'short', timeZone: 'Asia/Kolkata' })} IST
                            </div>
                          </Field>
                        );
                      })()}
                      <div className="tiny faint mt-8">Optional. Saving this books nothing and starts nothing. Callbacks are scheduled in the callback queue; the preferred slot is the visit time.</div>
                    </div>
                    <Field label="Clinical notes" hint="symptoms, prescriptions, mobility, fasting" className="span2"><Textarea rows={2} value={f.clinical_notes} onChange={set('clinical_notes')} /></Field>
                    {(additionalInfoOpen || f.additional_info.trim()) && (
                      <Field label="Additional information" hint="customer requirements, timings, preferences: shared with the provider" className="span2"><Textarea rows={2} value={f.additional_info} onChange={set('additional_info')} /></Field>
                    )}
                    {!additionalInfoOpen && !f.additional_info.trim() && (
                      <Button size="xs" kind="ghost" onClick={() => setAdditionalInfoOpen(true)} className="span2" style={{ marginTop: 2 }}>+ Add additional information</Button>
                    )}
                  </div>
                </section>

                <div className={`consent-box ${f.consent ? 'on' : ''} ${activeErrors.consent ? 'field-error' : ''}`} data-field="consent">
                  <label className="check top">
                    <input type="checkbox" checked={f.consent} onChange={set('consent')} aria-required="true" />
                    <span>
                      <span className="strong">Caller gave verbal consent<span className="req" aria-hidden="true">*</span></span> <span className="tiny muted">· script S-01</span>
                      <span className="consent-line">"{consentLine}"</span>
                    </span>
                  </label>
                </div>

                <div className="row wrap between">
                  <span className="small muted">
                    {problems.length ? (
                      <>
                        Still needed: {problems.map((p, idx) => (
                          <span key={p.key + idx}>
                            {idx > 0 ? ', ' : ''}
                            <button
                              type="button"
                              className="link-btn"
                              onClick={() => scrollToField(p.key)}
                            >
                              {p.label}
                            </button>
                          </span>
                        ))}
                      </>
                    ) : (
                      <span className="ok-text">Ready to create the case</span>
                    )}
                  </span>
                  <div className="row wrap gap-8">
                    <Button kind="primary" size="lg" icon="plus" onClick={() => submit()} disabled={busy || submitting}>{busy || submitting ? 'Creating…' : 'Create enquiry'}</Button>
                  </div>
                </div>
                </div>
              </ServicesBoundary>
            </Panel>
          </form>
        </div>

        <div className="col gap-12">
          <Panel title="Call scripts" sub="Approved versions only" tight>
            {scripts.loading ? <div className="panel-body"><Skeleton lines={6} /></div> : !scripts.data?.length ? <Empty title="No approved scripts" /> : (
              <div className="panel-body" style={{ paddingTop: 4 }}>
                <Tabs tabs={scripts.data.map((s) => [s.code, `${s.code} ${s.code === 'S-09' ? 'Emergency' : s.title.split(' ')[0]}`])} value={scriptTab} onChange={setScriptTab} />
                {scripts.data.filter((s) => s.code === scriptTab).map((s) => (
                  <div key={s.id}>
                    <div className="row between mb-8"><strong>{s.title}</strong><span className="tiny faint mono">v{s.version}</span></div>
                    <div className={`script-body ${s.code === 'S-09' ? 'emergency' : ''}`}>{scriptVars(s.body)}</div>
                    {s.code === 'S-09' && <Button className="mt-12" kind="danger" size="sm" icon="flag" disabled={busy} onClick={() => raiseEmergency(null)}>Raise emergency escalation</Button>}
                  </div>
                ))}
              </div>
            )}
          </Panel>

          <KnowledgePanel onOpenAll={() => nav('/knowledge')} />

          <Panel title="Callbacks due" sub="Missed and abandoned calls · 10 min target" actions={<a className="small" href="/callbacks" onClick={(e) => { e.preventDefault(); nav('/callbacks'); }}>Queue</a>} tight>
            {callbacks.loading ? <div className="panel-body"><TableSkeleton rows={3} cols={2} /></div> : !callbacks.data?.length ? <Empty title="No callbacks waiting" /> : callbacks.data.map((cb) => (
              <div key={cb.id} className="list-row">
                <div className="grow">
                  <div className="small"><span className="mono">{cb.number}</span>{cb.patient_name ? ` · ${cb.patient_name}` : ''}</div>
                  <div className="tiny muted">{cb.reason} · {ago(cb.created_at, now)}{cb.attempts ? ` · ${cb.attempts} attempt${cb.attempts > 1 ? 's' : ''}` : ''}{cb.status === 'in_progress' ? ' · dialling' : ''}</div>
                </div>
                <Countdown due={cb.due_at} compact />
                <Button size="xs" kind="call" icon="phone" disabled={busy} onClick={() => run(async () => { await dial({ callback_id: cb.id }); toast.ok('Dialling via MyOperator. Pick up on your phone.'); })}>Call back</Button>
              </div>
            ))}
          </Panel>

          <Panel title="My queue" sub="Open cases you own · soonest deadline first" tight>
            {queue.loading ? <div className="panel-body"><TableSkeleton rows={4} cols={2} /></div> : !queue.data?.length ? <Empty title="No open cases">New enquiries you create are assigned to you.</Empty> : queue.data.map((r) => (
              <div key={r.id} className="list-row click" onClick={() => nav(`/cases/${r.id}`)}>
                <div className="grow">
                  <div className="small"><span className="mono">{r.case_no}</span> · {r.patient_name}{r.priority === 'urgent' && <> <Badge kind="danger">U</Badge></>}</div>
                  <div className="tiny muted truncate">{r.service_names || 'services pending'}</div>
                </div>
                <div className="col" style={{ gap: 4, alignItems: 'flex-end' }}>
                  <StageBadge stage={r.stage} />
                  {r.next_sla_due && <Countdown due={r.next_sla_due} label={r.next_sla_key} compact />}
                </div>
              </div>
            ))}
          </Panel>
        </div>
      </div>
    </>
  );
}

const validDays = (v) => /^\d+$/.test(String(v).trim()) && Number(v) >= 1 && Number(v) <= 365;

// Bounded integer stepper: minus button, editable clamped number box, plus button.
function Stepper({ value, min = 1, max = 10, onChange, label, decLabel, incLabel, suffix, compact = false }) {
  const clamp = (n) => Math.max(min, Math.min(max, Math.trunc(n)));
  const current = Number.isFinite(Number(value)) && String(value).trim() !== '' ? clamp(Number(value)) : min;
  const [draft, setDraft] = useState(null);
  useEffect(() => { setDraft(null); }, [value]);
  const shown = draft !== null ? draft : String(current);
  const handleInput = (e) => {
    const raw = String(e.target.value ?? '').trim();
    if (raw === '') { setDraft(''); return; }
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) { e.target.value = String(current); setDraft(null); return; }
    const next = clamp(parsed);
    // Keep DOM value in sync when a typed out-of-range digit clamps back to the same current number.
    if (String(next) !== raw) e.target.value = String(next);
    setDraft(null);
    onChange(next);
  };
  const handleBlur = () => {
    if (draft === '') { setDraft(null); onChange(current); }
  };
  return (
    <div className={`stepper-ctrl ${compact ? 'compact' : ''}`}>
      <Button
        size={compact ? 'xs' : 'sm'}
        className="stepper-btn"
        disabled={current <= min}
        onClick={() => { setDraft(null); onChange(clamp(current - 1)); }}
        aria-label={decLabel || `Decrease ${label || 'value'}`}
      >
        −
      </Button>
      <Input
        type="number"
        inputMode="numeric"
        min={min}
        max={max}
        value={shown}
        onChange={handleInput}
        onBlur={handleBlur}
        className={`stepper-input mono ${compact ? 'sm' : ''}`}
        aria-label={label || 'Value'}
      />
      <Button
        size={compact ? 'xs' : 'sm'}
        className="stepper-btn"
        disabled={current >= max}
        onClick={() => { setDraft(null); onChange(clamp(current + 1)); }}
        aria-label={incLabel || `Increase ${label || 'value'}`}
      >
        +
      </Button>
      {suffix && <span className="small muted">{suffix}</span>}
    </div>
  );
}

// Service days for a product charged by time: 7, 15 or 30, or any 1 to 365 with Manual days on. The quantity and
// line total are worked out in SQL from the days (period_qty); nothing is priced here.
function DaysPick({ value, onChange, name }) {
  const [manualOn, setManualOn] = useState(false);
  const preset = PERIOD_PRESETS.includes(Number(value)) && String(value).trim() !== '';
  const manual = manualOn || !preset;
  const toggle = (on) => {
    setManualOn(on);
    if (!on && !preset) {
      const n = Number(value) || PERIOD_PRESETS[0];
      onChange(PERIOD_PRESETS.reduce((a, b) => (Math.abs(b - n) < Math.abs(a - n) ? b : a)));
    }
  };
  return (
    <div className="days-pick">
      {manual ? (
        <Stepper
          value={value}
          min={1}
          max={365}
          onChange={(v) => { setManualOn(true); onChange(v); }}
          label={`Service days for ${name}`}
          decLabel="Decrease days"
          incLabel="Increase days"
          suffix="days"
        />
      ) : (
        <Segmented options={PERIOD_PRESETS.map((d) => [d, `${d} days`])} value={Number(value)} onChange={onChange} />
      )}
      <Switch label="Manual days" checked={manual} onChange={toggle} />
    </div>
  );
}

function AiFields({ n, svcById }) {
  if (!n) return null;
  const rows = [
    ['Relative', [n.caller_name, n.caller_relation].filter(Boolean).join(' · ')],
    ['Patient', [n.full_name, n.age && `${n.age}${n.gender || ''}`].filter(Boolean).join(', ')],
    ['Mobile', n.mobile],
    ['Address', [n.address, n.landmark, n.locality, n.pincode].filter(Boolean).join(', ')],
    ['Services', [
      ...(n.service_ids ?? []).map((id) => svcById[id]?.name).filter(Boolean),
      n.services_requested ? `Requested: ${n.services_requested}` : null,
    ].filter(Boolean).join(', ')],
    ['Preferred', n.preferred_slot ? n.preferred_slot.replace('T', ' ') : null],
  ].filter(([, v]) => v);
  if (!rows.length) return <div className="small muted mt-4">No enquiry details found.</div>;
  return <dl className="kv mt-8 small">{rows.map(([k, v]) => <Fragment key={k}><dt>{k}</dt><dd>{v}</dd></Fragment>)}</dl>;
}
