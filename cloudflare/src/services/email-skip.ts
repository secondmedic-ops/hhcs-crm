// Senders whose mail never becomes a case or a timeline entry. Each ingested mail costs about 10 database queries against
// the account's 100,000 a day Hyperdrive budget, and these two senders were about 60% of the inbox (insurer notifications
// and the company's own mail). IMAP still marks the mail seen, so it is not fetched again.
const SKIPPED_DOMAINS = ['sbigeneral.in', 'secondmedic.com'];

export function isSkippedSender(address: string | null | undefined): boolean {
  const domain = String(address || '').toLowerCase().split('@')[1]?.trim();
  return !!domain && SKIPPED_DOMAINS.some((d) => domain === d || domain.endsWith('.' + d));
}
