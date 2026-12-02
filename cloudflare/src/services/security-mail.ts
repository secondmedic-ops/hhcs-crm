// Security mail for hospital-pickup caretaker on Home cases
import { connect, type Sql } from '../db';
import { sendMail, smtpReady } from './smtp';
import type { Env } from '../env';

interface DeploymentRow {
  id: string;
  case_id: string;
  case_item_id: string;
  staff_name: string | null;
  staff_ref: string | null;
  shift: string | null;
  ci_duty_location: string | null;
  ci_pickup_hospital_location_id: string | null;
  ci_pickup_ward: string | null;
  ci_pickup_room: string | null;
  ci_pickup_bed: string | null;
  ci_discharge_at: string | null;
  ci_service_name: string | null;
  cr_provider_id: string | null;
  p_name: string | null;
  p_email: string | null;
  c_case_no: string | null;
  c_patient_id: string | null;
  pt_full_name: string | null;
  pt_uhid: string | null;
  c_workspace_id: string | null;
  pd_security_mail_sent_at: string | null;
}

export async function sendSecurityMail(env: Env, deploymentId: string) {
  const sql = connect(env);

  // Get deployment with case_item and hospital location
  const rows = await sql<DeploymentRow[]>`
    select
      pd.id,
      pd.case_id,
      pd.case_item_id,
      pd.staff_name,
      pd.staff_ref,
      pd.shift,
      pd.security_mail_sent_at,
      ci.duty_location as ci_duty_location,
      ci.pickup_hospital_location_id as ci_pickup_hospital_location_id,
      ci.pickup_ward as ci_pickup_ward,
      ci.pickup_room as ci_pickup_room,
      ci.pickup_bed as ci_pickup_bed,
      ci.discharge_at as ci_discharge_at,
      s.name as ci_service_name,
      cr.provider_id as cr_provider_id,
      p.name as p_name,
      p.email as p_email,
      c.case_no as c_case_no,
      c.patient_id as c_patient_id,
      pt.full_name as pt_full_name,
      pt.uhid as pt_uhid,
      c.workspace_id as c_workspace_id
    from partner_deployments pd
    join case_items ci on ci.id = pd.case_item_id
    join services s on s.id = ci.service_id
    join case_referrals cr on cr.id = pd.referral_id
    join providers p on p.id = cr.provider_id
    join cases c on c.id = pd.case_id
    join patients pt on pt.id = c.patient_id
    where pd.id = ${deploymentId}::uuid
  `;

  if (!rows.length) {
    console.error('Deployment not found:', deploymentId);
    return { ok: false, error: 'Deployment not found' };
  }

  const d = rows[0];

  if (!d.ci_duty_location || d.ci_duty_location !== 'hospital') {
    // Not a hospital-pickup duty, nothing to do
    return { ok: true, skipped: true };
  }

  if (d.pd_security_mail_sent_at) {
    // Already sent
    return { ok: true, skipped: true };
  }

  // Determine recipient
  let toAddress: string | null = null;
  let hospitalName: string | null = null;
  let ward = d.ci_pickup_ward || '';
  let room = d.ci_pickup_room || '';
  let bed = d.ci_pickup_bed || '';

  if (d.ci_pickup_hospital_location_id) {
    const locs = await sql<{ security_email: string | null; branch: string; building: string; floor: string; ward: string }[]>`
      select security_email, branch, building, floor, ward
      from hospital_locations
      where id = ${d.ci_pickup_hospital_location_id}::uuid
    `;
    const loc = locs[0];
    if (loc?.security_email) {
      toAddress = loc.security_email;
      hospitalName = `${loc.branch} · ${loc.building} · ${loc.floor} · ${loc.ward}`;
      ward = ward || loc.ward;
    }
  }

  // Fallback to workspace setting
  if (!toAddress) {
    const wss = await sql<{ settings: Record<string, unknown> }[]>`
      select settings from workspaces where id = ${d.c_workspace_id}::uuid
    `;
    const ws = wss[0];
    toAddress = ws?.settings?.security_mail_to as string || null;
  }

  if (!toAddress) {
    // No recipient configured
    await logSecurityMail(sql, {
      workspace_id: d.c_workspace_id,
      case_id: d.case_id,
      deployment_id: deploymentId,
      to_address: 'none',
      subject: 'Security mail not sent - no recipient',
      body: 'No security desk email configured for this hospital or workspace.',
      status: 'failed',
      error: 'No recipient email configured',
    });
    return { ok: false, error: 'No security desk email set' };
  }

  // Build mail content
  const patientName = d.pt_full_name || 'Unknown';
  const patientUhid = d.pt_uhid || 'N/A';
  const caseNo = d.c_case_no || 'Unknown';
  const staffName = d.staff_name || 'Caretaker';
  const staffMobile = d.staff_ref || '';
  const shift = d.shift || 'day';
  const providerName = d.p_name || '';
  const providerEmail = d.p_email;
  const dischargeAt = d.ci_discharge_at ? new Date(d.ci_discharge_at).toLocaleString('en-IN', { dateStyle: 'short', timeStyle: 'short', timeZone: 'Asia/Kolkata' }) : 'TBD';

  const subject = `Security pass: caretaker for patient ${patientName} (${caseNo})`;

  const body = `Security Pass for Hospital Handover

Case: ${caseNo}
Patient: ${patientName} (UHID: ${patientUhid})
Hospital: ${hospitalName || 'Not specified'}
Ward: ${ward}
Room: ${room}
Bed: ${bed}
Expected discharge: ${dischargeAt}

Caretaker: ${staffName}
Caretaker mobile: ${staffMobile}
Caretaker ID ref: ${d.staff_ref || 'N/A'}
Shift: ${shift === 'day' ? 'Day Shift (12h)' : shift === 'night' ? 'Night Shift (12h)' : shift}
Provider: ${providerName}

Issued by: Hinduja Home Care Services
Issued at: ${new Date().toLocaleString('en-IN', { dateStyle: 'short', timeStyle: 'short', timeZone: 'Asia/Kolkata' })} IST

This pass authorizes the named caretaker to enter the hospital premises for patient handover. Please verify identity at the security desk.`;

  if (!smtpReady(env)) {
    await logSecurityMail(sql, {
      workspace_id: d.c_workspace_id,
      case_id: d.case_id,
      deployment_id: deploymentId,
      to_address: toAddress,
      subject,
      body,
      status: 'failed',
      error: 'SMTP not configured',
    });
    return { ok: false, error: 'SMTP not configured' };
  }

  const cc = providerEmail ? [providerEmail] : [];

  try {
    await sendMail(env, {
      to: [toAddress],
      cc,
      subject,
      text: body,
    });

    // Update deployment and log success
    await sql`
      update partner_deployments
      set security_mail_sent_at = now(), security_mail_to = ${toAddress}, updated_at = now()
      where id = ${deploymentId}::uuid
    `;

    await logSecurityMail(sql, {
      workspace_id: d.c_workspace_id,
      case_id: d.case_id,
      deployment_id: deploymentId,
      to_address: toAddress,
      subject,
      body,
      status: 'sent',
      error: null,
    });

    // Log interaction
    await sql`
      select log_interaction(
        ${d.case_id}::uuid, 'email', 'outbound', 'system',
        'Security mail sent for hospital handover',
        ${body}
      )
    `;

    return { ok: true };
  } catch (err: unknown) {
    const errMsg = err instanceof Error ? err.message : String(err);
    await logSecurityMail(sql, {
      workspace_id: d.c_workspace_id,
      case_id: d.case_id,
      deployment_id: deploymentId,
      to_address: toAddress,
      subject,
      body,
      status: 'failed',
      error: errMsg,
    });
    return { ok: false, error: errMsg };
  }
}

async function logSecurityMail(sql: Sql, payload: Record<string, unknown>) {
  await sql`
    insert into security_mail_log (workspace_id, case_id, deployment_id, to_address, subject, body, status, error)
    values (
      ${payload.workspace_id as string}::uuid,
      ${payload.case_id as string}::uuid,
      ${payload.deployment_id as string}::uuid,
      ${payload.to_address as string},
      ${payload.subject as string},
      ${payload.body as string},
      ${payload.status as string},
      ${payload.error as string}
    )
  `;
}

export async function resendSecurityMail(env: Env, deploymentId: string) {
  const sql = connect(env);

  // Reset the sent flag to allow resend
  await sql`
    update partner_deployments
    set security_mail_sent_at = null, updated_at = now()
    where id = ${deploymentId}::uuid
  `;

  return sendSecurityMail(env, deploymentId);
}

export async function sendUpdatedSecurityMail(env: Env, deploymentId: string) {
  // For now, just call sendSecurityMail which will send a new mail
  return sendSecurityMail(env, deploymentId);
}