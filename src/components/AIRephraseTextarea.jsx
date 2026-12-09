import { Fragment, useState, useCallback, useEffect } from 'react';
import { aiRephrase } from '../lib/api.js';
import { Button, Textarea, Field, useAction } from './ui.jsx';

/**
 * Reusable text area with manual (original) and AI rephrased sections.
 * - manual: coordinator's original entry (bound to value/onChange, this is what gets saved)
 * - AI: rephrased version produced by the Rephrase button (display only)
 * - saved: when true, the sections start hidden after a save; a "View" button re-opens them
 * - manualLabel / manualHint: heading and hint of the manual box (pass manualHint={null} for no hint)
 */
export function AIRephraseTextarea({
  caseId,
  value,
  onChange,
  label,
  hint,
  placeholder = '',
  maxLength = 2000,
  rows = 3,
  disabled = false,
  rephraseFn,
  saved = false,
  manualLabel = 'Manual (original)',
  manualHint = 'Your original entry',
}) {
  const [manual, setManual] = useState(value || '');
  const [aiText, setAiText] = useState('');
  const [original, setOriginal] = useState(null);
  const [run, busy] = useAction();
  const [error, setError] = useState(null);
  const [collapsed, setCollapsed] = useState(!!saved);

  useEffect(() => {
    setManual(value || '');
  }, [value]);

  useEffect(() => {
    if (saved) setCollapsed(true);
  }, [saved]);

  const doRephrase = useCallback(async () => {
    const before = (manual || '').trim();
    if (!before) return;
    setError(null);
    try {
      const out = await (rephraseFn || ((t) => aiRephrase(caseId, t)))(before);
      if (out?.text && out.text !== before) {
        setOriginal(manual);
        setAiText(out.text);
      } else {
        setAiText(before);
      }
    } catch (e) {
      setError('Rephrase failed: ' + (e?.message || e));
    }
  }, [caseId, manual, rephraseFn]);

  const doUndo = useCallback(() => {
    if (original !== null) {
      setAiText('');
      setOriginal(null);
    }
  }, [original]);

  const handleManualChange = (e) => {
    const v = e.target.value;
    if (v.length <= maxLength) {
      setManual(v);
      onChange(v);
      setOriginal(null);
      setAiText('');
    }
  };

  const toggleView = () => setCollapsed((c) => !c);

  if (collapsed) {
    return (
      <Field label={label} hint={hint}>
        <Button size="xs" kind="ghost" icon="ai" onClick={toggleView} title="View AI & original">
          View AI &amp; original
        </Button>
      </Field>
    );
  }

  return (
    <Field label={label} hint={hint}>
      <div className="row gap-12">
        <div className="grow">
          <Field label={manualLabel} hint={manualHint}>
            <Textarea
              rows={rows}
              maxLength={maxLength}
              value={manual}
              onChange={handleManualChange}
              placeholder={placeholder}
              disabled={disabled}
            />
          </Field>
        </div>
        <div className="grow">
          <Field label="AI rephrased" hint="AI rephrased version of the above">
            <Textarea
              rows={rows}
              maxLength={maxLength}
              value={aiText}
              onChange={(e) => setAiText(e.target.value)}
              placeholder="Rephrased text appears here"
              disabled={disabled}
            />
            <div className="row gap-8 mt-4">
              {!disabled && (
                <Button size="xs" kind="ghost" icon="ai" onClick={doRephrase} disabled={busy || !(manual?.trim())} title="Rephrase with AI">
                  {busy ? 'Rephrasing…' : 'Rephrase'}
                </Button>
              )}
              {original !== null && (
                <Button size="xs" kind="ghost" icon="undo" onClick={doUndo} disabled={busy} title="Undo rephrase">
                  Undo
                </Button>
              )}
            </div>
            {error && <div className="danger-text small mt-4">{error}</div>}
          </Field>
        </div>
      </div>
      {!disabled && (
        <div className="row gap-8 mt-8">
          <Button size="xs" kind="ghost" icon="x" onClick={toggleView} title="Hide sections">
            Hide
          </Button>
        </div>
      )}
    </Field>
  );
}

export default AIRephraseTextarea;
