import { test, expect, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import * as XLSX from 'xlsx';
import { assertLocalTest, blockLive, localUsers, openAs, pick, rpc, select } from './local';

interface Service {
  id: string;
  code: string;
  name: string;
  unit: string;
  category: string;
}

interface ImportRow {
  service_code: string;
  b2c: string | number | null;
  b2b: string | number | null;
}

function workbook(rows: (string | number)[][]) {
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet(rows), 'Prices');
  return {
    name: 'sample-vendor-prices.xlsx',
    mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    buffer: XLSX.write(book, { type: 'buffer', bookType: 'xlsx' }),
  };
}

async function openUpload(page: Page, request: APIRequestContext) {
  await assertLocalTest(request);
  const liveHits = await blockLive(page);
  const pageErrors: string[] = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  const administrator = pick(await localUsers(request), 'administrator');
  const services = await select<Service>(request, administrator, 'services', { active: true }, 'id,code,name,unit,category');
  // Use an unambiguous catalogue name so this test exercises automatic name-to-code resolution.
  const service = services.find((candidate) => candidate.name && candidate.unit
    && services.filter((other) => other.name.trim().toLowerCase() === candidate.name.trim().toLowerCase()
      && other.unit === candidate.unit).length === 1);
  expect(service, 'local catalogue needs one uniquely named service/unit').toBeTruthy();
  const suffix = randomUUID().replaceAll('-', '').slice(0, 12).toUpperCase();
  const vendorCode = `E2E-VPU-${suffix}`;
  const vendorId = await rpc<string>(request, administrator, 'admin_add_vendor', {
    p: { code: vendorCode, name: `Upload sample ${suffix}`, categories: [service!.category] },
  });
  await openAs(page, administrator, '/settings?tab=rates&view=vendor');
  await page.getByRole('combobox', { name: 'Filter vendor', exact: true }).selectOption(vendorId);
  await page.getByRole('button', { name: 'Upload prices', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: new RegExp(`^Upload prices · ${vendorCode}`) });
  await expect(dialog).toBeVisible();
  return { dialog, administrator, service: service!, vendorId, vendorCode, liveHits, pageErrors };
}

function mapping(dialog: Locator, label: string) {
  return dialog.getByRole('combobox', { name: label, exact: true });
}

async function checkFile(page: Page, dialog: Locator) {
  const responsePromise = page.waitForResponse((response) => response.url().endsWith('/api/v1/rpc/vendor_price_import_check'));
  await dialog.getByRole('button', { name: 'Check file', exact: true }).click();
  const response = await responsePromise;
  expect(response.ok()).toBeTruthy();
  const body = await response.json();
  expect(body.data.ok, JSON.stringify(body.data.rows?.map((row: { errors: string[] }) => row.errors))).toBe(true);
  await expect(dialog.getByText('Passed validation', { exact: true })).toBeVisible();
  return response.request().postDataJSON().p_rows as ImportRow[];
}

test('vendor upload opens before a file is selected and handles an empty worksheet', async ({ page, request }) => {
  test.setTimeout(180_000);
  const { dialog, service, liveHits, pageErrors } = await openUpload(page, request);
  await expect(dialog.getByLabel('Vendor price sheet file', { exact: true })).toBeVisible();
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(dialog).not.toBeVisible();
  await page.getByRole('button', { name: 'Upload prices', exact: true }).click();
  await expect(dialog).toBeVisible();
  await dialog.getByLabel('Vendor price sheet file', { exact: true }).setInputFiles({
    name: 'sample-vendor-prices.xlsx',
    mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    buffer: Buffer.alloc(0),
  });
  await expect(page.getByText('Choose a non-empty Excel or CSV file.', { exact: true })).toBeVisible();
  // Reusing the same filename must still fire a fresh upload after a failed read.
  await dialog.getByLabel('Vendor price sheet file', { exact: true }).setInputFiles(workbook([
    ['Service Code', 'Unit', 'Vendor price (B2C)'],
  ]));
  await expect(dialog.getByText('No data rows found in this worksheet.', { exact: true })).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Check file', exact: true })).toBeDisabled();

  await dialog.getByLabel('Vendor price sheet file', { exact: true }).setInputFiles(workbook([
    ['Service/ Equipment', 'Unit', 'Vendor price (B2C)'],
    ...Array.from({ length: 50 }, () => [service.name, service.unit, '125.50']),
    ['Unmatched sample service for manual selection', service.unit, '125.50'],
  ]));
  const laterService = dialog.getByRole('combobox', { name: 'Service for row 52', exact: true });
  await expect(laterService).toBeVisible();
  await laterService.selectOption(service.id);
  await expect(laterService).toHaveValue(service.id);
  const laterRow = dialog.getByRole('row').filter({ has: page.getByRole('combobox', { name: 'Service for row 52', exact: true }) });
  await expect(laterRow.getByRole('cell', { name: service.code, exact: true })).toBeVisible();
  await expect(laterRow.getByText('Selected', { exact: true })).toBeVisible();
  await expect(page.getByText('This screen could not open', { exact: true })).not.toBeVisible();
  expect(pageErrors).toEqual([]);
  expect(liveHits).toEqual([]);
});

test('vendor-name Excel resolves service descriptions, requires a rate type, and invalidates changed checks', async ({ page, request }) => {
  test.setTimeout(180_000);
  const { dialog, service, vendorCode, liveHits, pageErrors } = await openUpload(page, request);
  const vendorHeading = `  ${vendorCode.toLowerCase()} Rate  `;
  await dialog.getByLabel('Vendor price sheet file', { exact: true }).setInputFiles(workbook([
    ['Service/ Equipment', 'Unit', vendorHeading, 'OTHER_VENDOR'],
    [service.name, service.unit, '125.50', '9999.99'],
  ]));
  await expect(mapping(dialog, 'Service Code column')).toHaveValue('');
  await expect(mapping(dialog, 'Service Name column')).toHaveValue('Service/ Equipment');
  await expect(dialog.getByRole('button', { name: 'Check file', exact: true })).toBeDisabled();
  await dialog.getByRole('button', { name: 'Auto-map columns', exact: true }).click();
  await dialog.getByRole('radio', { name: 'This column is B2B (buying rate)', exact: true }).check();
  await expect(dialog.getByRole('button', { name: 'Check file', exact: true })).toBeEnabled();
  const checkedRows = await checkFile(page, dialog);
  expect(checkedRows).toHaveLength(1);
  expect(checkedRows[0].service_code).toBe(service.code);
  expect(checkedRows[0].b2c).toBeNull();
  expect(Number(checkedRows[0].b2b)).toBe(125.5);
  const submit = dialog.getByRole('button', { name: 'Download backup & Submit import', exact: true });
  await expect(submit).toBeVisible();

  await dialog.getByRole('radio', { name: 'This column is B2C (patient selling price)', exact: true }).check();
  await expect(submit).not.toBeVisible();
  const recheckedRows = await checkFile(page, dialog);
  expect(Number(recheckedRows[0].b2c)).toBe(125.5);
  expect(recheckedRows[0].b2b).toBeNull();
  await expect(submit).toBeVisible();
  await mapping(dialog, 'Unit column').selectOption('');
  await expect(submit).not.toBeVisible();
  expect(pageErrors).toEqual([]);
  expect(liveHits).toEqual([]);
});

test('standard Excel keeps selling and buying prices distinct through check and submission, including zero', async ({ page, request }) => {
  test.setTimeout(180_000);
  const { dialog, administrator, service, vendorId, vendorCode, liveHits, pageErrors } = await openUpload(page, request);
  await dialog.getByLabel('Vendor price sheet file', { exact: true }).setInputFiles(workbook([
    ['Service Code', 'Service Name', 'Unit', 'Vendor price (B2C)', 'B2C GST basis', 'Buying rate (B2B)', 'B2B GST basis'],
    [service.code, service.name, service.unit, '725.25', 'incl_gst', 0, 'incl_gst'],
  ]));
  const checkedRows = await checkFile(page, dialog);
  expect(checkedRows).toHaveLength(1);
  expect(Number(checkedRows[0].b2c)).toBe(725.25);
  expect(Number(checkedRows[0].b2b)).toBe(0);

  const submittedPromise = page.waitForResponse((response) => response.url().endsWith('/api/v1/rpc/submit_vendor_price_import'));
  const downloadPromise = page.waitForEvent('download');
  await dialog.getByRole('button', { name: 'Download backup & Submit import', exact: true }).click();
  const response = await submittedPromise;
  expect(response.ok()).toBeTruthy();
  expect((await response.json()).data.ok).toBe(true);
  expect(response.request().postDataJSON().p_rows).toEqual(checkedRows);
  const download = await downloadPromise;
  expect(download.suggestedFilename()).toContain(`Vendor-prices-backup-${vendorCode}`);
  await expect(dialog).not.toBeVisible();

  const offers = await select<{ price: string | number }>(request, administrator, 'vendor_offers',
    { provider_id: vendorId, service_id: service.id, status: 'active' }, 'price');
  const buying = await select<{ rate: string | number }>(request, administrator, 'provider_rates',
    { provider_id: vendorId, service_id: service.id }, 'rate');
  expect(offers).toHaveLength(1);
  expect(Number(offers[0].price)).toBe(725.25);
  expect(buying).toHaveLength(1);
  expect(Number(buying[0].rate)).toBe(0);
  expect(pageErrors).toEqual([]);
  expect(liveHits).toEqual([]);
});
