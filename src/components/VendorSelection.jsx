import { useState } from 'react';
import { rpc } from '../lib/db.js';
import { useLoad } from '../lib/hooks.js';
import { useAuth } from '../lib/auth.jsx';
import { inr, CAT_LABEL } from '../lib/fmt.js';
import { Button, Badge, Skeleton, Modal, Field, Textarea, useToast, useAction } from './ui.jsx';
import Icon from './icons.jsx';

export default function VendorSelection({ c, items = [], canAct = false, onReload }) {
  const { profile } = useAuth();
  const isCoord = profile?.role === 'investigator';
  const toast = useToast();
  const [run, busy] = useAction();
  const matrix = useLoad(() => rpc('case_vendor_matrix', { p_case: c.id }), [c.id], ['case_items', 'cases', 'vendor_offers']);
  const [reasonModal, setReasonModal] = useState(null); // { item, offer, action: 'choose' | 'clear' }
  const [reason, setReason] = useState('');

  const d = matrix.data;
  const loading = matrix.loading;
  const isFrozen = c.stage !== 'enquiry' && c.stage !== 'pricing';
  const editable = canAct && (!isFrozen || c.signoff_at == null);

  const handleChoose = async (item, offer) => {
    if (isFrozen) {
      setReasonModal({ item, offer, action: 'choose' });
      setReason('');
      return;
    }
    await doChoose(item.item_id, offer.offer_id);
  };

  const handleClear = async (item) => {
    if (isFrozen) {
      setReasonModal({ item, action: 'clear' });
      setReason('');
      return;
    }
    await doClear(item.item_id);
  };

  const doChoose = async (itemId, offerId, rsn = null) => {
    const res = await run(async () => {
      await rpc('choose_item_vendor', { p_item: itemId, p_offer: offerId, p_reason: rsn });
      await matrix.reload();
      onReload?.();
    });
    if (res !== undefined) {
      toast.ok('Vendor chosen for service');
      setReasonModal(null);
    }
  };

  const doClear = async (itemId, rsn = null) => {
    const res = await run(async () => {
      await rpc('clear_item_vendor', { p_item: itemId, p_reason: rsn });
      await matrix.reload();
      onReload?.();
    });
    if (res !== undefined) {
      toast.ok('Vendor selection cleared');
      setReasonModal(null);
    }
  };

  const choosePackage = async (providerId) => {
    if (!d?.lines?.length) return;
    await run(async () => {
      for (const line of d.lines) {
        const matching = line.offers?.find((o) => o.provider_id === providerId && (isCoord || o.serves_area !== false));
        if (matching && !matching.is_chosen) {
          await rpc('choose_item_vendor', { p_item: line.item_id, p_offer: matching.offer_id });
        }
      }
      await matrix.reload();
      onReload?.();
    });
    toast.ok('Vendor package selected');
  };

  const chooseCheapest = async () => {
    if (!d?.lines?.length) return;
    await run(async () => {
      for (const line of d.lines) {
        if (!line.offers?.length) continue;
        const eligible = line.offers.filter((o) => isCoord || o.serves_area !== false);
        const cheapest = eligible[0];
        if (cheapest && !cheapest.is_chosen) {
          await rpc('choose_item_vendor', { p_item: line.item_id, p_offer: cheapest.offer_id });
        }
      }
      await matrix.reload();
      onReload?.();
    });
    toast.ok('Cheapest options selected for all lines');
  };

  if (loading && !d) return <Skeleton lines={5} />;
  if (!d || !d.lines || d.lines.length === 0) return null;

  const lines = d.lines;
  const packages = d.vendor_packages || [];
  const allChosen = d.all_chosen;

  return (
    <div className="cd-vendor-selection mt-16 mb-16">
      <div className="row between wrap gap-8 items-center mb-8">
        <div>
          <strong className="upper small">Vendor selection & comparison</strong>
          <div className="tiny muted">
            Every service must have a vendor selected before the quote can be sent. Prices shown are vendor selling rates.
          </div>
        </div>
        <div className="row gap-8 items-center">
          {allChosen ? (
            <Badge kind="ok">All vendors chosen</Badge>
          ) : (
            <Badge kind="warn">Vendors needed ({lines.filter((l) => !l.current_vendor_id).length} unselected)</Badge>
          )}
        </div>
      </div>

      {editable && packages.length > 0 && (
        <div className="row wrap gap-8 mb-12 p-8 bg-subtle radius-4 items-center">
          <span className="tiny muted"><strong>Quick options:</strong></span>
          {packages.map((pkg) => (
            <Button
              key={pkg.provider_id}
              size="xs"
              kind="ghost"
              disabled={busy}
              onClick={() => choosePackage(pkg.provider_id)}
            >
              Choose all {pkg.provider_name} ({inr(pkg.package_total)})
            </Button>
          ))}
          {d.cheapest_total > 0 && (
            <Button
              size="xs"
              kind="ghost"
              disabled={busy}
              onClick={chooseCheapest}
            >
              Choose cheapest mixed ({inr(d.cheapest_total)})
            </Button>
          )}
        </div>
      )}

      <div className="col gap-12">
        {lines.map((line) => {
          const hasChosen = Boolean(line.current_vendor_id);
          const chosenOffer = line.offers?.find((o) => o.is_chosen);

          return (
            <div key={line.item_id} className={`panel p-10 ${!hasChosen ? 'border-warn' : ''}`}>
              <div className="row between wrap gap-8 items-center mb-6">
                <div>
                  <strong>{line.service_name}</strong>{' '}
                  <span className="tiny muted mono">({line.service_code}) · {CAT_LABEL[line.category] || line.category}</span>
                  <span className="small ml-8">
                    Qty: <strong>{line.qty}</strong> {line.unit}{line.period_days ? ` (${line.period_days} days)` : ''}
                  </span>
                </div>
                <div>
                  {hasChosen ? (
                    <div className="row gap-8 items-center">
                      <Badge kind="outline">
                        Selected: {chosenOffer?.provider_name || 'Vendor'}{line.current_vendor_variant ? ` · ${line.current_vendor_variant}` : ''} ({inr(line.current_line_total)})
                      </Badge>
                      {editable && (
                        <Button size="xs" kind="ghost" disabled={busy} onClick={() => handleClear(line)}>
                          Clear
                        </Button>
                      )}
                    </div>
                  ) : (
                    <Badge kind="warn">Select vendor to quote</Badge>
                  )}
                </div>
              </div>

              {line.offers?.length > 0 ? (
                <div className="table-wrap">
                  <table className="table table-compact">
                    <thead>
                      <tr>
                        <th>Vendor</th>
                        <th>Option / Variant</th>
                        <th className="num">Rate</th>
                        <th className="num">Line total</th>
                        <th>Lead time</th>
                        <th style={{ width: 90 }} />
                      </tr>
                    </thead>
                    <tbody>
                      {line.offers.map((opt) => (
                        <tr key={opt.offer_id} className={opt.is_chosen ? 'table-row-selected' : ''}>
                          <td>
                            <strong>{opt.provider_name}</strong>{' '}
                            <span className="tiny muted mono">({opt.provider_code})</span>
                            {' '}{opt.serves_area === false
                              ? <Badge kind="warn">Outside area</Badge>
                              : d.zone_name ? <Badge kind="ok">Serves {d.zone_name}</Badge> : null}
                          </td>
                          <td>{opt.variant || 'Standard'}</td>
                          <td className="num">{inr(opt.price)} / {opt.unit}</td>
                          <td className="num">
                            <strong>{inr(opt.line_total)}</strong>
                          </td>
                          <td className="small">{opt.lead_time_hours ? `${opt.lead_time_hours} hrs` : 'Same day'}</td>
                          <td className="text-right">
                            {opt.is_chosen ? (
                              <Badge kind="ok">Selected</Badge>
                            ) : (
                              editable && (
                                <Button
                                  size="xs"
                                  kind="outline"
                                  disabled={busy || (opt.serves_area === false && !isCoord)}
                                  title={opt.serves_area === false && !isCoord ? 'Outside case zone: only investigator can choose' : undefined}
                                  onClick={() => handleChoose(line, opt)}
                                >
                                  Choose
                                </Button>
                              )
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : (
                <div className="small muted p-8">No active vendor offers found for this service and zone.</div>
              )}
            </div>
          );
        })}
      </div>

      <div className="cd-vendor-footer row between wrap gap-12 mt-12 p-10 bg-subtle radius-4">
        <div className="row wrap gap-16 small">
          {packages.map((pkg) => (
            <div key={pkg.provider_id}>
              {pkg.provider_name}: <strong>{inr(pkg.package_total)}</strong>
            </div>
          ))}
          {d.cheapest_total > 0 && (
            <div>
              Cheapest mixed: <strong>{inr(d.cheapest_total)}</strong>
            </div>
          )}
        </div>
        <div className="small">
          Current quoted total: <strong>{inr(d.current_total)}</strong>
        </div>
      </div>

      {reasonModal && (
        <Modal
          title="Supervisor amendment reason"
          onClose={() => setReasonModal(null)}
          footer={
            <>
              <Button onClick={() => setReasonModal(null)}>Cancel</Button>
              <Button
                kind="primary"
                disabled={busy || reason.trim().length < 5}
                onClick={() => {
                  if (reasonModal.action === 'choose') {
                    doChoose(reasonModal.item.item_id, reasonModal.offer.offer_id, reason.trim());
                  } else {
                    doClear(reasonModal.item.item_id, reason.trim());
                  }
                }}
              >
                Confirm amendment
              </Button>
            </>
          }
        >
          <div className="small muted mb-8">
            This case has advanced past enquiry/pricing or has a signed-off plan. Amending the vendor requires a supervisor audit note (at least 5 characters).
          </div>
          <Field label="Amendment reason">
            <Textarea
              rows={3}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder="e.g. Patient requested switch to Book My Medicare nurse"
            />
          </Field>
        </Modal>
      )}
    </div>
  );
}
