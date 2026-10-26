// Post-service follow-up WhatsApp: three days after the service the patient is usually outside WhatsApp's 24-hour
// window, so T-11 goes as its approved WABA template when Settings > Templates names one, else as plain text.
import { afterEach, expect, test, vi } from 'vitest';
import { deliverPatientFollowup, type PatientFollowupClaim } from '../src/services/patient-followup';
import { sendWhatsApp } from '../src/services/myoperator';
import type { Env } from '../src/env';

vi.mock('../src/services/myoperator', () => ({ sendWhatsApp: vi.fn(async () => ({ skipped: 'WhatsApp not configured' })) }));
vi.mock('../src/services/smtp', () => ({ smtpReady: () => false, sendMail: vi.fn() }));
afterEach(() => vi.mocked(sendWhatsApp).mockClear());

const claim = (template_id: string | null): PatientFollowupClaim => ({ case_id: 'c1', case_no: 'HHC-1', patient_id: 'p1', patient_name: 'Patient',
  caller_name: 'Caller', mobile: '+919800000001', email: null, callback_id: 'cb1', message_text: 'Namaste ...', workspace_id: 'w1', template_id });

test('T-11 goes as its WABA template when one is named', async () => {
  const sql = vi.fn(async () => [{ provider_template_name: 'hhcs_followup_v1' }]);
  await deliverPatientFollowup({} as Env, sql as any, claim('11111111-1111-4111-8111-111111111111'));
  expect(sendWhatsApp).toHaveBeenCalledWith({}, { to: '+919800000001', text: 'Namaste ...', templateName: 'hhcs_followup_v1' }, sql);
});

test('without a template name (or template) it is sent as text', async () => {
  const sql = vi.fn(async () => [{ provider_template_name: null }]);
  await deliverPatientFollowup({} as Env, sql as any, claim('11111111-1111-4111-8111-111111111111'));
  expect(vi.mocked(sendWhatsApp).mock.calls[0][1]).toMatchObject({ templateName: null });
  const none = vi.fn();
  await deliverPatientFollowup({} as Env, none as any, claim(null));
  expect(none).not.toHaveBeenCalled();
  expect(vi.mocked(sendWhatsApp).mock.calls[1][1]).toMatchObject({ templateName: null });
});
