import { chromium } from '@playwright/test';
import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';

const screenshotsDir = path.resolve('docs/screenshots');
if (!fs.existsSync(screenshotsDir)) {
  fs.mkdirSync(screenshotsDir, { recursive: true });
}

async function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function runCapture() {
  console.log('Starting local API test server...');
  const apiProc = spawn('node', ['cloudflare/test/local.mjs'], {
    stdio: 'inherit',
    shell: process.platform === 'win32'
  });

  console.log('Starting Vite frontend dev server on port 3000...');
  const viteProc = spawn('npx', ['vite', '--port', '3000', '--strictPort'], {
    stdio: 'inherit',
    shell: process.platform === 'win32'
  });

  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();

  console.log('Waiting for API health check at http://localhost:8787/api/v1/health ...');
  let apiHealthy = false;
  for (let i = 0; i < 60; i++) {
    try {
      const res = await page.request.get('http://localhost:8787/api/v1/health', { timeout: 3000 });
      if (res.ok()) {
        apiHealthy = true;
        break;
      }
    } catch {}
    await sleep(2000);
  }

  if (!apiHealthy) {
    console.error('API server did not become healthy within 120 seconds.');
    apiProc.kill();
    viteProc.kill();
    process.exit(1);
  }

  console.log('Waiting for Vite frontend at http://localhost:3000 ...');
  let viteHealthy = false;
  for (let i = 0; i < 60; i++) {
    try {
      const res = await page.request.get('http://localhost:3000', { timeout: 3000 });
      if (res.ok() || res.status() < 500) {
        viteHealthy = true;
        break;
      }
    } catch {}
    await sleep(2000);
  }

  if (!viteHealthy) {
    console.error('Vite dev server did not start within 120 seconds.');
    apiProc.kill();
    viteProc.kill();
    process.exit(1);
  }

  console.log('API and Vite are both healthy! Fetching local users...');
  try {
    const usersRes = await page.request.get('http://localhost:8787/api/v1/local/users');
    const users = await usersRes.json();
    console.log('Found local users:', users.map(u => `${u.full_name} (${u.role})`));

    const agent = users.find(u => u.role === 'agent') || users[0];
    const coordinator = users.find(u => u.role === 'coordinator') || users[0];
    const supervisor = users.find(u => u.role === 'supervisor') || users[0];
    const providerUser = users.find(u => u.role === 'provider') || users[0];

    async function loginAs(user, targetPath) {
      // Set init script so sessionStorage has the picked user before app scripts run
      await context.addInitScript((userId) => {
        sessionStorage.setItem('caredesk-session-user', userId);
      }, user.id);

      await page.goto(`http://localhost:3000${targetPath}`, { waitUntil: 'domcontentloaded' });
      await sleep(4000); // Wait for React app to render data and state
    }

    console.log('Capturing Live Dashboard...');
    await loginAs(supervisor, '/');
    await page.screenshot({ path: path.join(screenshotsDir, 'dashboard.png'), fullPage: true });

    console.log('Capturing Agent Console...');
    await loginAs(agent, '/console');
    await page.screenshot({ path: path.join(screenshotsDir, 'agent-console.png'), fullPage: true });

    console.log('Capturing Cases List...');
    await loginAs(agent, '/cases');
    await page.screenshot({ path: path.join(screenshotsDir, 'cases-list.png'), fullPage: true });

    const casesRes = await page.request.post('http://localhost:8787/api/v1/data/cases', {
      headers: { 'X-Local-User': agent.id },
      data: { op: 'select', cols: 'id', filters: [], limit: 1 }
    });
    const casesBody = await casesRes.json();
    const caseList = casesBody.data || casesBody;
    if (caseList.length > 0) {
      const caseId = caseList[0].id;
      console.log(`Capturing Case Detail for ${caseId}...`);
      await loginAs(coordinator, `/cases/${caseId}`);
      await page.screenshot({ path: path.join(screenshotsDir, 'case-detail.png'), fullPage: true });
    }

    console.log('Capturing Callbacks Queue...');
    await loginAs(agent, '/callbacks');
    await page.screenshot({ path: path.join(screenshotsDir, 'callbacks.png'), fullPage: true });

    console.log('Capturing Rate Card...');
    await loginAs(supervisor, '/rate-card');
    await page.screenshot({ path: path.join(screenshotsDir, 'rate-card.png'), fullPage: true });

    console.log('Capturing Provider Leads...');
    await loginAs(providerUser, '/provider-leads');
    await page.screenshot({ path: path.join(screenshotsDir, 'provider-leads.png'), fullPage: true });

    console.log('All frontend screenshots captured successfully in docs/screenshots/!');

    const htmlReportPath = path.resolve('docs/frontend-screenshots-report.html');
    const pdfReportPath = path.resolve('HHCS_CareDesk_Frontend_Screenshots_Report.pdf');

    const htmlContent = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <title>CareDesk CRM – Frontend Screenshots & Live Case Flow Report</title>
  <style>
    @page { size: A4; margin: 15mm; }
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; color: #1e293b; line-height: 1.4; font-size: 10pt; margin: 0; padding: 0; }
    h1 { font-size: 20pt; color: #0f172a; border-bottom: 3px solid #2563eb; padding-bottom: 6px; margin-bottom: 4px; }
    h2 { font-size: 14pt; color: #1e293b; margin-top: 24px; border-bottom: 1px solid #cbd5e1; padding-bottom: 4px; }
    .subtitle { font-size: 12pt; color: #475569; margin-bottom: 16px; font-weight: 500; }
    .screenshot-card { background: #fff; border: 1px solid #cbd5e1; border-radius: 6px; padding: 12px; margin: 16px 0; page-break-inside: avoid; box-shadow: 0 1px 3px rgba(0,0,0,0.1); }
    .screenshot-title { font-weight: bold; font-size: 11pt; color: #1e293b; margin-bottom: 8px; display: flex; justify-content: space-between; align-items: center; }
    .badge { padding: 2px 8px; font-size: 8pt; border-radius: 10px; background: #dbeafe; color: #1e40af; font-weight: 600; }
    img { width: 100%; height: auto; border: 1px solid #94a3b8; border-radius: 4px; margin-top: 6px; }
    p { margin: 6px 0; }
  </style>
</head>
<body>
  <h1>CareDesk CRM – Frontend Screenshots Report</h1>
  <div class="subtitle">Hindu Home Care Services (HHCS) × SecondMedic · Real UI Captures Across Roles</div>

  <p>This report presents actual UI screenshots captured from the CareDesk CRM frontend across key operational screens and user roles (Agent, Coordinator, Supervisor, Provider).</p>

  <div class="screenshot-card">
    <div class="screenshot-title">1. Live Dashboard & Operations Overview <span class="badge">Supervisor</span></div>
    <p>Real-time overview of active cases, call queues, SLA timers, and team workload.</p>
    <img src="screenshots/dashboard.png" alt="Dashboard Screenshot">
  </div>

  <div class="screenshot-card">
    <div class="screenshot-title">2. Agent Console & New Enquiry Intake <span class="badge">Agent</span></div>
    <p>Intake form for capturing patient details, demographics, address, and service requirements.</p>
    <img src="screenshots/agent-console.png" alt="Agent Console Screenshot">
  </div>

  <div class="screenshot-card">
    <div class="screenshot-title">3. Cases List & Filtering <span class="badge">Agent / Coordinator</span></div>
    <p>Comprehensive list of cases filtered by stage, holder role ("Pending with"), and branch.</p>
    <img src="screenshots/cases-list.png" alt="Cases List Screenshot">
  </div>

  <div class="screenshot-card">
    <div class="screenshot-title">4. Case Detail & Stage Gateway <span class="badge">Coordinator</span></div>
    <p>End-to-end case view showing stage gates, timeline history, rate-card items, and partner selection.</p>
    <img src="screenshots/case-detail.png" alt="Case Detail Screenshot">
  </div>

  <div class="screenshot-card">
    <div class="screenshot-title">5. Callbacks Queue <span class="badge">Agent</span></div>
    <p>Managed follow-up callbacks, persuaded leads, and payment reminder schedules.</p>
    <img src="screenshots/callbacks.png" alt="Callbacks Screenshot">
  </div>

  <div class="screenshot-card">
    <div class="screenshot-title">6. Rate Card & Service Catalogue <span class="badge">Supervisor</span></div>
    <p>Locked service catalogue, equipment rental base rates, B2B provider buying rates, and margins.</p>
    <img src="screenshots/rate-card.png" alt="Rate Card Screenshot">
  </div>

  <div class="screenshot-card">
    <div class="screenshot-title">7. Provider Leads Portal <span class="badge">Provider</span></div>
    <p>Partner-scoped view for external providers (e.g., Book My Medicare) to accept leads and update deployment status.</p>
    <img src="screenshots/provider-leads.png" alt="Provider Leads Screenshot">
  </div>

</body>
</html>
`;

    fs.writeFileSync(htmlReportPath, htmlContent, 'utf8');
    const pdfPage = await browser.newPage();
    await pdfPage.goto(`file://${htmlReportPath}`, { waitUntil: 'domcontentloaded' });
    await pdfPage.pdf({
      path: pdfReportPath,
      format: 'A4',
      printBackground: true,
      margin: { top: '10mm', right: '10mm', bottom: '10mm', left: '10mm' }
    });

    console.log(`Successfully generated frontend screenshot PDF at: ${pdfReportPath}`);

    await browser.close();
    apiProc.kill();
    viteProc.kill();
    process.exit(0);

  } catch (err) {
    console.error('Error during screenshot capture:', err);
    await browser.close();
    apiProc.kill();
    viteProc.kill();
    process.exit(1);
  }
}

runCapture();
