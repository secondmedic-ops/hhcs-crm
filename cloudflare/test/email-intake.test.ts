import { describe, expect, test } from 'vitest';
import {
  classifyInbound,
  DEFAULT_EMAIL_INTAKE_SETTINGS,
  domainIn,
  cleanEmailBody,
  type EmailIntakeContext,
  type EmailIntakeSettings,
} from '../src/services/email-intake';

describe('classifyInbound pure email intake decisions', () => {
  const baseSettings: EmailIntakeSettings = {
    mode: 'on',
    mailbox: 'customer.support@secondmedic.com',
    own_domains: ['secondmedic.com'],
    blocked_senders: [],
    blocked_domains: [
      'sbigeneral.in', 'googlemail.com', 'justdial.com', 'microsoft.com',
      'tiktok.com', 'zoom.us', '10times.com', 'medprone.com',
      'indiahealth-exhibition.com', 'medboundtimes.com', 'makemytrip.com',
      'airindia.com', 'tataaig.com', 'trendmicro.com', 'alibaba.com',
      'foundit.ai', 'brandshield.com', 'redpoints.com', 'accounts.google.com',
      'getvisitapp.com', 'internationalsos.com',
    ],
  };

  const rateCardTerms = [
    'Nursing visit', 'Fowler bed on rent for 15 days', 'Physiotherapy', 'Doctor home visit',
    'HHCS-BED-01', 'HHCS-NUR-01',
  ];

  const makeMail = (overrides: Record<string, any> = {}) => ({
    from: { address: 'patient@gmail.com', name: 'Patient Sender' },
    to: [{ address: 'customer.support@secondmedic.com', name: 'CareDesk Support' }],
    deliveredTo: 'customer.support@secondmedic.com',
    subject: 'Home care enquiry',
    text: 'Hello, need a nurse at home for my father after discharge from Hinduja, bedridden.',
    headers: [],
    ...overrides,
  });

  // Step 0: Intake switch
  test('mode off rejects any mail with intake_off', () => {
    const ctx: EmailIntakeContext = {
      settings: { ...baseSettings, mode: 'off' },
      rateCardTerms,
    };
    const r = classifyInbound(makeMail(), ctx);
    expect(r.action).toBe('reject');
    expect(r.reason).toBe('intake_off');
  });

  test('To another address rejects with not_intake_mailbox', () => {
    const ctx: EmailIntakeContext = { settings: baseSettings, rateCardTerms };
    const mail = makeMail({
      to: [{ address: 'other@secondmedic.com' }],
      deliveredTo: 'other@secondmedic.com',
    });
    const r = classifyInbound(mail, ctx);
    expect(r.action).toBe('reject');
    expect(r.reason).toBe('not_intake_mailbox');
  });

  // Step 1: Hard reject
  test('from mailer-daemon@googlemail.com, "Delivery Status Notification (Failure)" is rejected', () => {
    const ctx: EmailIntakeContext = { settings: baseSettings, rateCardTerms };
    const mail = makeMail({
      from: { address: 'mailer-daemon@googlemail.com' },
      subject: 'Delivery Status Notification (Failure)',
    });
    const r = classifyInbound(mail, ctx);
    expect(r.action).toBe('reject');
  });

  test('Content-Type: multipart/report from any sender is rejected', () => {
    const ctx: EmailIntakeContext = { settings: baseSettings, rateCardTerms };
    const mail = makeMail({
      from: { address: 'stranger@customdomain.org' },
      headers: [{ key: 'content-type', value: 'multipart/report; report-type=delivery-status' }],
    });
    const r = classifyInbound(mail, ctx);
    expect(r.action).toBe('reject');
    expect(r.reason).toBe('multipart_report');
  });

  test('from wellness.health@sbigeneral.in is rejected (blocked domain / legacy skip)', () => {
    const ctx: EmailIntakeContext = { settings: baseSettings, rateCardTerms };
    const mail = makeMail({ from: { address: 'wellness.health@sbigeneral.in' } });
    const r = classifyInbound(mail, ctx);
    expect(r.action).toBe('reject');
  });

  test('from x@secondmedic.com is rejected (own domain)', () => {
    const ctx: EmailIntakeContext = { settings: baseSettings, rateCardTerms };
    const mail = makeMail({ from: { address: 'x@secondmedic.com' } });
    const r = classifyInbound(mail, ctx);
    expect(r.action).toBe('reject');
    expect(r.reason).toBe('own_domain');
  });

  test('from noreply@justdial.com, or with List-Unsubscribe is rejected', () => {
    const ctx: EmailIntakeContext = { settings: baseSettings, rateCardTerms };
    const mail1 = makeMail({ from: { address: 'noreply@justdial.com' } });
    expect(classifyInbound(mail1, ctx).action).toBe('reject');

    const mail2 = makeMail({
      from: { address: 'newsletter@example.com' },
      headers: [{ key: 'list-unsubscribe', value: '<mailto:unsub@example.com>' }],
    });
    expect(classifyInbound(mail2, ctx).action).toBe('reject');
    expect(classifyInbound(mail2, ctx).reason).toBe('list_header');
  });

  test('from noreply-ai-notification@airindia.com is rejected', () => {
    const ctx: EmailIntakeContext = { settings: baseSettings, rateCardTerms };
    const mail = makeMail({ from: { address: 'noreply-ai-notification@airindia.com' } });
    const r = classifyInbound(mail, ctx);
    expect(r.action).toBe('reject');
  });

  // Step 2: Attach to existing case
  test('subject "Re: HHC-261102-00217 follow up" attaches to matched case', () => {
    const ctx: EmailIntakeContext = {
      settings: baseSettings,
      rateCardTerms,
      matchedCaseId: '4b071853-33e1-4cbf-8e65-276adfe8ff70',
    };
    const mail = makeMail({
      from: { address: 'stranger@example.org' },
      subject: 'Re: HHC-261102-00217 follow up',
    });
    const r = classifyInbound(mail, ctx);
    expect(r.action).toBe('attach');
    expect(r.caseId).toBe('4b071853-33e1-4cbf-8e65-276adfe8ff70');
  });

  test('known patient with an open case writes again attaches', () => {
    const ctx: EmailIntakeContext = {
      settings: baseSettings,
      rateCardTerms,
      matchedCaseId: '3f23a85b-f111-4971-8bc4-9150117c2409',
    };
    const mail = makeMail({
      from: { address: 'knownpatient@gmail.com' },
      subject: 'Question regarding my appointment tomorrow',
      text: 'Could you please confirm if the physiotherapist is coming at 10 AM?',
    });
    const r = classifyInbound(mail, ctx);
    expect(r.action).toBe('attach');
    expect(r.caseId).toBe('3f23a85b-f111-4971-8bc4-9150117c2409');
  });

  // Step 3: Unknown reply or forward
  test('gmail sender, "Re: Order Details", In-Reply-To unknown is held with reply_to_unknown_thread', () => {
    const ctx: EmailIntakeContext = { settings: baseSettings, rateCardTerms };
    const mail = makeMail({
      subject: 'Re: Order Details',
      text: 'Has my medication parcel shipped yet? Order #123456.',
      inReplyTo: '<unknown-thread-id@secondmedic.com>',
    });
    const r = classifyInbound(mail, ctx);
    expect(r.action).toBe('hold');
    expect(r.reason).toBe('reply_to_unknown_thread');
  });

  // Step 4: Exclusions & Inclusions
  test('gmail, "Partnership Collaboration & MoU Proposal ... home care" is held with excluded:partnership', () => {
    const ctx: EmailIntakeContext = { settings: baseSettings, rateCardTerms };
    const mail = makeMail({
      subject: 'Partnership Collaboration & MoU Proposal for Hinduja Home Care Services',
      text: 'We are pleased to propose an institutional tie-up for home care equipment and services.',
    });
    const r = classifyInbound(mail, ctx);
    expect(r.action).toBe('hold');
    expect(r.reason).toBe('excluded:partnership');
  });

  test('gmail, "Business Development Officer (Home Care) application" is held (excluded)', () => {
    const ctx: EmailIntakeContext = { settings: baseSettings, rateCardTerms };
    const mail = makeMail({
      subject: 'Application for Business Development Officer (Home Care)',
      text: 'Please find attached my resume and cv for the home care executive role.',
    });
    const r = classifyInbound(mail, ctx);
    expect(r.action).toBe('hold');
    expect(r.reason).toMatch(/^excluded:/);
  });

  test('gmail, "Do you do home delivery of Inspiral 20mg" is held (excluded:deliver)', () => {
    const ctx: EmailIntakeContext = { settings: baseSettings, rateCardTerms };
    const mail = makeMail({
      subject: 'Medicine enquiry',
      text: 'Do you do home delivery of Inspiral 20mg? Please let me know urgently.',
    });
    const r = classifyInbound(mail, ctx);
    expect(r.action).toBe('hold');
    expect(r.reason).toBe('excluded:deliver');
  });

  test('gmail, "Need a nurse at home for my father after discharge from Hinduja, bedridden" creates a case', () => {
    const ctx: EmailIntakeContext = { settings: baseSettings, rateCardTerms };
    const mail = makeMail({
      subject: 'Need home care nurse',
      text: 'Need a nurse at home for my father after discharge from Hinduja, bedridden. Please call us back.',
    });
    const r = classifyInbound(mail, ctx);
    expect(r.action).toBe('create');
    expect(r.reason).toBe('home_care_request');
  });

  test('gmail, "मेरी माँ के लिए घर पर नर्स चाहिए" creates a case', () => {
    const ctx: EmailIntakeContext = { settings: baseSettings, rateCardTerms };
    const mail = makeMail({
      subject: 'घर पर नर्स सेवा',
      text: 'मेरी माँ के लिए घर पर नर्स चाहिए, कृपया संपर्क करें।',
    });
    const r = classifyInbound(mail, ctx);
    expect(r.action).toBe('create');
    expect(r.reason).toBe('home_care_request');
  });

  test('gmail, body names a rate-card service ("Fowler bed on rent for 15 days") creates a case', () => {
    const ctx: EmailIntakeContext = { settings: baseSettings, rateCardTerms };
    const mail = makeMail({
      subject: 'Equipment request',
      text: 'Hi, we require Fowler bed on rent for 15 days for a patient staying in Mahim.',
    });
    const r = classifyInbound(mail, ctx);
    expect(r.action).toBe('create');
    expect(r.reason).toBe('home_care_request');
  });

  test('mode attach_only, new sender with a clear home-care request holds with intake_not_on', () => {
    const ctx: EmailIntakeContext = {
      settings: { ...baseSettings, mode: 'attach_only' },
      rateCardTerms,
    };
    const mail = makeMail({
      subject: 'Need attendant at home',
      text: 'Need an attendant at home for 12 hours daily for an elderly patient.',
    });
    const r = classifyInbound(mail, ctx);
    expect(r.action).toBe('hold');
    expect(r.reason).toBe('intake_not_on');
  });

  test('body under 20 chars holds with body_too_short', () => {
    const ctx: EmailIntakeContext = { settings: baseSettings, rateCardTerms };
    const mail = makeMail({
      subject: 'Hi',
      text: 'nurse please',
    });
    const r = classifyInbound(mail, ctx);
    expect(r.action).toBe('hold');
    expect(r.reason).toBe('body_too_short');
  });

  test('domainIn helper correctly tests root and subdomains', () => {
    expect(domainIn('sbigeneral.in', ['sbigeneral.in'])).toBe(true);
    expect(domainIn('mail.sbigeneral.in', ['sbigeneral.in'])).toBe(true);
    expect(domainIn('notsbigeneral.in', ['sbigeneral.in'])).toBe(false);
    expect(domainIn(null, ['sbigeneral.in'])).toBe(false);
  });
});
