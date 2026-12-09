// Display groups only. Keep service.category intact for routing and clinical workflows.
export const SERVICE_GROUPS = [
  ['manpower', 'Manpower'],
  ['doctor_visit', 'Doctor Visit'],
  ['equipment_hire', 'Equipment Hire'],
  ['diagnostics', 'Diagnostics'],
];

export function serviceGroup(service) {
  const category = String(service.category || '').toLowerCase();
  const name = String(service.name || '').toLowerCase();
  if (['lab', 'ecg', 'xray', 'diagnostics'].includes(category)
    || /telemonitor|holter|abpm|sleep study|\becg\b|x[- ]?ray/.test(name)) return 'diagnostics';
  if (['visit', 'doctor_visit'].includes(category) || /doctor|physician|intensivist/.test(name)) return 'doctor_visit';
  if (['equipment', 'beds', 'icu', 'consumables', 'equipment_hire'].includes(category)) return 'equipment_hire';
  // Keep legacy home-care and other services selectable pending catalogue review.
  return 'manpower';
}

// GST: Manpower lines carry no GST. Mirrors SQL is_manpower_service(category, name)
// (supabase/migrations/20261205110000_no_gst_on_manpower.sql) exactly; keep the two in step.
const NON_MANPOWER_CATEGORIES = ['lab', 'ecg', 'xray', 'diagnostics', 'visit', 'doctor_visit', 'equipment', 'beds', 'icu', 'consumables', 'equipment_hire'];
export function isManpowerService(category, name) {
  const c = String(category ?? '').toLowerCase();
  const n = String(name ?? '').toLowerCase();
  return !NON_MANPOWER_CATEGORIES.includes(c)
    && !/(telemonitor|holter|abpm|sleep study|\becg\b|x[- ]?ray)/.test(n)
    && !/(doctor|physician|intensivist)/.test(n);
}
