// Text of the customer's "your staff member" mail when field staff are chosen (services/staff-details-mail.ts sends it).
// Customer-facing: the brand is the workspace's (Hinduja Care@Home); never the partner or SecondMedic.

export type Kind = 'assignment' | 'deployment';
export interface StaffDetailsClaim {
  kind: Kind; id: string; case_id: string; to: string; brand: string;
  support_number: string | null; support_email: string | null;
  customer_name: string | null; patient_name: string | null; case_no: string;
  staff_name: string; staff_phone: string | null; staff_role: string | null; task: string | null; backup: boolean;
  from: string | null; until: string | null; start_date: string | null;
}

const ist = (t: string | null) => t
  ? new Date(t).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Kolkata' }) + ' IST'
  : null;
const day = (d: string | null) => d
  ? new Date(`${d}T00:00:00+05:30`).toLocaleDateString('en-IN', { dateStyle: 'medium', timeZone: 'Asia/Kolkata' })
  : null;

/** Subject and plain-text body of one customer mail. */
export function staffDetailsMailText(k: StaffDetailsClaim): { subject: string; text: string } {
  const when = [ist(k.from), k.until ? `to ${ist(k.until)}` : null].filter(Boolean).join(' ')
    || (k.start_date ? `From ${day(k.start_date)}` : 'We will confirm the time with you');
  const line = (label: string, v: string | null | undefined) => (v ? `${label}: ${v}` : null);
  const help = [k.support_number ? `call ${k.support_number}` : null, k.support_email ? `write to ${k.support_email}` : null].filter(Boolean).join(' or ');
  const text = [
    `Dear ${k.customer_name || 'Customer'},`,
    '',
    `${k.backup ? 'A backup staff member has' : 'A staff member has'} been assigned for ${k.patient_name || 'the patient'} (case ${k.case_no}). Their details are below.`,
    '',
    line('Name', k.staff_name),
    line('Mobile', k.staff_phone),
    line('Role', k.staff_role),
    line('Service', k.task),
    line('Visit / duty time', when),
    '',
    'Please ask to see their ID card when they arrive.',
    help ? `For any help, ${help}, quoting case ${k.case_no}.` : `For any help, reply to this e-mail quoting case ${k.case_no}.`,
    '',
    'Regards,',
    k.brand,
  ].filter((l) => l !== null).join('\n');
  return { subject: `${k.brand}: your staff member ${k.staff_name} [${k.case_no}]`, text };
}
