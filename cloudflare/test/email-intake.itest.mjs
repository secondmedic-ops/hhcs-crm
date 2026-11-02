export async function emailIntakeApiTests({ call, sql, check, U, ws }) {
  const rpc = (who, fn, args = {}) => call(who, 'POST', `/api/v1/rpc/${fn}`, args);

  // 1. Role refusal for provider login
  const [{ id: heldForProvId }] = await sql`
    insert into inbound_emails (workspace_id, from_address, to_address, subject, text_body, intake_status, intake_reason)
    values (${ws}, 'testprov@example.org', 'customer.support@secondmedic.com', 'Held test for provider', 'Need nursing care', 'held', 'intake_not_on')
    returning id::text
  `;

  const provDecide = await rpc('bmm', 'email_intake_decide', { p_email: heldForProvId, p_action: 'create' });
  check(provDecide.status === 403, 'email_intake_decide: provider login refused with 403', JSON.stringify(provDecide.body));

  // 2. Discard held mail by agent
  const [{ id: discardEmailId }] = await sql`
    insert into inbound_emails (workspace_id, from_address, to_address, subject, text_body, intake_status, intake_reason)
    values (${ws}, 'junk@spam.com', 'customer.support@secondmedic.com', 'Spam subject', 'Spam text message body', 'held', 'excluded:partnership')
    returning id::text
  `;

  const discRes = await rpc('agent', 'email_intake_decide', { p_email: discardEmailId, p_action: 'discard' });
  check(discRes.status === 200 && discRes.body?.data?.ok && discRes.body?.data?.action === 'discard',
    'agent discards held email', JSON.stringify(discRes.body));

  const [discRow] = await sql`select intake_status, decided_by::text from inbound_emails where id = ${discardEmailId}::uuid`;
  check(discRow?.intake_status === 'discarded' && discRow?.decided_by === U.agent,
    'discarded mail updated with status discarded and decided_by set to agent', JSON.stringify(discRow));

  // 3. Workflow test: held mail converted by agent creates enquiry with source_channel='email' and created_by set
  const [{ id: convertEmailId }] = await sql`
    insert into inbound_emails (workspace_id, from_address, to_address, subject, text_body, intake_status, intake_reason)
    values (${ws}, 'patientcare@gmail.com', 'customer.support@secondmedic.com', 'Home care nurse required', 'Need a full-time attendant and nurse for my mother after discharge', 'held', 'intake_not_on')
    returning id::text
  `;

  const convRes = await rpc('agent', 'email_intake_decide', { p_email: convertEmailId, p_action: 'create' });
  check(convRes.status === 200 && convRes.body?.data?.ok && convRes.body?.data?.action === 'create' && !!convRes.body?.data?.case_id,
    'agent converts held email to enquiry', JSON.stringify(convRes.body));

  const caseId = convRes.body?.data?.case_id;
  const [createdCase] = await sql`select id, case_no, source_channel, created_by::text, owner_id::text from cases where id = ${caseId}::uuid`;
  check(createdCase?.source_channel === 'email' && createdCase?.created_by === U.agent,
    'converted email becomes enquiry with source_channel = email and created_by set', JSON.stringify(createdCase));

  const [convEmailRow] = await sql`select intake_status, case_id::text, decided_by::text from inbound_emails where id = ${convertEmailId}::uuid`;
  check(convEmailRow?.intake_status === 'converted' && convEmailRow?.case_id === caseId && convEmailRow?.decided_by === U.agent,
    'converted inbound_emails row updated with status converted, case_id and decided_by set', JSON.stringify(convEmailRow));
}
