// Pure, zero-DB decision function for incoming email intake.
// Steps are applied in exact order: Step 0 (switch) -> Step 1 (hard reject) -> Step 2 (attach)
// -> Step 3 (unknown reply/forward hold) -> Step 4 (home-care check).

export type IntakeAction = 'reject' | 'attach' | 'hold' | 'create';

export interface IntakeDecision {
  action: IntakeAction;
  reason: string;
  caseId?: string;
}

export interface EmailIntakeSettings {
  mode: 'off' | 'attach_only' | 'on';
  mailbox: string;
  own_domains: string[];
  blocked_senders: string[];
  blocked_domains: string[];
}

export interface EmailIntakeContext {
  settings: EmailIntakeSettings;
  rateCardTerms?: string[];
  matchedCaseId?: string | null;
}

export const DEFAULT_EMAIL_INTAKE_SETTINGS: EmailIntakeSettings = {
  mode: 'off',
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

export const EXCLUSION_TERMS = [
  'partnership', 'collaboration', 'mou', 'proposal', 'invest', 'acquisition',
  'franchise', 'job', 'resume', 'cv', 'hiring', 'recruit', 'vacancy',
  'internship', 'application for', 'register myself', 'seo', 'website',
  'backlink', 'guest post', 'marketing', 'webinar', 'event', 'exhibition',
  'symposium', 'registration successful', 'otp', 'password', 'security alert',
  'unsubscribe', 'invoice', 'subscription', 'order details', 'order id',
  'deliver', 'delivery', 'shipping', 'courier', 'refund', 'cancellation',
  'policy no', 'policy number', 'gmc', 'claim', 'quotation', 'infringement',
  'vulnerab',
];

export const INCLUSION_TERMS = [
  'nurse', 'nursing', 'attendant', 'caretaker', 'care taker', 'caregiver',
  'ayah', 'physio', 'physiotherapy', 'icu at home', 'home icu', 'ventilator',
  'bipap', 'cpap', 'oxygen concentrator', 'oxygen cylinder', 'hospital bed',
  'fowler', 'air mattress', 'wheelchair', 'injection at home', 'iv at home',
  'wound dressing', 'dressing at home', 'catheter', 'ryles', "ryle's",
  'tracheostomy', 'bedsore', 'bed sore', 'bedridden', 'elderly care',
  'elder care', 'post operative care', 'post-operative', 'after discharge',
  'palliative', 'doctor home visit', 'doctor visit at home',
  'sample collection at home', 'home care', 'homecare',
  'नर्स', 'देखभाल', 'घर पर', 'अटेंडेंट', 'केयर टेकर',
];

export function domainIn(domain: string | null | undefined, list: string[]): boolean {
  if (!domain) return false;
  const d = domain.toLowerCase().trim();
  return list.some((item) => {
    const target = item.toLowerCase().trim();
    return d === target || d.endsWith('.' + target);
  });
}

export function getHeader(headers: any, name: string): string | undefined {
  if (!headers) return undefined;
  const target = name.toLowerCase();
  if (Array.isArray(headers)) {
    const found = headers.find((h: any) => String(h.key || h.name || '').toLowerCase() === target);
    return found ? String(found.value || '') : undefined;
  }
  if (typeof headers === 'object') {
    const key = Object.keys(headers).find((k) => k.toLowerCase() === target);
    return key ? String(headers[key] || '') : undefined;
  }
  return undefined;
}

export function cleanEmailBody(text?: string | null, html?: string | null): string {
  let content = String(text || '');
  if (!content && html) {
    content = String(html)
      .replace(/<style[\s\S]*?<\/style>/gi, '')
      .replace(/<script[\s\S]*?<\/script>/gi, '')
      .replace(/<blockquote[\s\S]*?<\/blockquote>/gi, '')
      .replace(/<[^>]+>/g, ' ');
  }

  const lines = content.split(/\r?\n/);
  const kept: string[] = [];
  for (const line of lines) {
    if (/^\s*>/.test(line)) continue;
    if (/^\s*On\s+.+wrote:\s*$/i.test(line)) break;
    if (/^\s*--\s*$/.test(line)) break;
    kept.push(line);
  }
  return kept.join('\n').trim();
}

/** Pure classification of an incoming email. */
export function classifyInbound(mail: any, ctx: EmailIntakeContext): IntakeDecision {
  const s = ctx.settings || DEFAULT_EMAIL_INTAKE_SETTINGS;
  const mailbox = String(s.mailbox || '').toLowerCase().trim();

  // --------------------------------------------------------------------------
  // Step 0: Intake switch (default OFF)
  // --------------------------------------------------------------------------
  if (s.mode === 'off') {
    return { action: 'reject', reason: 'intake_off' };
  }

  // To / Delivered-To check
  if (mailbox) {
    let toMatched = false;
    const delivered = String(mail.deliveredTo || getHeader(mail.headers, 'delivered-to') || '').toLowerCase();
    if (delivered.includes(mailbox)) toMatched = true;

    if (!toMatched && Array.isArray(mail.to)) {
      toMatched = mail.to.some((t: any) => String(t.address || t || '').toLowerCase().includes(mailbox));
    }
    if (!toMatched) {
      const headerTo = String(getHeader(mail.headers, 'to') || '').toLowerCase();
      if (headerTo.includes(mailbox)) toMatched = true;
    }

    if (!toMatched) {
      return { action: 'reject', reason: 'not_intake_mailbox' };
    }
  }

  // --------------------------------------------------------------------------
  // Step 1: Hard reject (never stored, never a case)
  // --------------------------------------------------------------------------
  const from = String(mail.from?.address || (typeof mail.from === 'string' ? mail.from : '')).toLowerCase().trim();
  const [localPart = '', fromDomain = ''] = from.split('@');

  // a. Own mail
  if ((mailbox && from === mailbox) || domainIn(fromDomain, s.own_domains || [])) {
    return { action: 'reject', reason: 'own_domain' };
  }

  // b. Automated by headers
  const autoSubmitted = getHeader(mail.headers, 'auto-submitted');
  if (autoSubmitted && autoSubmitted.toLowerCase().trim() !== 'no') {
    return { action: 'reject', reason: 'auto_submitted' };
  }

  const precedence = getHeader(mail.headers, 'precedence');
  if (precedence && ['bulk', 'list', 'junk', 'auto_reply'].includes(precedence.toLowerCase().trim())) {
    return { action: 'reject', reason: 'precedence_' + precedence.toLowerCase().trim() };
  }

  if (getHeader(mail.headers, 'list-id') || getHeader(mail.headers, 'list-unsubscribe')) {
    return { action: 'reject', reason: 'list_header' };
  }

  if (
    getHeader(mail.headers, 'x-autoreply') ||
    getHeader(mail.headers, 'x-autorespond') ||
    getHeader(mail.headers, 'x-auto-response-suppress')
  ) {
    return { action: 'reject', reason: 'auto_response_header' };
  }

  const contentType = getHeader(mail.headers, 'content-type') || mail.contentType;
  if (contentType && String(contentType).toLowerCase().trim().startsWith('multipart/report')) {
    return { action: 'reject', reason: 'multipart_report' };
  }

  const returnPath = getHeader(mail.headers, 'return-path') || mail.returnPath;
  if (returnPath && String(returnPath).trim() === '<>') {
    return { action: 'reject', reason: 'return_path_empty' };
  }

  // c. System sender address
  const systemSenderRe = /^(mailer-daemon|postmaster|bounces?|no[-_.]?reply|do[-_.]?not[-_.]?reply|notifications?|alerts?|newsletters?|marketing|news|updates|mailer|automated)([+._-].*)?$/i;
  if (systemSenderRe.test(localPart) || from.includes('noreply') || from.includes('no-reply')) {
    return { action: 'reject', reason: 'system_sender' };
  }

  // d. Blocked domain or address
  const blockedSenders = (s.blocked_senders || []).map((x) => x.toLowerCase().trim());
  if (blockedSenders.includes(from)) {
    return { action: 'reject', reason: 'blocked_sender' };
  }
  if (domainIn(fromDomain, s.blocked_domains || [])) {
    return { action: 'reject', reason: 'blocked_domain' };
  }

  // --------------------------------------------------------------------------
  // Step 2: Attach to an existing case (never a new case)
  // --------------------------------------------------------------------------
  if (ctx.matchedCaseId) {
    return { action: 'attach', reason: 'case_match', caseId: ctx.matchedCaseId };
  }

  // --------------------------------------------------------------------------
  // Step 3: Unknown reply or forward, so hold
  // --------------------------------------------------------------------------
  const subject = String(mail.subject || '').trim();
  const isReplyOrForward =
    !!mail.inReplyTo ||
    !!mail.references ||
    /^(re|fwd|fw)\s*:/i.test(subject);

  if (isReplyOrForward) {
    return { action: 'hold', reason: 'reply_to_unknown_thread' };
  }

  // --------------------------------------------------------------------------
  // Step 4: Create a case only for a clear home-care request
  // --------------------------------------------------------------------------
  const cleaned = cleanEmailBody(mail.text, mail.html);
  if (cleaned.length < 20) {
    return { action: 'hold', reason: 'body_too_short' };
  }

  const checkText = `${subject} ${cleaned}`.toLowerCase();

  // Exclusion check: exclusion always beats inclusion
  for (const term of EXCLUSION_TERMS) {
    const t = term.toLowerCase();
    // Word/phrase boundary or substring check
    if (checkText.includes(t)) {
      return { action: 'hold', reason: `excluded:${term}` };
    }
  }

  // Inclusion check: active rate-card services or home-care terms
  const extraTerms = (ctx.rateCardTerms || []).map((t) => t.toLowerCase().trim()).filter(Boolean);
  const allInclusions = [...INCLUSION_TERMS, ...extraTerms];

  const matchedInclusion = allInclusions.find((term) => {
    const t = term.toLowerCase();
    return checkText.includes(t);
  });

  if (!matchedInclusion) {
    return { action: 'hold', reason: 'no_home_care_terms' };
  }

  if (s.mode !== 'on') {
    return { action: 'hold', reason: 'intake_not_on' };
  }

  return { action: 'create', reason: 'home_care_request' };
}
