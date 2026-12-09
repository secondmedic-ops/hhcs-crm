import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../api.ts';
import { Button, Field, Input, Select, Textarea, Skeleton } from '../components/ui.jsx';

// Customer page behind the single-use quote link (/quote-response#<token>, or #<token>.reject to open on Reject).
// No login: the 256-bit token is the permission, kept in memory only and removed from the address bar at once.
const REASONS = [
  ['price', 'The price is too high'],
  ['timing', 'The timing does not suit us'],
  ['chose_other_provider', 'We chose another provider'],
  ['not_needed', 'The service is no longer needed'],
  ['other', 'Other reason'],
];
const RELATIONS = ['Self', 'Son', 'Daughter', 'Spouse', 'Father', 'Mother', 'Brother', 'Sister', 'Relative', 'Friend', 'Authorised representative'];
const money = (n) => Number(n || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const when = (d) => (d ? new Date(d).toLocaleString('en-IN', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Kolkata' }) : '');

export default function PublicQuoteResponse() {
  const [link] = useState(() => {
    const h = window.location.hash.slice(1);
    return { token: h.replace(/\.reject$/, ''), reject: h.endsWith('.reject') };
  });
  const [state, setState] = useState('loading');
  const [quote, setQuote] = useState(null);
  const [error, setError] = useState('');
  const [mode, setMode] = useState(link.reject ? 'reject' : 'accept');
  const [pdfUrl, setPdfUrl] = useState('');
  const [agreed, setAgreed] = useState(false);
  const [name, setName] = useState('');
  const [relation, setRelation] = useState('');
  const [otherRelation, setOtherRelation] = useState('');
  const [reason, setReason] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(null);
  const [choices, setChoices] = useState({});

  useEffect(() => {
    window.history.replaceState(null, '', '/quote-response');
    let url = '';
    api.quoteTermsOpen(link.token).then((r) => {
      setQuote(r);
      const init = {};
      (r.items || []).forEach((it) => {
        const opts = it.options || [];
        if (opts.length) {
          const keep = it.vendor_offer_id && opts.some((o) => o.offer_id === it.vendor_offer_id);
          init[it.id] = keep ? it.vendor_offer_id : opts[0].offer_id;
        }
      });
      setChoices(init);
      setState(r.state === 'pending' ? 'ready' : r.state);
      api.quoteTermsPdf(link.token).then((res) => res.blob()).then((b) => { url = URL.createObjectURL(b); setPdfUrl(url); }).catch(() => {});
    }).catch((e) => { setError(e.message); setState('unavailable'); });
    return () => { if (url) URL.revokeObjectURL(url); };
  }, [link.token]);

  const relationship = relation === 'Other' ? otherRelation.trim() : relation;
  const needsChoice = (quote?.items || []).some((it) => (it.options || []).length && !choices[it.id]);
  const canAccept = agreed && name.trim().length >= 2 && relationship.length >= 2 && !needsChoice;
  const submit = async (e) => {
    e.preventDefault(); setBusy(true); setError('');
    try {
      const choiceList = Object.entries(choices).map(([item_id, offer_id]) => ({ item_id, offer_id }));
      const answer = mode === 'accept'
        ? { response: 'accepted', agreed, name: name.trim(), relationship, choices: choiceList }
        : { response: 'rejected', reason, note: note.trim() || null };
      const r = await api.quoteTermsRespond(link.token, answer);
      setDone(r.status);
      setState('done');
    } catch (err) {
      setError(err.message);
      if ([404, 409, 410].includes(err.status)) setState('unavailable');
    } finally { setBusy(false); }
  };

  return <main className="feedback-public quote-public">
    <div className="small muted">Hinduja Home Care Services · in association with SecondMedic</div>
    <h1>Your quotation{quote?.case_no ? ` · ${quote.case_no}` : ''}</h1>
    {state === 'loading' && <Skeleton lines={6} />}
    {state === 'done' && <p role="status">{done === 'accepted'
      ? 'Thank you. You have accepted the quotation and the Terms & Conditions. Our care team will contact you to confirm the schedule.'
      : 'Thank you for letting us know. Our care team may call you to see if we can help.'}</p>}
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
              {(it.options || []).length === 1 && <div className="small muted mt-4">Provider: {it.options[0].provider_name}</div>}
              {(it.options || []).length > 1 && <div className="mt-8">
                <Select
                  value={choices[it.id] || ''}
                  onChange={(e) => setChoices((c) => ({ ...c, [it.id]: e.target.value }))}
                  options={(it.options || []).map((o) => [o.offer_id, `${o.provider_name} · Rs. ${money(o.price)}`])}
                />
              </div>}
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
      {(quote.items || []).some((it) => (it.options || []).length > 1) && <p className="small muted">You may choose the provider for each service above. The total payable does not change with your choice.</p>}
      <p className="small">
        {pdfUrl
          ? <a href={pdfUrl} target="_blank" rel="noopener noreferrer">Read the {quote.terms_title || 'Terms & Conditions'} (PDF, version {quote.terms_version})</a>
          : 'Loading the Terms & Conditions…'}
        {' '}· This link works once, until {when(quote.expires_at)}.
      </p>

      <div className="row gap-8 mt-16" role="tablist">
        <Button kind={mode === 'accept' ? 'primary' : ''} icon="check" onClick={() => setMode('accept')}>Accept</Button>
        <Button kind={mode === 'reject' ? 'danger' : ''} icon="x" onClick={() => setMode('reject')}>Reject</Button>
      </div>
      {error && <p role="alert" className="feedback-error">{error}</p>}
      <form onSubmit={submit} className="col gap-12 mt-16">
        {mode === 'accept' ? <>
          <Field label="Name of person accepting" required><Input value={name} onChange={(e) => setName(e.target.value)} maxLength={120} autoComplete="name" /></Field>
          <Field label="Relationship to the patient" hint="Self if you are the patient" required>
            <Select value={relation} onChange={(e) => setRelation(e.target.value)} placeholder="Choose" options={[...RELATIONS, 'Other'].map((r) => [r, r])} />
          </Field>
          {relation === 'Other' && <Field label="Relationship / authority" required><Input value={otherRelation} onChange={(e) => setOtherRelation(e.target.value)} maxLength={60} /></Field>}
          <label className="row gap-8 items-start small">
            <input type="checkbox" checked={agreed} onChange={(e) => setAgreed(e.target.checked)} style={{ marginTop: 3 }} />
            <span>I have read the Terms & Conditions (or had them explained to me) and the quotation above. I accept them and authorise Hinduja and SecondMedic to arrange the confirmed services. I am the patient or am authorised to accept on the patient's behalf.</span>
          </label>
          <Button type="submit" kind="primary" disabled={busy || !canAccept}>{busy ? 'Submitting…' : 'Submit acceptance'}</Button>
        </> : <>
          <Field label="Reason" required><Select value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Choose a reason" options={REASONS} /></Field>
          <Field label="Anything you would like to tell us" hint="optional"><Textarea value={note} onChange={(e) => setNote(e.target.value)} maxLength={500} rows={3} /></Field>
          <Button type="submit" kind="danger" disabled={busy || !reason}>{busy ? 'Submitting…' : 'Submit rejection'}</Button>
        </>}
      </form>
      <p className="small muted mt-16">Please do not include medical details here. For help call 080 4936 8621.</p>
    </>}
    <footer className="row gap-12 mt-16 small"><Link to="/terms">Terms of Service</Link><Link to="/privacy">Privacy Policy</Link></footer>
  </main>;
}
