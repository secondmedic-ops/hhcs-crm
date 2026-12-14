// Quote and Terms & Conditions to the customer with online acceptance (4 Dec 2026; Accept only since 11 Dec 2026).
// Same capability pattern as the feedback links (services/feedback.ts): a random 256-bit token, only its SHA-256 in the
// database, the token in the URL #fragment only (never a path, query string or log line), sent back in a POST body.
// Links are single use and expire after 24 hours (workspace setting quote_terms_expiry_hours); a resend supersedes them.
// The SQL side (quote_terms_issue / quote_terms_open / quote_terms_respond) is in 20261204030000_quote_terms_acceptance.
import type { Ctx } from '../api/context';
import type { Env } from '../env';
import { asSystem, connect, readAsUser, type Sql } from '../db';
import { ApiError } from '../domain/errors';
import { json, toResponse } from '../api/http';
import { notifyLive } from './live';
import { hashFeedbackToken } from './feedback';
import { appendBase64, termsAppendix, type TermsLayout, type TermsValues } from '../domain/terms-fill';

const TOKEN = /^[a-f0-9]{64}$/;
export const newQuoteToken = () => Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) => b.toString(16).padStart(2, '0')).join('');
export const hashQuoteToken = hashFeedbackToken;

/** The customer's acceptance page: /quote-response#<token>. */
export function quoteResponseUrl(origin: string, token: string) {
  const url = new URL('/quote-response', origin);
  if (url.protocol !== 'https:' && !['localhost', '127.0.0.1'].includes(url.hostname)) throw new ApiError(503, 'Secure link address (APP_URL) is not configured');
  url.hash = token;
  return url.toString();
}

export const hoursLeft = (expiresAt: string | Date) => Math.max(1, Math.round((new Date(expiresAt).getTime() - Date.now()) / 3600e3));

const esc = (s: string) => s.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]!));

/** A quoted service and the partner the Dispatcher allocated to it (name and phone; SecondMedic shows as Care@Home team). */
export interface QuoteLine { name: string; amount: string; partner?: string | null; phone?: string | null }

const partnerOf = (i: QuoteLine) => (i.partner ? i.partner + (i.phone ? ` (${i.phone})` : '') : '');

/** The quote e-mail: the rendered template with its services as a table (with each service's allocated partner), then
 *  the Accept button and the direct link. */
export function quoteEmail(text: string, accept: string, hours: number, items: QuoteLine[]) {
  // the same text {{services}} becomes in SQL render_template(); lines added together may come in another order there
  const parts = items.map((i) => `${i.name} ₹${i.amount}`);
  const inline = parts.join(', ');
  const first = Math.min(...parts.map((p) => text.indexOf(p)));
  const at = items.length && first >= 0 && parts.every((p) => text.slice(first, first + inline.length).includes(p)) ? first : -1;
  const before = at < 0 ? text : text.slice(0, at).trimEnd();
  const after = at < 0 ? '' : text.slice(at + inline.length).trimStart();
  const lines = items.map((i) => `- ${i.name}: ₹${i.amount}${partnerOf(i) ? ` · Partner: ${partnerOf(i)}` : ''}`).join('\n');
  const plain = (at < 0 ? text : `${before}\n${lines}\n\n${after}`)
    + `\n\nAccept the quotation and Terms & Conditions: ${accept}\nThe link works once, for ${hours} hours.`;
  const para = (s: string) => s.split(/\n{2,}/).map((p) => `<p style="margin:0 0 14px">${esc(p).replace(/\n/g, '<br>')}</p>`).join('');
  const cell = 'border:1px solid #c9d3d6;padding:8px 10px';
  const withPartner = items.some((i) => partnerOf(i));
  const table = `<table cellpadding="0" cellspacing="0" style="border-collapse:collapse;width:100%;max-width:560px;margin:0 0 14px;font-family:Arial,sans-serif;font-size:14px">`
    + `<tr style="background:#e9f1f0"><th align="left" style="${cell}">Service</th>${withPartner ? `<th align="left" style="${cell}">Partner</th>` : ''}<th align="right" style="${cell}">Amount</th></tr>`
    + items.map((i) => `<tr><td style="${cell}">${esc(i.name)}</td>${withPartner ? `<td style="${cell}">${esc(partnerOf(i))}</td>` : ''}<td align="right" style="${cell};white-space:nowrap">₹${esc(i.amount)}</td></tr>`).join('') + `</table>`;
  const html = `<div style="font-family:Arial,sans-serif;font-size:14px;line-height:1.5;color:#1f2a2e">`
    + (at < 0 ? para(text) : para(before) + table + para(after))
    + `<p style="margin:20px 0 10px"><a href="${esc(accept)}" style="display:inline-block;padding:12px 24px;background:#1d6b5c;color:#ffffff;text-decoration:none;font-weight:bold;font-size:15px">Accept quotation</a></p>`
    + `<p style="margin:0;font-size:12px;color:#5b6b70">If the button does not open, use this <a href="${esc(accept)}" style="color:#1d6b5c">direct acceptance link</a>. It works once, for ${hours} hours.</p></div>`;
  return { text: plain, html };
}

/** The WhatsApp quote: the rendered template plus the link line (also appended to the template body so AuthKey's
 *  values-in-template-order extraction finds it). */
export function whatsappWithLink(text: string, templateBody: string | null, url: string, hours: number) {
  const line = (v: string) => `\n\nRead our Terms & Conditions and accept this quote here (valid ${hours} hours): ${v}`;
  return { text: text + line(url), templateBody: templateBody == null ? null : templateBody + line('{{acceptance_link}}') };
}

/** A quotation PDF from the browser (the same generator as "Download Quotation PDF"): base64, a real PDF, small. */
export function checkQuotePdf(b64: unknown): string {
  if (typeof b64 !== 'string' || b64.length < 12 || b64.length > 3_000_000 || !/^[A-Za-z0-9+/=\s]+$/.test(b64)) {
    throw new ApiError(400, 'The quotation PDF is missing. Reload the page and try again');
  }
  let head = '';
  try { head = atob(b64.replace(/\s+/g, '').slice(0, 8)); } catch { /* checked below */ }
  if (!head.startsWith('%PDF')) throw new ApiError(400, 'The quotation PDF is not valid. Reload the page and try again');
  return b64.replace(/\s+/g, '');
}

/** The Terms file with the patient's details filled in (as uploaded when its form is not recognised). The content is a
 *  saved file or its e-mail form; the details are the snapshot taken when the link was issued. */
const appendix = (row: Record<string, any>) => termsAppendix(row.fill_layout as TermsLayout | null, row.fill_values as TermsValues | null);

/** The Terms file of one sent quote, ready to attach (system read: the agent's request already passed quote_terms_issue). */
export async function termsAttachment(sql: Sql, acceptanceId: string) {
  const { result } = await asSystem(sql, (tx) => tx`select td.title, td.mime_b64, td.fill_layout, qa.fill_values
    from quote_acceptances qa join terms_documents td on td.id = qa.terms_document_id where qa.id = ${acceptanceId}::uuid`);
  const t = result[0];
  if (!t) throw new ApiError(409, 'The Terms & Conditions file is missing');
  const extra = appendix(t);
  // named after its title: the name of the uploaded file (drafts, version notes) is not for customers
  return { filename: `${String(t.title || 'Terms and Conditions').replace(/@/g, ' at ')}.pdf`, contentType: 'application/pdf',
    base64: extra ? appendBase64(String(t.mime_b64), extra) : String(t.mime_b64) };
}

export async function markDelivery(c: Ctx, id: string, status: string, error: string | null) {
  const { changed } = await asSystem(c.sql, (tx) => tx`update quote_acceptances set delivery_status = ${status}, delivery_error = ${error} where id = ${id}::uuid`);
  c.changed.push(...changed);
}

/** Staff: the Terms PDF of one version (Settings > Terms & Conditions, and the case screen). RLS: own workspace. */
export async function termsPdf(c: Ctx): Promise<Response> {
  const id = c.params.id;
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw new ApiError(404, 'Terms not found');
  const rows = await readAsUser(c.sql, c.user.id, (tx) => tx`select file_name, content from terms_documents where id = ${id}::uuid`);
  if (!rows.length) throw new ApiError(404, 'Terms not found');
  return pdfResponse(rows[0].content as Uint8Array, String(rows[0].file_name || 'Terms.pdf'));
}

function pdfResponse(bytes: Uint8Array, name: string) {
  return new Response(bytes, { headers: {
    'Content-Type': 'application/pdf',
    'Content-Disposition': `inline; filename="${name.replace(/[^A-Za-z0-9._ -]/g, '_')}"`,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  } });
}

const ERRORS: Record<string, [number, string]> = {
  invalid: [404, 'This link is invalid'],
  answered: [409, 'You have already answered this quotation. Thank you'],
  superseded: [410, 'A newer quotation was sent to you. Please use the link in the latest message'],
  expired: [410, 'This link has expired. Please call us on 080 4936 8621 for a new one'],
};
const plain = (v: unknown, max: number) => typeof v === 'string' && v.length <= max && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(v);

async function readSmallJson(req: Request, limit: number): Promise<any> {
  const length = Number(req.headers.get('content-length') || 0);
  if (length > limit) throw new ApiError(400, 'Request is too long');
  const reader = req.body?.getReader();
  if (!reader) throw new ApiError(400, 'Malformed request');
  const chunks: Uint8Array[] = []; let size = 0;
  while (true) {
    const part = await reader.read();
    if (part.done) break;
    size += part.value.length;
    if (size > limit) { await reader.cancel(); throw new ApiError(400, 'Request is too long'); }
    chunks.push(part.value);
  }
  const bytes = new Uint8Array(size); let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
  try { return JSON.parse(new TextDecoder().decode(bytes)); } catch { throw new ApiError(400, 'Malformed request'); }
}

/** Capability-only endpoints of the public /quote-response page: open (what the quote is), pdf (the Terms), respond. */
export async function publicQuoteTerms(req: Request, env: Env, exec: ExecutionContext, action: 'open' | 'pdf' | 'respond') {
  let sql: Sql | null = null;
  try {
    const body = await readSmallJson(req, 4000);
    if (typeof body?.token !== 'string' || !TOKEN.test(body.token)) throw new ApiError(404, ERRORS.invalid[1]);
    const hash = await hashQuoteToken(body.token);
    if (action === 'respond') {
      const response = body.response;
      // the customer's page only accepts; a customer who declines tells the agent, who records it on the case
      if (response !== 'accepted') throw new ApiError(400, 'Please call us on 080 4936 8621 if you do not wish to accept this quotation');
      if (body.agreed !== true) throw new ApiError(400, 'Tick the box to confirm you have read and accept the Terms & Conditions');
      if (!plain(body.name, 120) || !plain(body.relationship, 60)) throw new ApiError(400, 'Enter your name and relationship to the patient');
    }
    sql = connect(env);
    if (action === 'pdf') {
      const { result } = await asSystem(sql, (tx) => tx`select td.title, td.content, td.fill_layout,
          case when qa.status = 'pending' and qa.expires_at > now() then qa.fill_values end as fill_values
        from quote_acceptances qa join terms_documents td on td.id = qa.terms_document_id where qa.token_hash = ${hash}`);
      if (!result.length) throw new ApiError(404, ERRORS.invalid[1]);
      // the patient's details only while the link can still be used: an old link shows the blank form
      const content = result[0].content as Uint8Array, extra = appendix(result[0]);
      let file = content;
      if (extra) { file = new Uint8Array(content.length + extra.length); file.set(content); file.set(extra, content.length); }
      return pdfResponse(file, `${String(result[0].title || 'Terms and Conditions')}.pdf`);
    }
    const { result, changed } = await asSystem(sql, async (tx) => {
      const [r] = action === 'open'
        ? await tx`select quote_terms_open(${hash}) as r`
        : await tx`select quote_terms_respond(${hash}, ${body.response}, ${body.name ?? null}, ${body.relationship ?? null}, null, null, ${tx.json([])}) as r`; // no partner choice: the Dispatcher allocates (20261214130000)
      return r.r as Record<string, any>;
    });
    if (result.error) {
      const [status, message] = ERRORS[result.error] || [400, String(result.message || 'Request could not be completed')];
      throw new ApiError(status, result.error === 'bad_request' ? String(result.message || message) : message);
    }
    if (changed.length) notifyLive(env, exec, changed);
    return json(result);
  } catch (e) {
    // Never pass database details, typed text or capability tokens to shared error logging.
    return toResponse(e instanceof ApiError ? e : new ApiError(503, 'This page is temporarily unavailable. Please try again'));
  } finally {
    if (sql) exec.waitUntil(sql.end({ timeout: 2 }).catch(() => {}));
  }
}
