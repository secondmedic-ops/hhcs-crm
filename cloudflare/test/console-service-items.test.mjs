import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { test, expect } from 'vitest';
import { Select } from '../../src/components/ui.jsx';
import { buildEnquiryItem } from '../../src/lib/enquiry-items.js';
import { serviceGroup } from '../../src/lib/service-groups.js';

test('rate-card products from all service categories build add-product line items', () => {
  const cases = [
    {
      service: { id: 'manpower', name: 'Caretaker', category: 'eldercare', unit: '12 hours' },
      group: 'manpower',
      input: { shift: 'day', staffCount: 1, days: 15 },
      expected: { shift: 'day', staff_count: 1, period_days: 15, qty: 1 },
    },
    {
      service: { id: 'doctor', name: 'Doctor visit', category: 'visit', unit: 'visit' },
      group: 'doctor_visit',
      input: { qty: 1 },
      expected: { shift: '', staff_count: 1, period_days: null, qty: 1 },
    },
    {
      service: { id: 'equipment', name: 'Wheelchair', category: 'equipment', unit: 'month' },
      group: 'equipment_hire',
      input: { staffCount: 1, days: 15 },
      expected: { shift: '', staff_count: 1, period_days: 15, qty: 1 },
    },
    {
      service: { id: 'diagnostics', name: 'Blood test', category: 'lab', unit: 'test' },
      group: 'diagnostics',
      input: { qty: 1 },
      expected: { shift: '', staff_count: 1, period_days: null, qty: 1 },
    },
  ];

  for (const { service, group, input, expected } of cases) {
    expect(serviceGroup(service)).toBe(group);
    expect(buildEnquiryItem(service, { entryId: `${service.id}-line`, ...input })).toMatchObject({
      entry_id: `${service.id}-line`,
      service_id: service.id,
      ...expected,
    });
  }
});

test('add-product rejects incomplete rate-card data', () => {
  expect(buildEnquiryItem({ id: 'missing-unit', name: 'Caretaker', category: 'eldercare' }, { entryId: 'line' })).toBe(null);
});

test('Select safely renders when an option list is omitted', () => {
  const html = renderToStaticMarkup(React.createElement(Select, { placeholder: 'Select visit time' }));
  expect(html).toContain('Select visit time');
});
