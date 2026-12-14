import assert from 'node:assert/strict';
import { execFileSync,spawnSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { chromium, expect } from '@playwright/test';
import { freePort,waitReady } from './test-server.mjs';
import project from '../project.json' with { type:'json' };
const image=process.env.NEANDER_TEMPLATE_IMAGE||'neander-app-starter:ci';
const name='starter-check-'+randomUUID(),port=await freePort(),origin=`http://127.0.0.1:${port}`;

async function verifyJournalRejection(page) {
  const journal = {
    id: randomUUID(), book_date: '2026-09-30', memo: 'Opening balance walkthrough',
    created_by: 'fixture-preparer', posted_at: null, rejected_at: null, batch_id: null,
    lines: [{ account: '1000', cents: '1000' }, { account: '3000', cents: '-1000' }],
  };
  const attachment = { id: randomUUID(), name: 'support.txt', size: 8 };
  // The route test covers the real transition. This fixture supplies both states to the built UI.
  const responses = {
    'setup-status': { setupRequired: false },
    workspace: { name: 'Test workspace', uid: 'fixture-reviewer', role: 'reviewer' },
    accounts: [], journals: [journal], team: [], statements: [], 'journal-batches': [], departments: [], attachments: [attachment],
  };
  await page.route('**/api/ledger/**', async route => {
    const action = new URL(route.request().url()).pathname.split('/').at(-1);
    if (route.request().method() === 'GET' && Object.hasOwn(responses, action)) {
      await route.fulfill({ json: responses[action] });
    } else {
      await route.fallback();
    }
  });

  await page.setViewportSize({ width: 1280, height: 900 });
  await page.reload();
  const openJournal = page.getByRole('button', { name: journal.memo, exact: true });
  const row = page.getByRole('row').filter({ has: openJournal });
  const detail = page.getByRole('region', { name: 'Record details', exact: true });
  const post = detail.getByRole('button', { name: 'Post journal', exact: true });
  const upload = detail.getByRole('button', { name: 'Attach file', exact: true });
  const evidence = detail.getByRole('link', { name: attachment.name, exact: true });
  await expect(row.getByRole('cell', { name: 'Draft', exact: true })).toBeVisible();
  await openJournal.click();
  await expect(detail.getByText('Draft', { exact: true })).toBeVisible();
  await expect(post).toBeVisible();

  responses.workspace = { ...responses.workspace, uid: 'fixture-controller', role: 'controller' };
  await page.reload();
  await openJournal.click();
  await expect(upload).toBeVisible();
  await expect(evidence).toBeVisible();

  journal.rejected_at = '2026-09-30T12:00:00.000Z';
  await page.reload();
  await expect(row.getByRole('cell', { name: 'Rejected', exact: true })).toBeVisible();
  await openJournal.click();
  await expect(detail.getByText('Rejected', { exact: true })).toBeVisible();
  await expect(post).toHaveCount(0);
  await expect(upload).toHaveCount(0);
  await expect(evidence).toBeVisible();
}

let browser;
try {
  execFileSync('docker',['run','--detach','--name',name,'--publish',`127.0.0.1:${port}:8080`,image],{stdio:'pipe'});
  await waitReady(origin);
  const response=await fetch(origin+'/api/health');assert.deepEqual(await response.json(),{status:'ok'});
  assert.equal((await fetch(origin+'/api/missing')).status,404);
  browser=await chromium.launch({headless:true});const page=await browser.newPage();const errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  await page.goto(origin,{waitUntil:'networkidle'});
  assert.equal(await page.title(),project.name);await page.getByRole('heading',{name:'Sign in'}).waitFor();
  const assets=await page.locator('script[src]').evaluateAll(nodes=>nodes.map(n=>n.getAttribute('src')));
  assert.ok(assets.some(s=>s.startsWith('/_next/static/')));
  for(const asset of assets){const r=await fetch(new URL(asset,origin));assert.equal(r.status,200);}
  mkdirSync('test-results',{recursive:true});await page.screenshot({path:'test-results/desktop.png',fullPage:true});
  await page.setViewportSize({width:390,height:844});assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  await page.screenshot({path:'test-results/mobile.png',fullPage:true});assert.deepEqual(errors,[]);
  execFileSync('docker',['restart',name],{stdio:'pipe'});await waitReady(origin);await page.reload();await page.getByRole('heading',{name:'Sign in'}).waitFor();
  await verifyJournalRejection(page);
  assert.deepEqual(errors, []);
  console.log('PASS: built-container health/404, rendered sign-in, static JS, restart, mobile-width smoke and refreshed journal rejection state. Managed identity and database checks run in the template certification workflow.');
} finally {
  await browser?.close();const result=spawnSync('docker',['rm','--force',name],{stdio:'pipe'});
  if(result.status!==0)throw new Error('Container cleanup failed: '+name);
}
