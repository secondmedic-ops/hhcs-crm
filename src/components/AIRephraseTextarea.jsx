import { Fragment, useState, useCallback } from 'react';
import { aiRephrase } from '../lib/api.js';
import { Button, Textarea, Field, useAction } from './ui.jsx';

/**
 * Reusable text area with AI rephrase button and Undo.
 * - rephraseFn: async function(text) -> { text: string } (default: aiRephrase(caseId, text))
 * - label, hint, placeholder, maxLength, rows: passed to Field/Textarea
 * - disabled: disables the whole field
 * - onChange: called with the current text value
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
}) {
  const [original, setOriginal] = useState(null);
  const [lastRephrased, setLastRephrased] = useState('');
  const [run, busy] = useAction();
  const [error, setError] = useState(null);

  const doRephrase = useCallback(async () => {
    const before = (value || '').trim();
    if (!before) return;
    if (original && before === lastRephrased) return;
    setError(null);
    try {
      const out = await (rephraseFn || ((t) => aiRephrase(caseId, t)))(before);
      if (out?.text && out.text !== before) {
        if (original === null) setOriginal(before);
        setLastRephrased(out.text);
        onChange(out.text);
      } else {
        setOriginal(null);
        setLastRephrased(before);
      }
    } catch (e) {
      setError('Rephrase failed: ' + (e?.message || e));
      // keep text as typed
    }
  }, [caseId, value, original, lastRephrased, onChange, rephraseFn]);

  const doUndo = useCallback(() => {
    if (original !== null) {
      onChange(original);
      setOriginal(null);
      setLastRephrased('');
    }
  }, [original, onChange]);

  const handleChange = (e) => {
    const v = e.target.value;
    if (v.length <= maxLength) {
      onChange(v);
      if (original !== null && v === original) {
        setOriginal(null);
        setLastRephrased('');
      }
    }
  };

  const handleBlur = async () => {
    if (value && value.trim() && !busy && original === null && value.trim() !== lastRephrased) {
      await doRephrase();
    }
  };

  return (
    <Field label={label} hint={hint}>
      <Textarea
        rows={rows}
        maxLength={maxLength}
        value={value || ''}
        onChange={handleChange}
        onBlur={handleBlur}
        placeholder={placeholder}
        disabled={disabled}
      />
      {(original !== null || busy) && (
        <div className="row gap-8 mt-4">
          {original !== null && (
            <Button size="xs" kind="ghost" icon="undo" onClick={doUndo} disabled={busy} title="Undo rephrase">
              Undo
            </Button>
          )}
          {!disabled && (
            <Button size="xs" kind="ghost" icon="ai" onClick={doRephrase} disabled={busy || !(value?.trim())} title="Rephrase with AI">
              {busy ? 'Rephrasing…' : 'Rephrase'}
            </Button>
          )}
        </div>
      )}
      {error && <div className="danger-text small mt-4">{error}</div>}
    </Field>
  );
}

export default AIRephraseTextarea;