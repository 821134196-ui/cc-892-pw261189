/**
 * Browser smoke test: drives the real console through the whole scenario and
 * asserts on visible state. Requires a Chromium that Playwright can launch:
 *
 *   npx playwright install chromium
 *   node test/ui.test.mjs            # expects the server on :4173
 *
 * Playwright is intentionally not a dependency of the app; the test skips
 * cleanly when it cannot be resolved.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

const URL = process.env.UI_URL ?? 'http://127.0.0.1:4173/';

let chromium = null;
try {
  ({ chromium } = await import('playwright'));
} catch {
  chromium = null;
}

const skip = chromium ? false : 'playwright not installed';

async function withPage(fn, { theme = 'light' } = {}) {
  const browser = await chromium.launch();
  const page = await browser.newPage({
    viewport: { width: 1440, height: 1200 },
    colorScheme: theme === 'dark' ? 'dark' : 'light',
  });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text());
  });
  try {
    await page.goto(URL, { waitUntil: 'networkidle' });
    await fn(page);
    assert.deepEqual(errors, [], 'no console errors');
  } finally {
    await browser.close();
  }
}

test('initial render has five online nodes and five live keys', { skip }, async () => {
  await withPage(async (page) => {
    assert.equal(await page.textContent('h1'), '墓碑操作台');
    assert.equal(await page.locator('#nodes .node').count(), 5);
    for (const id of ['alpha', 'beta', 'gamma', 'delta', 'epsilon']) {
      await page.locator(`#nodes .node[data-node="${id}"]`).waitFor();
    }
    assert.equal(await page.locator('#nodes .node[data-status="offline"]').count(), 0);
    const live = page.locator('.kpi', { hasText: '存活键' }).locator('.kpi-value');
    assert.equal((await live.textContent()).trim(), '5');
    assert.equal(await page.locator('#matrix-body tr').count(), 5);
  });
});

test('guided scenario reaches every step and ends without a resurrected value', { skip }, async () => {
  await withPage(async (page) => {
    await page.click('#btn-scenario-next');
    await page.waitForTimeout(50);
    for (let i = 2; i <= 9; i += 1) {
      await page.click('#btn-scenario-next');
      await page.waitForTimeout(30);
    }
    const state = await page.evaluate(() => {
      const { runner, cluster } = window.__console;
      return {
        index: runner.index,
        steps: runner.steps.map((s) => ({ id: s.id, tone: runner.results[s.id]?.tone })),
        read: cluster.read('inventory:7003', { quiet: true }).verdict,
        collected: cluster.keys['inventory:7003']?.collected ?? null,
      };
    });
    assert.equal(state.index, 9);
    // `rejoin` is deliberately critical: a stale value coming back is the
    // dangerous outcome the demo is meant to surface, not a failed step.
    assert.deepEqual(
      state.steps.map((s) => [s.id, s.tone]),
      [
        ['baseline', 'good'],
        ['offline', 'warn'],
        ['delete', 'warn'],
        ['read-all', 'good'],
        ['gc-early', 'good'],
        ['gc-late', 'good'],
        ['rejoin', 'crit'],
        ['repair', 'good'],
        ['collect', 'good'],
      ],
    );
    assert.equal(state.read, 'collected');
    assert.ok(state.collected?.safe);
    assert.equal(await page.locator('#scenario-next').count(), 0);
    assert.match(await page.textContent('#scenario-progress'), /演示完成/);
    assert.equal(await page.locator('.step[data-state="done"]').count(), 9);
  });
});

test('the early GC attempt is refused and says why', { skip }, async () => {
  await withPage(async (page) => {
    // Offline delta, delete the key, then try to reclaim it immediately.
    await page.click('#nodes .node[data-node="delta"] button');
    await page.fill('#ops-key', 'inventory:7003');
    await page.click('#btn-delete');
    await page.click('#btn-sweep');
    await page.waitForTimeout(50);

    const reason = await page.textContent('#gc-list .gc-reason');
    assert.match(reason, /保留期|未同步/);
    const state = await page.evaluate(() => ({
      tombstones: window.__console.cluster.planGC().length,
      collected: window.__console.cluster.gcStats.collected,
      unsafe: window.__console.cluster.unsafeCollections,
    }));
    assert.equal(state.tombstones, 1, 'tombstone survived the refused sweep');
    assert.equal(state.collected, 0);
    assert.equal(state.unsafe, 0);

    // Even far past retention, the offline ack still blocks it.
    await page.evaluate(() => window.__console.cluster.advance(120000));
    await page.click('#btn-sweep');
    await page.waitForTimeout(50);
    const after = await page.evaluate(() => ({
      tombstones: window.__console.cluster.planGC().length,
      collected: window.__console.cluster.gcStats.collected,
      reason: window.__console.cluster.planGC()[0].reason,
    }));
    assert.equal(after.tombstones, 1);
    assert.equal(after.collected, 0);
    assert.match(after.reason, /时间不能替代副本确认/);
  });
});

test('matrix shows stale value on a rejoined replica and repair overwrites it', { skip }, async () => {
  await withPage(async (page) => {
    await page.click('#nodes .node[data-node="delta"] button');
    await page.click('#btn-delete');
    await page.click('#nodes .node[data-node="delta"] button'); // rejoin
    await page.waitForTimeout(30);

    const row = page.locator('#matrix-body tr', { hasText: 'inventory:7003' });
    assert.match(await row.textContent(), /37 件/, 'stale value still visible after rejoin');

    await page.selectOption('#read-node', 'delta');
    await page.click('#btn-read-one');
    await page.waitForTimeout(40);
    assert.match(await page.textContent('#readout .verdict'), /读取成功/);
    assert.match(await page.textContent('#readout'), /旧值/);

    await page.click('#btn-repair-key');
    await page.waitForTimeout(40);
    const rowAfter = await page.locator('#matrix-body tr', { hasText: 'inventory:7003' });
    assert.doesNotMatch(await rowAfter.textContent(), /37 件/);
    assert.match(await rowAfter.textContent(), /墓碑/);
  });
});

test('the unsafe collector demonstrates resurrection', { skip }, async () => {
  await withPage(async (page) => {
    await page.click('#nodes .node[data-node="delta"] button');
    await page.click('#btn-delete');
    await page.evaluate(() => window.__console.cluster.advance(60000));
    await page.click('#btn-sweep-unsafe');
    await page.locator('#confirm-bar').waitFor();
    assert.match(await page.textContent('#confirm-text'), /未确认/);
    await page.click('#confirm-yes');
    await page.click('#nodes .node[data-node="delta"] button'); // rejoin
    await page.waitForTimeout(40);

    const verdict = await page.evaluate(() => window.__console.cluster.read('inventory:7003', { quiet: true }).verdict);
    assert.equal(verdict, 'live', 'without the tombstone the stale copy wins');
    assert.equal(await page.evaluate(() => window.__console.cluster.unsafeCollections), 1);
  });
});

test('deleting a key that is already gone asks first, inline, and can be cancelled', { skip }, async () => {
  await withPage(async (page) => {
    await page.fill('#ops-key', 'no-such-key');
    await page.click('#btn-delete');
    await page.locator('#confirm-bar').waitFor();
    assert.match(await page.textContent('#confirm-text'), /查无此键|墓碑已回收/);
    await page.click('#confirm-no');
    assert.equal(await page.locator('#confirm-bar').isHidden(), true);
    assert.equal(await page.evaluate(() => window.__console.cluster.keys['no-such-key']), undefined);
  });
});

test('missing and stale get distinct repairs after rejoin', { skip }, async () => {
  await withPage(async (page) => {
    await page.click('#nodes .node[data-node="delta"] button');
    await page.fill('#ops-key', 'cart:8821');
    await page.fill('#ops-value', '2 件');
    await page.click('#btn-put'); // written while delta is offline -> delta missing
    await page.fill('#ops-key', 'inventory:7003');
    await page.click('#btn-delete'); // delta keeps the old value -> stale
    await page.click('#nodes .node[data-node="delta"] button'); // rejoin

    const repair = await page.evaluate(() =>
      window.__console.cluster.reconcile(null, { quiet: true }).actions.map((a) => ({
        key: a.key,
        node: a.node,
        kind: a.kind,
      })),
    );
    const kinds = new Set(repair.map((a) => a.kind));
    assert.ok(kinds.has('missing-filled'), 'a missing replica was filled');
    assert.ok(kinds.has('stale-overwritten'), 'a stale replica was overwritten');
  });
});

test('dark mode renders with the same content', { skip }, async () => {
  await withPage(
    async (page) => {
      assert.equal(await page.locator('#nodes .node').count(), 5);
      const bg = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
      assert.equal(bg, 'rgb(13, 13, 13)');
      const shotDir = process.env.UI_SHOT_DIR;
      if (shotDir) await page.screenshot({ path: `${shotDir}/console-dark.png`, fullPage: false });
    },
    { theme: 'dark' },
  );
});

test('keyboard-only: N advances the scenario when focus is not in a field', { skip }, async () => {
  await withPage(async (page) => {
    await page.locator('body').click({ position: { x: 4, y: 4 } });
    await page.keyboard.press('n');
    await page.waitForTimeout(40);
    assert.equal(await page.evaluate(() => window.__console.runner.index), 1);
    await page.keyboard.press('n');
    await page.waitForTimeout(40);
    assert.equal(await page.evaluate(() => window.__console.runner.index), 2);
  });
});
