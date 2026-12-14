import { useState } from 'react';
import { db, rpc, q } from '../lib/db.js';
import { useLoad } from '../lib/hooks.js';
import { useAuth } from '../lib/auth.jsx';
import { inr, CAT_LABEL } from '../lib/fmt.js';
import { Button, Badge, Skeleton, Modal, Field, Textarea, Input, Select, useToast, useAction } from './ui.jsx';
import Icon from './icons.jsx';

// canAct: may choose partners (Dispatcher, supervisor); canAsk: may send the case to the Dispatcher to find or change one
export default function PartnerSelection({ c, items = [], canAct = false, canAsk = false, onReload }) {
  const { can } = useAuth();
  // only the Dispatcher (and a supervisor) may put any partner on a service at a typed price; everyone else chooses from
  // the partners' own offers, and a service nobody offers goes to the Dispatcher (no fixed partner)
  const canPickAny = can('dispatcher', 'supervisor');
  const toast = useToast();
  const [run, busy] = useAction();
  const matrix = useLoad(() => rpc('case_partner_matrix', { p_case: c.id }), [c.id], ['case_items', 'cases', 'partner_offers']);
  const providers = useLoad(() => q(db.from('providers').select('id,code,name').is('active', true).order('code')), []);
  const [reasonModal, setReasonModal] = useState(null); // { item, offer, action: 'choose' | 'clear' }
  const [reason, setReason] = useState('');
  const [partnerModalLine, setPartnerModalLine] = useState(null);
  const [customProviderId, setCustomProviderId] = useState('');
  const [customPrice, setCustomPrice] = useState('');
  const [customVariant, setCustomVariant] = useState('Standard');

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
    await doChoose(item.item_id, offer);
  };

  const handleClear = async (item) => {
    if (isFrozen) {
      setReasonModal({ item, action: 'clear' });
      setReason('');
      return;
    }
    await doClear(item.item_id);
  };

  // a partner with only a buying rate (rate_card) is chosen at the Hinduja rate-card price; its buying rate stays hidden
  const pick = (itemId, offer, rsn = null) => (offer.rate_card
    ? rpc('choose_item_rate_partner', { p_item: itemId, p_provider: offer.provider_id, p_reason: rsn })
    : rpc('choose_item_partner', { p_item: itemId, p_offer: offer.offer_id, p_reason: rsn }));

  const doChoose = async (itemId, offer, rsn = null) => {
    const res = await run(async () => {
      await pick(itemId, offer, rsn);
      await matrix.reload();
      onReload?.();
    });
    if (res !== undefined) {
      toast.ok('Partner chosen for service');
      setReasonModal(null);
    }
  };

  const doClear = async (itemId, rsn = null) => {
    const res = await run(async () => {
      await rpc('clear_item_partner', { p_item: itemId, p_reason: rsn });
      await matrix.reload();
      onReload?.();
    });
    if (res !== undefined) {
      toast.ok('Partner selection cleared');
      setReasonModal(null);
    }
  };

  const askDispatcher = async (missing) => {
    const res = await run(async () => {
      await rpc('ask_dispatcher_for_partner', { p_case: c.id, p_note: null });
      await matrix.reload();
      onReload?.();
    });
    if (res !== undefined) toast.ok(missing.length ? 'Sent to the Dispatcher to find a partner for ' + missing.join(', ') : 'Sent to the Dispatcher to check the partners');
  };

  const handleAssignCustom = async (line) => {
    if (!customProviderId || !customPrice) return;
    await run(async () => {
      await rpc('choose_custom_partner', {
        p_item: line.item_id,
        p_provider: customProviderId,
        p_price: Number(customPrice),
        p_variant: customVariant.trim() || 'Standard',
      });
      await matrix.reload();
      onReload?.();
    }, 'Custom partner assigned');
    setPartnerModalLine(null);
    setCustomProviderId('');
    setCustomPrice('');
    setCustomVariant('Standard');
  };

  const choosePackage = async (providerId) => {
    if (!d?.lines?.length) return;
    await run(async () => {
      for (const line of d.lines) {
        const matching = line.offers?.find((o) => o.provider_id === providerId && o.serves_area !== false);
        if (matching && !matching.is_chosen) {
          await pick(line.item_id, matching);
        }
      }
      await matrix.reload();
      onReload?.();
    });
    toast.ok('Partner package selected');
  };

  const chooseCheapest = async () => {
    if (!d?.lines?.length) return;
    await run(async () => {
      for (const line of d.lines) {
        if (!line.offers?.length) continue;
        const eligible = line.offers.filter((o) => o.serves_area !== false);
        const cheapest = eligible[0];
        if (cheapest && !cheapest.is_chosen) {
          await pick(line.item_id, cheapest);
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
  const packages = d.partner_packages || [];
  // Quick options are priced from exactly what each button picks (an offer serving the case's area, the cheapest first),
  // and say how many services they cover: a partner that offers 2 of 4 services must not look cheaper than a mix
  // that covers 3 (12 Dec 2026).
  const servingOffers = (l) => (l.offers || []).filter((o) => o.serves_area !== false)
    .sort((a, b) => Number(a.line_total) - Number(b.line_total));
  const mixed = lines.reduce((m, l) => {
    const best = servingOffers(l)[0];
    return best ? { covered: m.covered + 1, total: m.total + Number(best.line_total || 0) } : m;
  }, { covered: 0, total: 0 });
  const quickPackages = packages.map((pkg) => lines.reduce((m, l) => {
    const best = servingOffers(l).find((o) => o.provider_id === pkg.provider_id);
    return best ? { ...m, covered: m.covered + 1, total: m.total + Number(best.line_total || 0) } : m;
  }, { provider_id: pkg.provider_id, provider_name: pkg.provider_name, covered: 0, total: 0 }))
    .filter((pkg) => pkg.covered > 0)
    .sort((a, b) => b.covered - a.covered || a.total - b.total);
  const allChosen = d.all_chosen;
  const provList = providers.data || [];
  const providerOptions = provList.map((p) => [p.id, p.code + ' - ' + p.name]);
  const providerPlaceholder = providers.loading ? 'Loading providers...' : provList.length === 0 ? 'No active providers found' : 'Select provider';
  // a service with no chosen partner and no offer from a partner serving this area
  const noPartner = (l) => !l.current_partner_id && !(l.offers || []).some((o) => o.serves_area !== false);
  const missing = lines.filter(noPartner).map((l) => l.service_name);
  const withDispatcher = c.pending_with === 'dispatcher';

  return (
    <div className="cd-partner-selection mt-16 mb-16">
      <div className="row between wrap gap-8 items-center mb-8">
        <div>
          <strong className="upper small">Partner selection & comparison</strong>
          <div className="tiny muted">
            The Dispatcher allocates one partner to each service before the quote; the patient sees it on the quote and consent form. Prices shown are partner selling rates.
          </div>
        </div>
        <div className="row gap-8 items-center">
          {allChosen ? (
            <Badge kind="ok">All partners chosen</Badge>
          ) : (
            <Badge kind="warn">Partners needed ({lines.filter((l) => !l.current_partner_id).length} unselected)</Badge>
          )}
          {canAsk && !isFrozen && !withDispatcher && missing.length === 0 && (
            <Button size="xs" kind="ghost" disabled={busy} onClick={() => askDispatcher([])}>Ask Dispatcher to change</Button>
          )}
        </div>
      </div>

      {missing.length > 0 && (
        <div className="row between wrap gap-8 mb-12 p-8 bg-subtle radius-4 items-center">
          <div className="small">
            No partner offers <strong>{missing.join(', ')}</strong>{d.zone_name ? ` in ${d.zone_name}` : ''}.{' '}
            {canPickAny ? 'Find a partner, add its price and choose it below.' : 'The Dispatcher finds a partner and adds its price.'}
          </div>
          {withDispatcher ? (
            <Badge kind="outline">With the Dispatcher</Badge>
          ) : canAsk && !isFrozen && (
            <Button size="xs" kind="primary" disabled={busy} onClick={() => askDispatcher(missing)}>
              Send to Dispatcher
            </Button>
          )}
        </div>
      )}

      {editable && (quickPackages.length > 0 || mixed.covered > 0) && (
        <div className="row wrap gap-8 mb-12 p-8 bg-subtle radius-4 items-center">
          <span className="tiny muted"><strong>Quick options:</strong></span>
          {quickPackages.map((pkg) => (
            <Button
              key={pkg.provider_id}
              size="xs"
              kind="ghost"
              disabled={busy}
              title={pkg.covered < lines.length ? `${pkg.provider_name} offers ${pkg.covered} of the ${lines.length} services here; the others still need a partner` : undefined}
              onClick={() => choosePackage(pkg.provider_id)}
            >
              {pkg.covered === lines.length ? 'Choose all' : 'Choose'} {pkg.provider_name} ({pkg.covered === lines.length ? '' : `${pkg.covered} of ${lines.length} services · `}{inr(pkg.total)})
            </Button>
          ))}
          {mixed.covered > 0 && (
            <Button
              size="xs"
              kind="ghost"
              disabled={busy}
              title="The cheapest partner serving this area for each service"
              onClick={chooseCheapest}
            >
              Choose cheapest mixed ({mixed.covered === lines.length ? '' : `${mixed.covered} of ${lines.length} services · `}{inr(mixed.total)})
            </Button>
          )}
        </div>
      )}

      <div className="col gap-12">
        {lines.map((line) => {
          const hasChosen = Boolean(line.current_partner_id);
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
                        Selected: {chosenOffer?.provider_name || 'Partner'}{line.current_partner_variant ? ` · ${line.current_partner_variant}` : ''} ({inr(line.current_line_total)})
                      </Badge>
                      {editable && (
                        <>
                          <Button size="xs" kind="outline" disabled={busy} onClick={() => {
                            setPartnerModalLine(line);
                            setCustomProviderId(chosenOffer?.provider_id || '');
                            setCustomPrice(line.current_unit_price || '');
                            setCustomVariant('Standard');
                          }}>
                            Change
                          </Button>
                          <Button size="xs" kind="ghost" disabled={busy} onClick={() => handleClear(line)}>
                            Clear
                          </Button>
                        </>
                      )}
                    </div>
                  ) : (
                    <div className="row gap-8 items-center">
                      <Badge kind="warn">Select partner to quote</Badge>
                      {editable && (line.offers?.length > 0 || canPickAny) && (
                        <Button size="xs" kind="outline" disabled={busy} onClick={() => {
                          setPartnerModalLine(line);
                          setCustomProviderId('');
                          setCustomPrice(line.current_unit_price || '');
                          setCustomVariant('Standard');
                        }}>
                          Select partner
                        </Button>
                      )}
                    </div>
                  )}
                </div>
              </div>

              {line.offers?.length > 0 ? (
                <div className="table-wrap">
                  <table className="table table-compact">
                    <thead>
                      <tr>
                        <th>Partner</th>
                        <th>Option / Variant</th>
                        <th className="num">Rate</th>
                        <th className="num">Line total</th>
                        <th>Lead time</th>
                        <th style={{ width: 90 }} />
                      </tr>
                    </thead>
                    <tbody>
                      {line.offers.map((opt) => (
                        <tr key={opt.offer_id || `rate-${opt.provider_id}`} className={opt.is_chosen ? 'table-row-selected' : ''}>
                          <td>
                            <strong>{opt.provider_name}</strong>{' '}
                            <span className="tiny muted mono">({opt.provider_code})</span>
                            {' '}{opt.serves_area === false
                              ? <Badge kind="warn">Outside area</Badge>
                              : opt.area_set === false ? <Badge kind="outline" title="This partner's service areas are not set">Area not set</Badge>
                              : d.zone_name ? <Badge kind="ok">Serves {d.zone_name}</Badge> : null}
                            {opt.rate_card && <> <Badge kind="outline" title="Quoted at the Hinduja rate-card price; the partner's rate is SecondMedic's cost">Rate card</Badge></>}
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
                                  disabled={busy || opt.serves_area === false}
                                  title={opt.serves_area === false ? 'This partner does not serve the case area' : undefined}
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
                <div className="small muted p-8">
                  No partner offers this service yet.{withDispatcher ? ' The Dispatcher is finding one.' : canPickAny ? '' : ' Send the case to the Dispatcher to find one.'}
                </div>
              )}
            </div>
          );
        })}
      </div>

      <div className="cd-partner-footer row between wrap gap-12 mt-12 p-10 bg-subtle radius-4">
        <div className="row wrap gap-16 small">
          {quickPackages.map((pkg) => (
            <div key={pkg.provider_id}>
              {pkg.provider_name}: <strong>{inr(pkg.total)}</strong>
              {pkg.covered < lines.length && <span className="tiny muted"> ({pkg.covered} of {lines.length} services)</span>}
            </div>
          ))}
          {mixed.covered > 0 && (
            <div>
              Cheapest mixed: <strong>{inr(mixed.total)}</strong>
              {mixed.covered < lines.length && <span className="tiny muted"> ({mixed.covered} of {lines.length} services)</span>}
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
                    doChoose(reasonModal.item.item_id, reasonModal.offer, reason.trim());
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
            This case has advanced past enquiry/pricing or has a signed-off plan. Amending the partner requires a supervisor audit note (at least 5 characters).
          </div>
          <Field label="Amendment reason">
            <Textarea
              rows={3}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder="e.g. Patient asked to switch to another partner's nurse"
            />
          </Field>
        </Modal>
      )}

      {partnerModalLine && (
        <Modal
          title={`Select Partner · ${partnerModalLine.service_name}`}
          onClose={() => setPartnerModalLine(null)}
          footer={<Button onClick={() => setPartnerModalLine(null)}>Close</Button>}
        >
          <div className="col gap-12">
            {partnerModalLine.offers?.length > 0 ? (
              <div>
                <div className="small font-weight-600 mb-6">Available partner offers:</div>
                <div className="col gap-6">
                  {partnerModalLine.offers.map((opt) => (
                    <div key={opt.offer_id || `rate-${opt.provider_id}`} className="row between items-center p-8 bg-subtle radius-4">
                      <div>
                        <strong>{opt.provider_name}</strong> ({opt.provider_code}) · {opt.variant || 'Standard'} · <strong>{inr(opt.price)} / {opt.unit}</strong>
                      </div>
                      <Button
                        size="xs"
                        kind={opt.is_chosen ? 'ok' : 'primary'}
                        disabled={busy || opt.is_chosen}
                        onClick={() => {
                          handleChoose(partnerModalLine, opt);
                          setPartnerModalLine(null);
                        }}
                      >
                        {opt.is_chosen ? 'Selected' : 'Choose'}
                      </Button>
                    </div>
                  ))}
                </div>
              </div>
            ) : (
              <div className="small muted">No partner offers this service yet.{canPickAny ? ' Assign a provider below.' : ''}</div>
            )}

            {canPickAny && <div className="pt-8" style={{ borderTop: '1px solid var(--line-2)' }}>
              <div className="small font-weight-600 mb-6">Assign any active provider (sets price & assigns):</div>
              <div className="form-grid">
                <Field label="Provider">
                  <Select
                    value={customProviderId}
                    onChange={(e) => setCustomProviderId(e.target.value)}
                    placeholder={providerPlaceholder}
                    options={providerOptions}
                  />
                </Field>
                <Field label="Selling price (₹)">
                  <Input
                    value={customPrice}
                    onChange={(e) => setCustomPrice(e.target.value)}
                    placeholder="e.g. 1500"
                    type="number"
                  />
                </Field>
                <Field label="Variant / Option">
                  <Input
                    value={customVariant}
                    onChange={(e) => setCustomVariant(e.target.value)}
                    placeholder="e.g. Standard"
                  />
                </Field>
              </div>
              <div className="mt-12">
                <Button
                  kind="primary"
                  size="sm"
                  disabled={busy || !customProviderId || !customPrice}
                  onClick={() => handleAssignCustom(partnerModalLine)}
                >
                  Save offer & assign partner
                </Button>
              </div>
            </div>}
          </div>
        </Modal>
      )}
    </div>
  );
}
