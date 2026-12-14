// Text of the security clearance mail for chosen field staff (services/security-mail.ts sends it).

export type Kind = 'assignment' | 'deployment';
export interface SecurityMailClaim {
  kind: Kind; id: string; case_id: string; to: string[]; brand: string;
  staff_name: string; staff_phone: string | null; staff_role: string | null; task: string | null; backup: boolean; partner: string | null;
  from: string | null; until: string | null; start_date: string | null;
  case_no: string; patient_name: string | null; uhid: string | null; age: number | null; gender: string | null;
  branch: string | null; address: string | null; hospital: string | null; ward: string | null; room: string | null; bed: string | null;
  services: string | null;
}

const ist = (t: string | null) => t
  ? new Date(t).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Kolkata' }) + ' IST'
  : null;
const GENDER: Record<string, string> = { M: 'Male', F: 'Female', O: 'Other' };

/** Subject and plain-text body of one clearance mail. */
export function securityMailText(k: SecurityMailClaim, now = new Date()): { subject: string; text: string } {
  const when = [ist(k.from), k.until ? `to ${ist(k.until)}` : null].filter(Boolean).join(' ') || (k.start_date ? `from ${k.start_date}` : 'To be confirmed');
  const ageGender = [k.age != null ? `${k.age} yrs` : null, k.gender ? GENDER[k.gender] || k.gender : null].filter(Boolean).join(' / ');
  const line = (label: string, v: string | null | undefined) => (v ? `${label}: ${v}` : null);
  const text = [
    'Dear Security Team,',
    '',
    `Please allow the ${k.backup ? 'backup ' : ''}field staff below to enter for the patient of case ${k.case_no}.`,
    '',
    'FIELD STAFF',
    line('Name', k.staff_name),
    line('Mobile', k.staff_phone),
    line('Role', k.staff_role),
    line('Duty', k.task),
    line('Agency', k.partner),
    line('Visit / duty time', when),
    '',
    'CASE',
    line('Case ID', k.case_no),
    line('Patient', k.patient_name),
    line('UHID', k.uhid),
    line('Age / gender', ageGender || null),
    line('Hospital', k.hospital),
    line('Floor / ward', k.ward),
    line('Room', k.room),
    line('Bed', k.bed),
    line('Branch', k.branch),
    line('Service address', k.address),
    line('Services', k.services),
    '',
    'Please verify the staff member\'s photo ID at the security desk.',
    '',
    `${k.brand}`,
    `Sent ${ist(now.toISOString())}`,
  ].filter((l) => l !== null).join('\n');
  return { subject: `Security clearance: ${k.staff_name} for ${k.patient_name || 'patient'} (${k.case_no})`, text };
}

