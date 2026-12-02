// Security mail for hospital-pickup caretaker on Home cases
import { connect, asSystem, type Sql } from '../db';
import type { Env } from '../env';

export async function sendSecurityMail(env: Env, deploymentId: string) {
  const sql = connect(env);
  const sys = asSystem(sql);

  // Get deployment with case_item and hospital location
  const { data: dep, error: depErr } = await sys
    .from('partner_deployments')
    .select(`
      id,
      case_id,
      case_item_id,
      staff_name,
      staff_ref,
      shift,
      case_items!inner (
        id,
        case_id,
        service_id,
        duty_location,
        pickup_hospital_location_id,
        pickup_ward,
        pickup_room,
        pickup_bed,
        discharge_at,
        services!inner (name)
      ),
      case_referrals!inner (
        provider_id,
        providers!inner (name, email)
      ),
      cases!inner (
        case_no,
        patient_id,
        patients!inner (full_name, uhid)
      )
    `)
    .eq('id', deploymentId)
    .maybeSingle();

  if (depErr || !dep) {
    console.error('Deployment not found:', deploymentId, depErr);
    return { ok: false, error: 'Deployment not found' };
  }

  const item = dep.case_items;
  if (!item || item.duty_location !== 'hospital') {
    // Not a hospital-pickup duty, nothing to do
    return { ok: true, skipped: true };
  }

  if (dep.security_mail_sent_at) {
    // Already sent
    return { ok: true, skipped: true };
  }

  // Determine recipient
  let toAddress = null;
  let hospitalName = null;
  let ward = item.pickup_ward || '';
  let room = item.pickup_room || '';
  let bed = item.pickup_bed || '';

  if (item.pickup_hospital_location_id) {
    const { data: loc } = await sys
      .from('hospital_locations')
      .select('id, branch, building, floor, ward, security_email')
      .eq('id', item.pickup_hospital_location_id)
      .maybeSingle();
    if (loc?.security_email) {
      toAddress = loc.security_email;
      hospitalName = `${loc.branch} · ${loc.building} · ${loc.floor} · ${loc.ward}`;
      ward = ward || loc.ward;
    }
  }

  // Fallback to workspace setting
  if (!toAddress) {
    const { data: ws } = await sys
      .from('workspaces')
      .select('settings')
      .eq('id', dep.cases.workspace_id)
      .maybeSingle();
    toAddress = ws?.settings?.security_mail_to || null;
    if (ws?.settings?.branches?.includes(hospitalName?.split('·')[0]?.trim() || '')) {
      // Could add branch-specific fallback here if needed
    }
  }

  if (!toAddress) {
    // No recipient configured
    await logSecurityMail(sys, {
      workspace_id: dep.cases.workspace_id,
      case_id: dep.case_id,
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
  const patient = dep.cases.patients;
  const caseNo = dep.cases.case_no;
  const staffName = dep.staff_name || 'Caretaker';
  const staffMobile = dep.staff_ref || '';
  const shift = item.shift || 'day';
  const providerName = dep.case_referrals.providers?.name || '';
  const providerEmail = dep.case_referrals.providers?.email || null;
  const dischargeAt = item.discharge_at ? new Date(item.discharge_at).toLocaleString('en-IN', { dateStyle: 'short', timeStyle: 'short', timeZone: 'Asia/Kolkata' }) : 'TBD';

  const subject = `Security pass: caretaker for patient ${patient.full_name} (${caseNo})`;

  const body = `Security Pass for Hospital Handover

Case: ${caseNo}
Patient: ${patient.full_name} (UHID: ${patient.uhid || 'N/A'})
Hospital: ${hospitalName || 'Not specified'}
Ward: ${ward}
Room: ${room}
Bed: ${bed}
Expected discharge: ${dischargeAt}

Caretaker: ${staffName}
Caretaker mobile: ${staffMobile}
Caretaker ID ref: ${dep.staff_ref || 'N/A'}
Shift: ${shift === 'day' ? 'Day Shift (12h)' : shift === 'night' ? 'Night Shift (12h)' : shift}
Provider: ${providerName}

Issued by: Hinduja Home Care Services
Issued at: ${new Date().toLocaleString('en-IN', { dateStyle: 'short', timeStyle: 'short', timeZone: 'Asia/Kolkata' })} IST

This pass authorizes the named caretaker to enter the hospital premises for patient handover. Please verify identity at the security desk.`;

  // Send mail using the same pattern as patient-followup.ts
  const { sendMail } = await import('./smtp.js');
  const smtpReady = (await import('./smtp.js')).smtpReady;
  if (!smtpReady(env)) {
    await logSecurityMail(sys, {
      workspace_id: dep.cases.workspace_id,
      case_id: dep.case_id,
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
      to: toAddress,
      cc,
      subject,
      text: body,
    });

    // Update deployment and log success
    await sys
      .from('partner_deployments')
      .update({
        security_mail_sent_at: new Date().toISOString(),
        security_mail_to: toAddress,
        updated_at: new Date().toISOString(),
      })
      .eq('id', deploymentId);

    await logSecurityMail(sys, {
      workspace_id: dep.cases.workspace_id,
      case_id: dep.case_id,
      deployment_id: deploymentId,
      to_address: toAddress,
      subject,
      body,
      status: 'sent',
      error: null,
    });

    // Log interaction
    await sys.rpc('log_interaction', {
      p_case: dep.case_id,
      p_channel: 'email',
      p_direction: 'outbound',
      p_actor_label: 'system',
      p_summary: 'Security mail sent for hospital handover',
      p_body: body,
    });

    return { ok: true };
  } catch (err: unknown) {
    const errMsg = err instanceof Error ? err.message : String(err);
    await logSecurityMail(sys, {
      workspace_id: dep.cases.workspace_id,
      case_id: dep.case_id,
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

async function logSecurityMail(sys: Sql, payload: Record<string, unknown>) {
  await sys.from('security_mail_log').insert(payload);
}

export async function resendSecurityMail(env: Env, deploymentId: string) {
  const sql = connect(env);
  const sys = asSystem(sql);

  // Reset the sent flag to allow resend
  await sys
    .from('partner_deployments')
    .update({ security_mail_sent_at: null, updated_at: new Date().toISOString() })
    .eq('id', deploymentId);

  return sendSecurityMail(env, deploymentId);
}

export async function sendUpdatedSecurityMail(env: Env, deploymentId: string) {
  const sql = connect(env);
  const sys = asSystem(sql);

  const { data: dep } = await sys
    .from('partner_deployments')
    .select(`
      id,
      case_id,
      case_item_id,
      staff_name,
      staff_ref,
      shift,
      case_items!inner (
        id,
        case_id,
        service_id,
        duty_location,
        pickup_hospital_location_id,
        pickup_ward,
        pickup_room,
        pickup_bed,
        discharge_at,
        services!inner (name)
      ),
      case_referrals!inner (
        provider_id,
        providers!inner (name, email)
      ),
      cases!inner (
        case_no,
        patient_id,
        patients!inner (full_name, uhid)
      )
    `)
    .eq('id', deploymentId)
    .maybeSingle();

  if (!dep || !dep.case_items || dep.case_items.duty_location !== 'hospital') {
    return { ok: true, skipped: true };
  }

  // Similar to sendSecurityMail but with "UPDATED:" prefix in subject
  // For now, just call sendSecurityMail which will send a new mail
  return sendSecurityMail(env, deploymentId);
}