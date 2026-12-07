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
  service_id: string | null;
  service_code: string;
  b2b: string | null;
  b2b_tax: string | null;
}

function workbook(rows: (string | number)[][]) {
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet(rows), 'Prices');
  return {
    name: 'vendor-b2b-rates.xlsx',
    mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    buffer: XLSX.write(book, { type: 'buffer', bookType: 'xlsx' }),
  };
}

async function createVendorWithService(request: APIRequestContext) {
  await assertLocalTest(request);
  const users = await localUsers(request);
  const administrator = pick(users, 'administrator');
  const services = await select<Service>(request, administrator, 'services', { active: true }, 'id,code,name,unit,category');
  const service = services.find((candidate) => candidate.name && candidate.unit
    && services.filter((other) => other.name.trim().toLowerCase() === candidate.name.trim().toLowerCase()
      && other.unit === candidate.unit).length === 1);
  expect(service, 'local catalogue needs one uniquely named service/unit').toBeTruthy();
  const suffix = randomUUID().replaceAll('-', '').slice(0, 12).toUpperCase();
  const vendorCode = `E2E-VPU-${suffix}`;
  const vendorId = await rpc<string>(request, administrator, 'admin_add_vendor', {
    p: { code: vendorCode, name: `Upload sample ${suffix}`, categories: [service!.category] },
  });
  return { users, administrator, service: service!, vendorId, vendorCode };
}

async function openSetVendorPriceUpload(page: Page, request: APIRequestContext, role: 'administrator' | 'dispatcher' = 'administrator') {
  const { users, administrator, service, vendorId, vendorCode } = await createVendorWithService(request);
  const liveHits = await blockLive(page);
  const pageErrors: string[] = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));

  const actor = pick(users, role);
  await openAs(page, actor, '/settings?tab=rates&view=vendor');

  // With "All vendors" selected, Set vendor price shows Single service only (no Upload Excel tab).
  await page.getByRole('button', { name: 'Set vendor price', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Set vendor price', exact: true });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Upload Excel', exact: true })).not.toBeVisible();
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();

  // Toolbar Upload prices / Download price sheet buttons are removed.
  await page.getByRole('combobox', { name: 'Filter vendor', exact: true }).selectOption(vendorId);
  await expect(page.getByRole('button', { name: 'Upload prices', exact: true })).not.toBeVisible();
  await expect(page.getByRole('button', { name: 'Download price sheet', exact: true })).not.toBeVisible();

  await page.getByRole('button', { name: 'Set vendor price', exact: true }).click();
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: 'Upload Excel', exact: true }).click();
  await expect(dialog.getByText(new RegExp(`${vendorCode}.*B2B buying rates`))).toBeVisible();

  return { dialog, users, administrator, service, vendorId, vendorCode, liveHits, pageErrors };
}

async function checkFile(page: Page, dialog: Locator) {
  const responsePromise = page.waitForResponse((response) => response.url().endsWith('/api/v1/rpc/vendor_price_import_check'));
  await dialog.getByRole('button', { name: /Check (file|again)/ }).click();
  const response = await responsePromise;
  expect(response.ok()).toBeTruthy();
  const body = await response.json();
  expect(body.data.ok, JSON.stringify(body.data.rows?.map((row: { errors: string[] }) => row.errors))).toBe(true);
  await expect(dialog.getByText('Passed validation', { exact: true })).toBeVisible();
  return response.request().postDataJSON().p_rows as ImportRow[];
}

test('Set vendor price Upload Excel extracts Service/Equipment, Category, Type, Vendor price as B2B rates and requires GST basis', async ({ page, request }) => {
  test.setTimeout(180_000);
  const { dialog, administrator, service, vendorId, vendorCode, liveHits, pageErrors } = await openSetVendorPriceUpload(page, request, 'administrator');

  // Empty file validation
  await dialog.getByLabel('Vendor price sheet file', { exact: true }).setInputFiles({
    name: 'empty.xlsx',
    mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    buffer: Buffer.alloc(0),
  });
  await expect(page.getByText('Choose a non-empty Excel or CSV file.', { exact: true })).toBeVisible();

  const allServices = await select<Service>(request, administrator, 'services', { active: true }, 'id,code,name,unit,category');
  const alt = allServices.find((candidate) => candidate.id !== service.id) || service;

  // Excel with a title row above the header row: Service/Equipment | Category | Type | Vendor price
  await dialog.getByLabel('Vendor price sheet file', { exact: true }).setInputFiles(workbook([
    ['Vendor Rate Sheet'],
    ['Service/Equipment', 'Category', 'Type', 'Vendor price'],
    [service.name, 'Manpower', service.unit, '1250.50'],
    ['Unmatched vendor line item', 'Manpower', alt.unit, '950'],
  ]));

  await expect(dialog.getByRole('combobox', { name: 'Service/Equipment column', exact: true })).toHaveValue('0');
  await expect(dialog.getByRole('combobox', { name: 'Vendor price (B2B) column', exact: true })).toHaveValue('3');

  // GST basis must be explicitly chosen before checking
  await expect(dialog.getByRole('button', { name: 'Check file', exact: true })).toBeDisabled();
  await expect(dialog.getByText(/Choose the GST basis for B2B rates/)).toBeVisible();
  await dialog.getByRole('combobox', { name: 'B2B GST basis', exact: true }).selectOption('excl_gst');
  await expect(dialog.getByRole('button', { name: 'Check file', exact: true })).toBeEnabled();

  // Map the unmatched row to an existing catalogue service (no new service creation)
  const unmatchedSelect = dialog.getByRole('combobox', { name: 'Service for row 4', exact: true });
  await expect(unmatchedSelect).toBeVisible();
  await unmatchedSelect.selectOption(alt.id);

  const checkedRows = await checkFile(page, dialog);
  expect(checkedRows).toHaveLength(2);
  expect(checkedRows[0].service_code).toBe(service.code);
  expect(checkedRows[0].b2b).toBe('1250.50');
  expect(checkedRows[0].b2b_tax).toBe('excl_gst');

  const submittedPromise = page.waitForResponse((response) => response.url().endsWith('/api/v1/rpc/submit_vendor_price_import'));
  const downloadPromise = page.waitForEvent('download');
  await dialog.getByRole('button', { name: 'Download backup & Submit import', exact: true }).click();
  const response = await submittedPromise;
  expect(response.ok()).toBeTruthy();
  expect((await response.json()).data.ok).toBe(true);
  const download = await downloadPromise;
  expect(download.suggestedFilename()).toContain(`Vendor-prices-backup-${vendorCode}`);
  await expect(dialog).not.toBeVisible();

  const buying = await select<{ rate: string | number; tax_basis: string }>(
    request,
    administrator,
    'provider_rates',
    { provider_id: vendorId, service_id: service.id, status: 'valid' },
    'rate,tax_basis'
  );
  expect(buying).toHaveLength(1);
  expect(Number(buying[0].rate)).toBe(1250.5);
  expect(buying[0].tax_basis).toBe('excl_gst');
  expect(pageErrors).toEqual([]);
  expect(liveHits).toEqual([]);
});

test('dispatcher can upload B2B Excel inside Set vendor price while supervisor only sees Single service', async ({ page, request }) => {
  test.setTimeout(180_000);
  const { users, administrator, service, vendorId, liveHits, pageErrors } = await openSetVendorPriceUpload(page, request, 'dispatcher');

  await dialogSetAndSubmit();

  async function dialogSetAndSubmit() {
    const dialog = page.getByRole('dialog', { name: 'Set vendor price', exact: true });
    await dialog.getByLabel('Vendor price sheet file', { exact: true }).setInputFiles(workbook([
      ['Service/Equipment', 'Category', 'Type', 'Vendor price'],
      [service.name, 'Manpower', service.unit, '800'],
    ]));
    await dialog.getByRole('combobox', { name: 'B2B GST basis', exact: true }).selectOption('incl_gst');
    await checkFile(page, dialog);
    const submittedPromise = page.waitForResponse((response) => response.url().endsWith('/api/v1/rpc/submit_vendor_price_import'));
    await dialog.getByRole('button', { name: 'Download backup & Submit import', exact: true }).click();
    expect((await submittedPromise).ok()).toBeTruthy();
    await expect(dialog).not.toBeVisible();
  }

  const buying = await select<{ rate: string | number }>(
    request,
    administrator,
    'provider_rates',
    { provider_id: vendorId, service_id: service.id, status: 'valid' },
    'rate'
  );
  expect(buying).toHaveLength(1);
  expect(Number(buying[0].rate)).toBe(800);

  // Supervisor does not see Upload Excel tab inside Set vendor price
  const supervisor = pick(users, 'supervisor');
  await openAs(page, supervisor, '/settings?tab=rates&view=vendor');
  await page.getByRole('combobox', { name: 'Filter vendor', exact: true }).selectOption(vendorId);
  await page.getByRole('button', { name: 'Set vendor price', exact: true }).click();
  const supDialog = page.getByRole('dialog', { name: 'Set vendor price', exact: true });
  await expect(supDialog).toBeVisible();
  await expect(supDialog.getByRole('button', { name: 'Upload Excel', exact: true })).not.toBeVisible();
  expect(pageErrors).toEqual([]);
  expect(liveHits).toEqual([]);
});
