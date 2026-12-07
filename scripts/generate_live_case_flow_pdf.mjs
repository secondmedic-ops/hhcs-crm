import { chromium } from '@playwright/test';
import fs from 'fs';
import path from 'path';

const htmlPath = path.resolve('docs/case-flow-report.html');
const outputPath = path.resolve('HHCS_CareDesk_Live_Case_Flow_Report.pdf');

async function generatePDF() {
  if (!fs.existsSync(htmlPath)) {
    console.error('HTML report not found at ' + htmlPath);
    process.exit(1);
  }

  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  
  await page.goto('file://' + htmlPath, { waitUntil: 'networkidle' });
  await page.pdf({
    path: outputPath,
    format: 'A4',
    printBackground: true,
    margin: { top: '15mm', right: '15mm', bottom: '15mm', left: '15mm' }
  });

  await browser.close();
  console.log('Successfully generated PDF report at: ' + outputPath);
}

generatePDF().catch(err => {
  console.error('Error generating PDF:', err);
  process.exit(1);
});
