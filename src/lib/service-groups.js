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
