import { test, expect } from '@playwright/test';
import * as XLSX from 'xlsx';
import { readFileSync } from 'node:fs';
import { assertLocalTest, blockLive, localUsers, openAs, pick } from './local';

test('Agent console loads four categories and can add products from different groups', async ({ page, request }) => {
  test.setTimeout(180_000);
  await assertLocalTest(request);
  const liveHits = await blockLive(page);
  await openAs(page, pick(await localUsers(request), 'agent'), '/console');
  const category = page.getByRole('combobox', { name: 'Rate card service category', exact: true });
  await expect(category).toBeVisible({ timeout: 60_000 });
  await expect(category.locator('option')).toHaveText(['Choose a category', 'Manpower', 'Doctor Visit', 'Equipment Hire', 'Diagnostics']);
  await category.selectOption('equipment_hire');
  const equipment = page.getByRole('combobox', { name: 'Rate card product', exact: true });
  await expect(equipment).toBeEnabled();
  const equipmentOption = equipment.locator('option').nth(1);
  const equipmentId = (await equipmentOption.getAttribute('value'))!;
  await equipment.selectOption(equipmentId);
  await page.getByRole('button', { name: 'Add product', exact: true }).click();
  const selected = page.getByLabel('Selected rate-card products');
  await expect(selected).toBeVisible();
  await category.selectOption('diagnostics');
  const diagnostics = page.getByRole('combobox', { name: 'Rate card product', exact: true });
  await expect(diagnostics).toBeEnabled();
  await diagnostics.selectOption((await diagnostics.locator('option').nth(1).getAttribute('value'))!);
  await page.getByRole('button', { name: 'Add product', exact: true }).click();
  await expect(selected.getByRole('button', { name: /Remove/ })).toHaveCount(2);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(equipment).toBeVisible();
  expect(liveHits).toEqual([]);
});

test('latest four-column Excel uploads into the rate preview without treating Type as Unit or B2B as B2C', async ({ page, request }) => {
  test.setTimeout(180_000);
  await assertLocalTest(request);
  const liveHits = await blockLive(page);
  await openAs(page, pick(await localUsers(request), 'supervisor'), '/settings?tab=rates&view=import');
  const input = page.getByLabel('Rate file', { exact: true });
  let expectedRows = 4;
  if (process.env.REVIEW_RATE_FILE) {
    const workbook = XLSX.read(readFileSync(process.env.REVIEW_RATE_FILE), { type: 'buffer' });
    expectedRows = XLSX.utils.sheet_to_json(workbook.Sheets[workbook.SheetNames[0]]).length;
    await input.setInputFiles(process.env.REVIEW_RATE_FILE);
  } else {
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([
      ['Service/ Equipment', 'Category', 'Type', 'Quotation Start (B2B)'],
      ['Example Nurse', 'Manpower', '12 hours', 1500],
      ['Example Pump', 'Equipment Hire', 'Respiratory', 2000],
      ['Example monitoring 48 hours', 'Diagnostics', '48 Hours', 4000],
      ['Example monitoring 72 hours', 'Diagnostics', '72 Hours', 5000],
    ]), 'Rates');
    await input.setInputFiles({ name: 'latest-rates.xlsx', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      buffer: XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' }) });
  }
  // Field labels in this UI wrap their controls rather than using htmlFor.
  const mapping = (label: string) => page.locator('label.f').filter({ has: page.locator(':scope > span', { hasText: new RegExp(`^${label}$`) }) }).locator('select');
  await expect(mapping('Service/ Equipment')).toHaveValue('0');
  await expect(mapping('Category')).toHaveValue('1');
  await expect(mapping('Type')).toHaveValue('2');
  await expect(mapping('Quotation Start \\(B2B\\)')).toHaveValue('3');
  await expect(mapping('Unit')).toHaveValue('');
  await expect(mapping('B2C Rate')).toHaveValue('');
  await expect(page.getByRole('button', { name: 'Check file', exact: true })).toBeDisabled();
  await expect(page.getByText('Choose whether the B2B rates include GST.', { exact: false })).toBeVisible();
  await page.getByRole('combobox', { name: /^B2B rates/ }).selectOption('excl_gst');
  await page.getByRole('combobox', { name: /^Provider · rows without a provider code/ }).selectOption('*category');
  const isRateCheck = (response: import('@playwright/test').Response) => response.url().endsWith('/batch')
    && JSON.stringify(response.request().postDataJSON()).includes('"fn":"rate_import_check"');
  const checked = page.waitForResponse(isRateCheck);
  await page.getByRole('button', { name: 'Check file', exact: true }).click();
  const response = await checked;
  expect(response.ok()).toBeTruthy();
  const body = await response.json();
  const preview = body.results.find((result: { data?: { rows?: unknown[] } }) => result.data?.rows)?.data;
  expect(preview.rows).toHaveLength(expectedRows);
  expect(preview.rows.every((row: { sell?: { new?: number | null } }) => row.sell?.new == null)).toBeTruthy();
  await page.getByRole('button', { name: /^Review \d+ as new services$/ }).click();
  await page.getByRole('button', { name: /^Use these \d+ services$/ }).click();
  const rechecked = page.waitForResponse(isRateCheck);
  await page.getByRole('button', { name: 'Check again', exact: true }).click();
  const reviewed = await rechecked;
  expect(reviewed.ok()).toBeTruthy();
  const ready = (await reviewed.json()).results.find((result: { data?: { rows?: unknown[] } }) => result.data?.rows)?.data;
  expect(ready.rows).toHaveLength(expectedRows);
  expect(ready.ok, JSON.stringify(ready.file_errors || [])).toBe(true);
  expect(liveHits).toEqual([]);
});
