// Outbound calls: investigators dial from the phone's own dialer (tel:), every other role keeps
// MyOperator click-to-call. A mobile dial is logged on the case timeline as an outbound mobile
// interaction with no recording (the call never passes through MyOperator).
import { useCallback } from 'react';
import { useAuth } from './auth.jsx';
import { dial } from './api.js';
import { db, q } from './db.js';

const telHref = (number) => {
  let d = String(number || '').replace(/\D/g, '');
  if (d.length === 10) d = '91' + d;
  return d ? `tel:+${d}` : null;
};

export function useDial() {
  const { profile } = useAuth();
  const isInvestigator = profile?.role === 'investigator';
  return useCallback(async (target, number) => {
    if (isInvestigator) {
      const href = telHref(number);
      if (!href) throw new Error('No phone number on this case to dial');
      if (target?.case_id || target?.patient_id) {
        await q(db.from('interactions').insert({
          workspace_id: profile.workspace_id,
          case_id: target.case_id || null,
          patient_id: target.patient_id || null,
          channel: 'mobile',
          direction: 'outbound',
          actor_id: profile.id,
          actor_label: profile.agent_code || profile.full_name || null,
          summary: 'Outbound call attempt via phone dialer',
          meta: { dial_method: 'mobile' },
        })).catch(() => {});
      }
      window.location.href = href;
      return { mobile: true };
    }
    return dial(target);
  }, [isInvestigator, profile]);
}