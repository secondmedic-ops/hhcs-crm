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
