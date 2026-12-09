export function buildEnquiryItem(service, {
  entryId,
  shift = '',
  staffCount = 1,
  days = null,
  qty = 1,
  dutyLocation = '',
  pickupHospitalLocationId = '',
  pickupWard = '',
  pickupRoom = '',
  pickupBed = '',
  dischargeAt = '',
} = {}) {
  const required = [service?.id, service?.name, service?.category, service?.unit, entryId];
  if (!required.every((value) => typeof value === 'string' && value.trim())) return null;

  return {
    entry_id: entryId,
    service_id: service.id,
    shift,
    staff_count: staffCount,
    period_days: days,
    qty,
    duty_location: dutyLocation,
    pickup_hospital_location_id: pickupHospitalLocationId,
    pickup_ward: pickupWard,
    pickup_room: pickupRoom,
    pickup_bed: pickupBed,
    discharge_at: dischargeAt,
  };
}

// One choice per hospital building: a building has many floors and wards, so the floor and ward are typed on the line.
// The row that carries the security desk e-mail represents its building.
export function hospitalChoices(locations) {
  const byKey = new Map();
  for (const h of locations ?? []) {
    if (!h?.id) continue;
    const key = `${h.branch || ''}|${h.building || ''}`;
    const seen = byKey.get(key);
    if (!seen || (!seen.security_email && h.security_email)) byKey.set(key, h);
  }
  return [...byKey.values()].map((h) => [h.id, hospitalName(h)]);
}

export function hospitalName(h) {
  return h ? [h.branch, h.building].filter(Boolean).join(' · ') : '';
}

// "Hospital pickup: Khar · Main building · Floor / ward 3B · Room 12 · Bed 4 · Discharge 10 Dec, 2:30 pm" for a hospital-duty line.
export function pickupSummary(item, locById = {}) {
  if (item?.duty_location !== 'hospital') return '';
  const hosp = hospitalName(locById[item.pickup_hospital_location_id]);
  const at = item.discharge_at ? new Date(item.discharge_at) : null;
  const discharge = at && !Number.isNaN(at.getTime())
    ? at.toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', timeZone: 'Asia/Kolkata' })
    : '';
  const parts = [
    hosp,
    item.pickup_ward && `Floor / ward ${item.pickup_ward}`,
    item.pickup_room && `Room ${item.pickup_room}`,
    item.pickup_bed && `Bed ${item.pickup_bed}`,
    discharge && `Discharge ${discharge}`,
  ].filter(Boolean);
  return `Hospital pickup${parts.length ? `: ${parts.join(' · ')}` : ''}`;
}
