import assert from 'node:assert/strict';
import { execFileSync,spawnSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { chromium, expect } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { freePort,waitReady } from './test-server.mjs';
import project from '../project.json' with { type:'json' };
const image=process.env.NEANDER_TEMPLATE_IMAGE||'neander-app-starter:ci';
const name='starter-check-'+randomUUID(),port=await freePort(),origin=`http://127.0.0.1:${port}`;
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
  for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
    const context = await browser.newContext({ viewport });
    try {
      const retryPage = await context.newPage();
      retryPage.on('pageerror', error => errors.push(error.message));
      let statusReads = 0;
      await retryPage.route('**/api/ledger/setup-status', route => {
        statusReads++;
        return statusReads === 1
          ? route.fulfill({ status: 429, json: { message: 'Too many attempts. Try again shortly.' } })
          : route.fulfill({ status: 200, json: { setupRequired: true } });
      });
      await retryPage.goto(origin);
      const retry = retryPage.getByRole('button', { name: 'Retry setup status' });
      const setup = retryPage.getByRole('button', { name: 'Set up workspace' });
      await expect(retry).toBeVisible();
      await expect(setup).toHaveCount(0);
      assert.ok(await retryPage.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      assert.deepEqual((await new AxeBuilder({ page: retryPage }).analyze()).violations.map(({ id }) => id), []);
      await retryPage.screenshot({ path: `test-results/setup-retry-${viewport.width}.png`, fullPage: true });
      let navigations = 0;
      retryPage.on('framenavigated', frame => { if (frame === retryPage.mainFrame()) navigations++; });
      await retry.focus();
      await retryPage.keyboard.press('Enter');
      await expect(setup).toBeVisible();
      await expect(setup).toBeFocused();
      await expect(retry).toHaveCount(0);
      assert.equal(statusReads, 2);
      assert.equal(navigations, 0);
    } finally {
      await context.close();
    }
  }
  assert.deepEqual(errors, []);
  console.log('PASS: setup status recovers from HTTP 429 through a keyboard retry without navigating.');
  console.log('PASS: built-container health/404, rendered sign-in, static JS, restart and mobile-width smoke. Managed identity and database checks run in the template certification workflow.');
} finally {
  await browser?.close();const result=spawnSync('docker',['rm','--force',name],{stdio:'pipe'});
  if(result.status!==0)throw new Error('Container cleanup failed: '+name);
}
