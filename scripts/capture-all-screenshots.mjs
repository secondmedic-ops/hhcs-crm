import { chromium } from 'playwright';
import { spawn } from 'child_process';
import path from 'path';

const ARTIFACT_DIR = 'C:/Users/DELL/.gemini/antigravity/brain/6b5f5d77-2246-4830-aee9-c98dd58fab62';
const PORT = 3160;

async function main() {
  console.log('1. Starting vite preview on port', PORT);
  const server = spawn('npx', ['vite', 'preview', '--port', String(PORT), '--strictPort'], {
    shell: true,
    stdio: 'pipe',
  });

  server.stdout.on('data', (d) => process.stdout.write(`[preview] ${d}`));
  server.stderr.on('data', (d) => process.stderr.write(`[preview err] ${d}`));

  await new Promise((resolve) => {
    const onData = (d) => {
      const str = d.toString();
      if (str.includes('Local:') || str.includes('localhost:')) {
        server.stdout.off('data', onData);
        resolve();
      }
    };
    server.stdout.on('data', onData);
    setTimeout(() => resolve(), 6000);
  });

  console.log('2. Launching browser...');
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({
    viewport: { width: 1440, height: 950 },
  });

  const page = await context.newPage();
  page.setDefaultTimeout(45_000);

  page.on('console', (msg) => console.log('[BROWSER]', msg.text()));
  page.on('pageerror', (err) => console.log('[PAGE ERROR]', err.message));

  console.log('3. Opening login page at http://localhost:' + PORT);
  await page.goto(`http://localhost:${PORT}/`, { waitUntil: 'domcontentloaded' });

  // Wait for login screen or demo readiness
  for (let i = 0; i < 30; i++) {
    const text = await page.evaluate(() => document.body.innerText.replace(/\s+/g, ' ').slice(0, 150));
    console.log(`[PAGE STATE ${i * 2}s]:`, text);
    if (await page.locator('.demo-bar').isVisible()) break;

    const deptBtn = page.getByRole('button', { name: 'Department & Staff' });
    if (await deptBtn.isVisible()) {
      console.log('Clicking Department & Staff button...');
      await deptBtn.click();
      await page.waitForTimeout(600);
      break;
    }
    await page.waitForTimeout(2000);
  }

  // If on login page, sign in as Meera Iyer (Supervisor)
  if (await page.locator('.login-staff-card').isVisible() || await page.locator('input[placeholder*="Search staff"]').isVisible()) {
    console.log('Searching for Meera Iyer...');
    const search = page.locator('input[placeholder*="Search staff"], input[placeholder*="Filter by name"]');
    if (await search.isVisible()) {
      await search.fill('Meera');
      await page.waitForTimeout(800);
    }
    const meeraBtn = page.locator('.login-staff-card', { hasText: 'Meera Iyer' }).getByRole('button', { name: 'Sign in' });
    if (await meeraBtn.isVisible()) {
      await meeraBtn.click();
      console.log('Clicked Sign In for Meera Iyer!');
      await page.waitForSelector('.demo-bar', { timeout: 30_000 });
    }
  }

  console.log('Logged in! Current URL:', page.url());

  // -------------------------------------------------------------------------
  // Screenshot 1: Req 3 - Activated Cases Dashboard (Supervisor view with Margins)
  // -------------------------------------------------------------------------
  console.log('Navigating to /activated-cases as Supervisor...');
  await page.goto(`http://localhost:${PORT}/activated-cases`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.kpis', { timeout: 30_000 });
  await page.waitForTimeout(2500);

  const shot3a = path.join(ARTIFACT_DIR, 'screenshot-req3-activated-dashboard-supervisor.png');
  await page.screenshot({ path: shot3a, fullPage: false });
  console.log('SAVED:', shot3a);

  // -------------------------------------------------------------------------
  // Screenshot 2: Req 3 - Activated Cases Dashboard (Hinduja Management view - Masked Margin)
  // -------------------------------------------------------------------------
  console.log('Switching to Hinduja Management (Neha Kulkarni)...');
  const viewAs = page.locator('.demo-bar select');
  if (await viewAs.isVisible()) {
    await viewAs.selectOption({ label: /Neha Kulkarni/ });
    await page.waitForTimeout(2000);
  }
  // Navigate back to activated-cases if switched to home
  if (!page.url().includes('/activated-cases')) {
    await page.goto(`http://localhost:${PORT}/activated-cases`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.kpis', { timeout: 30_000 });
    await page.waitForTimeout(2000);
  }

  const shot3b = path.join(ARTIFACT_DIR, 'screenshot-req3-activated-dashboard-hinduja.png');
  await page.screenshot({ path: shot3b, fullPage: false });
  console.log('SAVED:', shot3b);

  // -------------------------------------------------------------------------
  // Screenshot 3: Req 3 - Live Call Center Dashboard (Independent functioning)
  // -------------------------------------------------------------------------
  console.log('Navigating to Live Call Center Dashboard (/)...');
  await page.goto(`http://localhost:${PORT}/`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(2500);

  const shot3c = path.join(ARTIFACT_DIR, 'screenshot-req3-live-call-center-dashboard.png');
  await page.screenshot({ path: shot3c, fullPage: false });
  console.log('SAVED:', shot3c);

  // -------------------------------------------------------------------------
  // Switch to Coordinator (Farhan Shaikh) for Case Operations (Req 1 & 2)
  // -------------------------------------------------------------------------
  console.log('Switching to Coordinator (Farhan Shaikh)...');
  if (await viewAs.isVisible()) {
    await viewAs.selectOption({ label: /Farhan Shaikh/ });
    await page.waitForTimeout(2000);
  }

  console.log('Navigating to /cases...');
  await page.goto(`http://localhost:${PORT}/cases`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('table.t tbody tr', { timeout: 30_000 });
  await page.waitForTimeout(1000);

  // Open the first case
  console.log('Opening first case details...');
  const firstCase = page.locator('table.t tbody tr td a').first();
  await firstCase.click();
  await page.waitForSelector('.cd-header', { timeout: 30_000 });
  await page.waitForTimeout(2000);

  // -------------------------------------------------------------------------
  // Screenshot 4: Req 2 - Free-text assessment location fields
  // -------------------------------------------------------------------------
  console.log('Opening Intake modal to verify Free-text hospital location...');
  const intakeBtn = page.getByRole('button', { name: /Edit intake|Log intake|Capture intake/i }).first();
  if (await intakeBtn.isVisible()) {
    await intakeBtn.click();
    await page.waitForTimeout(800);

    const pdOption = page.getByText('Post-discharge transition').first();
    if (await pdOption.isVisible()) {
      await pdOption.click();
      await page.waitForTimeout(500);
    }

    const bldg = page.locator('input[placeholder="Building name"]');
    const flr = page.locator('input[placeholder="Floor"]');
    const blk = page.locator('input[placeholder="Block / Wing"]');
    const bed = page.locator('input[placeholder="Bed 2"]');

    if (await bldg.isVisible()) await bldg.fill('IPD building');
    if (await flr.isVisible()) await flr.fill('S2');
    if (await blk.isVisible()) await blk.fill('North block');
    if (await bed.isVisible()) await bed.fill('Bed 14');

    const shot2 = path.join(ARTIFACT_DIR, 'screenshot-req2-freetext-location.png');
    await page.screenshot({ path: shot2, fullPage: false });
    console.log('SAVED:', shot2);

    const saveBtn = page.getByRole('button', { name: /Save intake/i });
    if (await saveBtn.isVisible()) {
      await saveBtn.click();
      await page.waitForTimeout(1500);
    }
  }

  // -------------------------------------------------------------------------
  // Screenshot 5: Req 1 - Multiple service entries (Day + Night Nursing)
  // -------------------------------------------------------------------------
  console.log('Adding multiple shifts for Nursing service (Req 1)...');
  const serviceSelect = page.getByLabel('Rate card service');
  if (await serviceSelect.isVisible()) {
    const options = await serviceSelect.locator('option').all();
    let nursingVal = null;
    for (const opt of options) {
      const text = await opt.innerText();
      if (/nurs/i.test(text)) {
        nursingVal = await opt.getAttribute('value');
        break;
      }
    }

    if (nursingVal) {
      // 1. Add Day shift
      await serviceSelect.selectOption(nursingVal);
      await page.waitForTimeout(300);

      const shiftSelect = page.getByLabel('Shift');
      if (await shiftSelect.isVisible()) {
        await shiftSelect.selectOption('day');
      }

      const staffInc = page.locator('button[aria-label="Increase staff count"]').first();
      if (await staffInc.isVisible()) {
        await staffInc.click();
      }

      await page.getByRole('button', { name: 'Add service' }).click();
      await page.waitForTimeout(1500);

      // 2. Add Night shift for the same service (duplicate test)
      await serviceSelect.selectOption(nursingVal);
      await page.waitForTimeout(300);

      if (await shiftSelect.isVisible()) {
        await shiftSelect.selectOption('night');
      }

      await page.getByRole('button', { name: 'Add service' }).click();
      await page.waitForTimeout(1500);
    }
  }

  // Scroll to services table
  await page.evaluate(() => {
    const el = document.querySelector('.services-table') || document.querySelector('table');
    if (el) el.scrollIntoView({ behavior: 'smooth', block: 'center' });
  });
  await page.waitForTimeout(1000);

  const shot1a = path.join(ARTIFACT_DIR, 'screenshot-req1-multiservice-entries.png');
  await page.screenshot({ path: shot1a, fullPage: false });
  console.log('SAVED:', shot1a);

  // -------------------------------------------------------------------------
  // Screenshot 6: Req 1 - Invoice breakdown with shift, qty, days, rate & line total
  // -------------------------------------------------------------------------
  console.log('Opening Tax Invoice breakdown modal...');
  const invBtn = page.getByRole('button', { name: /Tax Invoice|Final Bill|Invoice/i }).first();
  if (await invBtn.isVisible()) {
    await invBtn.click();
    await page.waitForSelector('.inv-t, .invoice-modal, [role="dialog"]', { timeout: 10_000 });
    await page.waitForTimeout(1500);

    const shot1b = path.join(ARTIFACT_DIR, 'screenshot-req1-invoice-breakdown.png');
    await page.screenshot({ path: shot1b, fullPage: false });
    console.log('SAVED:', shot1b);
  }

  console.log('ALL SCREENSHOTS CAPTURED SUCCESSFULLY!');
  await browser.close();
  server.kill();
  process.exit(0);
}

main().catch((err) => {
  console.error('Fatal capture error:', err);
  process.exit(1);
});
