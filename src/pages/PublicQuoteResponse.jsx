import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../api.ts';
import { Button, Field, Input, Select, Skeleton } from '../components/ui.jsx';

// Customer page behind the single-use quote link (/quote-response#<token>): read the quotation and accept it.
// No login: the 256-bit token is the permission, kept in memory only and removed from the address bar at once.
const RELATIONS = ['Self', 'Son', 'Daughter', 'Spouse', 'Father', 'Mother', 'Brother', 'Sister', 'Relative', 'Friend', 'Authorised representative'];
const money = (n) => Number(n || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const when = (d) => (d ? new Date(d).toLocaleString('en-IN', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Kolkata' }) : '');

// the partner the Dispatcher allocated to the service (SQL case_partner_lines: SecondMedic shows as Care@Home team);
// the customer does not choose one (20261214130000)
const partnerOf = (it) => (it.partner_name ? it.partner_name + (it.partner_phone ? ` · ${it.partner_phone}` : '') : '');

export default function PublicQuoteResponse() {
  // e-mails sent before 11 Dec 2026 also had a Reject link (#<token>.reject): it opens the same page
  const [link] = useState(() => ({ token: window.location.hash.slice(1).replace(/\.reject$/, '') }));
  const [state, setState] = useState('loading');
  const [quote, setQuote] = useState(null);
  const [error, setError] = useState('');
  const [pdfUrl, setPdfUrl] = useState('');
  const [agreed, setAgreed] = useState(false);
  const [name, setName] = useState('');
  const [relation, setRelation] = useState('');
  const [otherRelation, setOtherRelation] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    window.history.replaceState(null, '', '/quote-response');
    let url = '';
    api.quoteTermsOpen(link.token).then((r) => {
      setQuote(r);
      setState(r.state === 'pending' ? 'ready' : r.state);
      api.quoteTermsPdf(link.token).then((res) => res.blob()).then((b) => { url = URL.createObjectURL(b); setPdfUrl(url); }).catch(() => {});
    }).catch((e) => { setError(e.message); setState('unavailable'); });
    return () => { if (url) URL.revokeObjectURL(url); };
  }, [link.token]);

  const relationship = relation === 'Other' ? otherRelation.trim() : relation;
  const canAccept = agreed && name.trim().length >= 2 && relationship.length >= 2;
  const submit = async (e) => {
    e.preventDefault(); setBusy(true); setError('');
    try {
      await api.quoteTermsRespond(link.token, { response: 'accepted', agreed, name: name.trim(), relationship });
      setState('done');
    } catch (err) {
      setError(err.message);
      if ([404, 409, 410].includes(err.status)) setState('unavailable');
    } finally { setBusy(false); }
  };

  return <main className="feedback-public quote-public">
    <div className="small muted">Hinduja Care@Home</div>
    <h1>Your quotation{quote?.case_no ? ` · ${quote.case_no}` : ''}</h1>
    {state === 'loading' && <Skeleton lines={6} />}
    {state === 'done' && <p role="status">Thank you. You have accepted the quotation and the Terms & Conditions. Our care team will contact you to confirm the schedule.</p>}
    {state === 'accepted' && <p role="status">This quotation was accepted on {when(quote?.responded_at)}. Thank you.</p>}
    {state === 'rejected' && <p role="status">This quotation was declined on {when(quote?.responded_at)}. Please call us on 080 4936 8621 if you change your mind.</p>}
    {state === 'expired' && <p role="alert" className="feedback-error">This link has expired. Please call us on 080 4936 8621 for a new one.</p>}
    {state === 'superseded' && <p role="alert" className="feedback-error">A newer quotation was sent to you. Please use the link in the latest message.</p>}
    {state === 'unavailable' && <p role="alert" className="feedback-error">{error || 'This link is invalid.'}</p>}

    {state === 'ready' && quote && <>
      <table className="quote-public-table">
        <thead><tr><th>Service</th><th className="num">Qty</th><th className="num">Amount (Rs.)</th></tr></thead>
        <tbody>
          {(quote.items || []).map((it, i) => <tr key={i}>
            <td>{it.name}
              {partnerOf(it) && <div className="small muted mt-4">Partner: {partnerOf(it)}</div>}
            </td>
            <td className="num">{it.qty}</td><td className="num">{money(it.amount)}</td>
          </tr>)}
        </tbody>
        <tfoot>
          {Number(quote.discount) > 0 && <tr><td colSpan={2}>Discount</td><td className="num">- {money(quote.discount)}</td></tr>}
          {Number(quote.tax) > 0 && <tr><td colSpan={2}>GST</td><td className="num">{money(quote.tax)}</td></tr>}
          <tr><th colSpan={2}>Total payable</th><th className="num">Rs. {money(quote.total)}</th></tr>
        </tfoot>
      </table>
      <p className="small">
        {pdfUrl
          ? <a href={pdfUrl} target="_blank" rel="noopener noreferrer">Read the {quote.terms_title || 'Terms & Conditions'} (PDF, version {quote.terms_version})</a>
          : 'Loading the Terms & Conditions…'}
        {' '}· This link works once, until {when(quote.expires_at)}.
      </p>

      {error && <p role="alert" className="feedback-error">{error}</p>}
      <form onSubmit={submit} className="col gap-12 mt-16">
        <Field label="Name of person accepting" required><Input value={name} onChange={(e) => setName(e.target.value)} maxLength={120} autoComplete="name" /></Field>
        <Field label="Relationship to the patient" hint="Self if you are the patient" required>
          <Select value={relation} onChange={(e) => setRelation(e.target.value)} placeholder="Choose" options={[...RELATIONS, 'Other'].map((r) => [r, r])} />
        </Field>
        {relation === 'Other' && <Field label="Relationship / authority" required><Input value={otherRelation} onChange={(e) => setOtherRelation(e.target.value)} maxLength={60} /></Field>}
        <label className="row gap-8 items-start small">
          <input type="checkbox" checked={agreed} onChange={(e) => setAgreed(e.target.checked)} style={{ marginTop: 3 }} />
          <span>I have read the Terms & Conditions (or had them explained to me) and the quotation above. I accept them and authorise Hinduja Care@Home to arrange the confirmed services. I am the patient or am authorised to accept on the patient's behalf.</span>
        </label>
        <Button type="submit" kind="primary" disabled={busy || !canAccept}>{busy ? 'Submitting…' : 'Accept quotation'}</Button>
      </form>
      <p className="small muted mt-16">Please do not include medical details here. For help call 080 4936 8621.</p>
    </>}
    <footer className="row gap-12 mt-16 small"><Link to="/terms">Terms of Service</Link><Link to="/privacy">Privacy Policy</Link></footer>
  </main>;
}
