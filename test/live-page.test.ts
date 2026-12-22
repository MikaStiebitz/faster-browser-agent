/**
 * Pages that are still moving while the agent acts on them.
 *
 * Four defects, each invisible to a suite whose fixtures are finished the moment
 * they load: content that arrives late, nodes a framework replaces under the
 * executor's feet, a save slower than its share of the program budget, and a
 * form fill that mistakes a tab for a field. Real Chromium, because every one of
 * them lives in the gap between resolving an element and acting on it.
 */

import { createServer, type Server } from 'node:http';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { DefaultBrowserPool } from '../src/browser/pool.js';
import type { PageSession } from '../src/browser/session.js';
import { defaultConfig } from '../src/config.js';
import type { Session, TargetResolver } from '../src/contracts.js';
import { DefaultExecutor, DefaultTargetResolver } from '../src/executor/index.js';
import type { ActResult, SnapNode, Target } from '../src/types.js';

// ---------------------------------------------------------------------------
// fixtures
// ---------------------------------------------------------------------------

const PAGES: Record<string, string> = {
  // A tab strip that is there at once, and a form that is not.
  '/late': `
    <div role="tablist">
      <button role="tab" aria-selected="true">SMTP</button>
      <button role="tab">Users</button>
    </div>
    <main><p>Loading…</p></main>
    <p role="status"></p>
    <script>
      window.clicked = [];
      document.querySelectorAll('[role=tab]').forEach((t) => (t.onclick = () => window.clicked.push(t.textContent)));
      setTimeout(() => {
        document.querySelector('main').innerHTML =
          '<form><label>SMTP host <input id="host"></label><label>SMTP port <input id="port" type="number"></label>' +
          '<label><input id="tls" type="checkbox"> Use TLS</label><button type="button" id="save">Save</button></form>';
        document.getElementById('save').onclick = () => (document.querySelector('[role=status]').textContent = 'Saved');
      }, 800);
    </script>`,

  // Tabs and a panel that both arrive after load.
  '/late-tabs': `
    <main><p>Loading…</p></main>
    <script>
      setTimeout(() => {
        document.querySelector('main').innerHTML =
          '<div role="tablist"><button role="tab" id="a" aria-selected="true">General</button><button role="tab" id="n" aria-selected="false">Network</button></div>';
        document.getElementById('n').onclick = (e) => e.target.setAttribute('aria-selected', 'true');
      }, 800);
    </script>`,

  // A settled form, for swapping out on demand.
  '/form': `
    <form>
      <label>SMTP host <input id="host"></label>
      <button type="button" id="save">Save</button>
    </form>
    <p role="status"></p>
    <script>
      document.addEventListener('click', (e) => {
        if (e.target.id === 'save') document.querySelector('[role=status]').textContent = 'Saved';
      });
    </script>`,

  // The control exists but is disabled, then a fresh enabled node replaces it.
  '/swap': `
    <div id="box"><label>SMTP host <input id="host" disabled></label></div>
    <script>
      setTimeout(() => {
        document.getElementById('box').innerHTML = '<label>SMTP host <input id="host"></label>';
      }, 700);
    </script>`,

  // The same two buttons, with the second one far below the fold.
  '/tall-rows': `
    <ul>
      <li>alpha <button>Delete</button></li>
      <li style="margin-top: 4000px">beta <button>Delete</button></li>
    </ul>
    <script>
      window.deleted = [];
      document.querySelectorAll('li button').forEach((b) => (b.onclick = () => window.deleted.push(b.parentElement.firstChild.textContent.trim())));
    </script>`,

  '/rows': `
    <ul>
      <li>alpha <button>Delete</button></li>
      <li>beta <button>Delete</button></li>
    </ul>
    <script>
      window.deleted = [];
      document.querySelectorAll('li button').forEach((b) => (b.onclick = () => window.deleted.push(b.parentElement.firstChild.textContent.trim())));
    </script>`,

  // A save that takes longer than one seventh of the default budget.
  '/slow-save': `
    <label>SMTP host <input id="host"></label>
    <button type="button" id="save">Save</button>
    <p role="status"></p>
    <script>
      document.getElementById('save').onclick = () => {
        const s = document.querySelector('[role=status]');
        s.textContent = 'Saving…';
        setTimeout(() => (s.textContent = 'Saved'), 2800);
      };
    </script>`,

  // One control for every action, each recording what it received.
  '/actions': `
    <label>Delivery <select id="mode"><option value="a">Automatic</option><option value="m">Manual override</option></select></label>
    <button type="button" id="theme" role="combobox" aria-label="Theme">pick</button>
    <ul id="themes"></ul>
    <label>Note <input id="note" value="ab"></label>
    <label>Raw <input id="raw"></label>
    <label>File <input id="file" type="file"></label>
    <div role="switch" tabindex="0" aria-checked="false" aria-label="Dark" id="dark">dark</div>
    <button type="button" id="more" aria-expanded="false">More</button>
    <a id="dl" download="x.txt" href="data:text/plain,hi">Export</a>
    <button type="button" id="hov">Hover me</button>
    <script>
      window.log = [];
      const $ = (id) => document.getElementById(id);
      $('theme').onclick = () => ($('themes').innerHTML = '<li role="option">Solarized</li>');
      $('themes').onclick = (e) => window.log.push('theme:' + e.target.textContent);
      $('dark').onclick = () => $('dark').setAttribute('aria-checked', String($('dark').getAttribute('aria-checked') !== 'true'));
      $('more').onclick = () => $('more').setAttribute('aria-expanded', 'true');
      $('hov').onmouseover = () => window.log.push('hover');
      $('hov').ondblclick = () => window.log.push('dblclick');
      $('raw').onfocus = () => window.log.push('focus');
      $('raw').onblur = () => window.log.push('blur');
    </script>`,

  // The control answers its own change by being rendered anew.
  '/self-render': `
    <div id="box"></div>
    <div id="bar"></div>
    <script>
      window.clicks = 0;
      let on = false;
      const draw = () => {
        document.getElementById('box').innerHTML = '<label><input type="checkbox" ' + (on ? 'checked' : '') + '> Use TLS</label>';
        document.querySelector('input').onchange = (e) => { on = e.target.checked; draw(); };
      };
      const button = () => {
        document.getElementById('bar').innerHTML = '<button type="button">Add row</button>';
        document.querySelector('#bar button').onclick = () => { window.clicks += 1; button(); };
      };
      draw();
      button();
    </script>`,

  // "Username" shares a prefix with "Use TLS" and is not it.
  '/lookalike': `
    <div role="tablist"><button role="tab">Users</button></div>
    <form><label>Username <input id="user"></label></form>`,
};

let server: Server;
let origin: string;
let home: string;
let workspace: string;
let pool: DefaultBrowserPool;

beforeAll(async () => {
  server = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><title>live</title><body>${PAGES[req.url ?? ''] ?? ''}</body>`);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  home = await realpath(await mkdtemp(join(tmpdir(), 'fba-live-home-')));
  workspace = await realpath(await mkdtemp(join(tmpdir(), 'fba-live-ws-')));
  pool = new DefaultBrowserPool({ config: { ...defaultConfig(), home, workspace, headless: true, logLevel: 'silent' } });
});

afterAll(async () => {
  await pool?.shutdown();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  for (const dir of [home, workspace]) if (dir) await rm(dir, { recursive: true, force: true });
});

async function open(path: string): Promise<PageSession> {
  const session = (await pool.acquire({ workspace })) as PageSession;
  await session.goto(`${origin}${path}`, { waitUntil: 'load' });
  await session.ensureRuntime();
  return session;
}

/** Why a program failed, so a red run says what happened rather than `false`. */
function failures(result: ActResult): string[] {
  return result.steps.filter((s) => s.status === 'failed').map((s) => `${s.step}: ${(s.error ?? '').split('\n')[0]}`);
}

const value = (session: Session, selector: string): Promise<string> => session.page.locator(selector).inputValue();

function findRef(node: SnapNode | undefined, role: string, name: string): string | undefined {
  if (!node) return undefined;
  if (node.role === role && node.name === name && node.ref) return node.ref;
  for (const child of node.children ?? []) {
    const hit = findRef(child, role, name);
    if (hit) return hit;
  }
  return undefined;
}

/**
 * Swaps every node inside `selector` for a fresh one. A framework renders from its
 * own state, so the new nodes must not inherit the executor's `data-fba` stamps.
 */
function rerender(session: Session, selector: string): Promise<void> {
  return session.page.evaluate((css: string) => {
    const el = document.querySelector(css);
    if (el) el.innerHTML = el.innerHTML.replace(/ data-fba="[^"]*"/g, '');
  }, selector);
}

/** Replaces the whole form right after the first resolution — the re-render race, without the luck. */
function swapAfterFirstResolve(selector: string): TargetResolver {
  const real = new DefaultTargetResolver();
  let swapped = false;
  return {
    async resolve(session: Session, target: Target) {
      const resolved = await real.resolve(session, target);
      if (!swapped) {
        swapped = true;
        await rerender(session, selector);
      }
      return resolved;
    },
    tryResolve: (session: Session, target: Target) => real.tryResolve(session, target),
  };
}

// ---------------------------------------------------------------------------
// 1 — an element that has not rendered yet
// ---------------------------------------------------------------------------

describe('a target that renders late', () => {
  it('is waited for, not reported missing', async () => {
    const session = await open('/late');
    const result = await new DefaultExecutor().run(session, [
      { do: 'type', target: { label: 'SMTP host' }, text: 'mail.test', clear: true },
      { do: 'click', target: { role: 'button', name: 'Save' } },
    ]);

    expect(failures(result)).toEqual([]);
    expect(await value(session, '#host')).toBe('mail.test');
  });

  it('is waited for by waitFor, for as long as the step allows', async () => {
    const session = await open('/late');
    const result = await new DefaultExecutor().run(session, [{ do: 'waitFor', target: { label: 'SMTP host' } }]);

    expect(failures(result)).toEqual([]);
  });

  it('is waited for by an assert that expects it', async () => {
    const session = await open('/late');
    const result = await new DefaultExecutor().run(session, [{ do: 'assert', target: { label: 'SMTP port' } }]);

    expect(failures(result)).toEqual([]);
  });

  it('is waited for when it is a tab', async () => {
    const session = await open('/late-tabs');
    const result = await new DefaultExecutor().run(session, [{ do: 'selectTab', path: ['Network'] }]);

    expect(failures(result)).toEqual([]);
    expect(await session.page.locator('#n').getAttribute('aria-selected')).toBe('true');
  });

  it('still reports a target that never appears, and says what is there', async () => {
    const session = await open('/form');
    const started = Date.now();
    const result = await new DefaultExecutor().run(session, [{ do: 'click', target: { name: 'Publish' } }]);

    expect(result.steps[0]?.error).toContain('TARGET_NOT_FOUND');
    // Waited, but nowhere near the whole action budget.
    expect(Date.now() - started).toBeLessThan(9_000);
  });
});

// ---------------------------------------------------------------------------
// 2 — a node replaced between resolving it and acting on it
// ---------------------------------------------------------------------------

describe('a node that is replaced under the executor', () => {
  it('is found again when the swap lands between resolve and action', async () => {
    const session = await open('/form');
    const executor = new DefaultExecutor({ resolver: swapAfterFirstResolve('form') });
    const result = await executor.run(session, [{ do: 'type', target: { label: 'SMTP host' }, text: 'a', clear: true }]);

    expect(failures(result)).toEqual([]);
    expect(await value(session, '#host')).toBe('a');
  });

  it('is found again when the swap lands while the action is waiting on the old node', async () => {
    const session = await open('/swap');
    const result = await new DefaultExecutor().run(session, [
      { do: 'type', target: { label: 'SMTP host' }, text: 'b', clear: true },
    ]);

    expect(failures(result)).toEqual([]);
    expect(await value(session, '#host')).toBe('b');
  });

  it('recovers a bare ref whose control was the only one of its name on the page', async () => {
    const session = await open('/form');
    const ref = findRef((await session.snapshot({ scope: 'page' })).tree, 'button', 'Save');
    expect(ref).toBeDefined();

    await rerender(session, 'form');
    const result = await new DefaultExecutor().run(session, [{ do: 'click', target: { ref } }]);

    expect(failures(result)).toEqual([]);
    expect(await session.page.getByRole('status').textContent()).toBe('Saved');
  });

  it('refuses to guess a bare ref whose name it shared with another control', async () => {
    const session = await open('/rows');
    const first = findRef((await session.snapshot({ scope: 'page' })).tree, 'button', 'Delete');
    expect(first).toBeDefined();

    // The first row goes away: exactly one "Delete" is left, and it is the wrong one.
    await session.page.evaluate(() => document.querySelector('li')?.remove());
    const result = await new DefaultExecutor().run(session, [{ do: 'click', target: { ref: first } }]);

    expect(result.steps[0]?.error).toContain('TARGET_NOT_FOUND');
    expect(await session.page.evaluate(() => (window as unknown as { deleted: string[] }).deleted)).toEqual([]);
  });

  it('does not recover from a viewport snapshot, which cannot prove the name was unique', async () => {
    const session = await open('/tall-rows');
    const first = findRef((await session.snapshot({ scope: 'viewport' })).tree, 'button', 'Delete');
    expect(first).toBeDefined();

    await session.page.evaluate(() => document.querySelector('li')?.remove());
    const result = await new DefaultExecutor().run(session, [{ do: 'click', target: { ref: first } }]);

    expect(result.steps[0]?.error).toContain('TARGET_NOT_FOUND');
    expect(await session.page.evaluate(() => (window as unknown as { deleted: string[] }).deleted)).toEqual([]);
  });

  it('fills a whole form that re-renders while it is being filled', async () => {
    const session = await open('/form');
    const executor = new DefaultExecutor({ resolver: swapAfterFirstResolve('form') });
    const result = await executor.fillForm(session, { fields: { 'SMTP host': 'mail.test' }, submit: true });

    expect(result.fields.map((f) => f.status)).toEqual(['ok']);
    expect(result.submitted).toBe(true);
    expect(await value(session, '#host')).toBe('mail.test');
  });

  it('does not repeat an action because the page re-rendered in answer to it', async () => {
    const session = await open('/self-render');
    const result = await new DefaultExecutor().run(session, [
      { do: 'check', target: { label: 'Use TLS' } },
      { do: 'click', target: { role: 'button', name: 'Add row' } },
    ]);

    expect(failures(result)).toEqual([]);
    expect(await session.page.getByRole('checkbox').isChecked()).toBe(true);
    expect(await session.page.evaluate(() => (window as unknown as { clicks: number }).clicks)).toBe(1);
  });
});

describe('a select option the label does not name exactly', () => {
  it('is found without waiting out the whole step', async () => {
    const session = await open('/actions');
    const started = Date.now();
    const result = await new DefaultExecutor().run(session, [
      { do: 'select', target: { css: '#mode' }, option: 'manual  override' },
    ]);

    expect(failures(result)).toEqual([]);
    expect(Date.now() - started).toBeLessThan(5_000);
  });
});

describe('every element action on a real page', () => {
  it('still does what it did', async () => {
    const session = await open('/actions');
    const upload = join(workspace, 'note.txt');
    await writeFile(upload, 'hi');
    const result = await new DefaultExecutor().run(session, [
      { do: 'select', target: { css: '#mode' }, option: 'manual  override' },
      { do: 'select', target: { role: 'combobox', name: 'Theme' }, option: 'Solarized' },
      { do: 'type', target: { label: 'Note' }, text: 'cd' },
      { do: 'focus', target: { label: 'Raw' } },
      { do: 'blur', target: { label: 'Raw' } },
      { do: 'setValue', target: { label: 'Raw' }, value: 'set' },
      { do: 'press', target: { label: 'Raw' }, keys: 'End' },
      { do: 'upload', target: { css: '#file' }, files: [upload] },
      { do: 'check', target: { role: 'switch', name: 'Dark' } },
      { do: 'expand', target: { role: 'button', name: 'More' } },
      { do: 'hover', target: { role: 'button', name: 'Hover me' } },
      { do: 'dblclick', target: { role: 'button', name: 'Hover me' } },
      { do: 'download', target: { role: 'link', name: 'Export' } },
    ]);

    expect(failures(result)).toEqual([]);
    const page = session.page;
    expect(await value(session, '#mode')).toBe('m');
    expect(await value(session, '#note')).toBe('abcd');
    expect(await value(session, '#raw')).toBe('set');
    expect(await page.locator('#file').evaluate((el) => (el as HTMLInputElement).files?.[0]?.name)).toBe('note.txt');
    expect(await page.locator('#dark').getAttribute('aria-checked')).toBe('true');
    expect(await page.locator('#more').getAttribute('aria-expanded')).toBe('true');
    const log = await page.evaluate(() => (window as unknown as { log: string[] }).log);
    expect(log).toEqual(expect.arrayContaining(['theme:Solarized', 'focus', 'blur', 'hover', 'dblclick']));
  });
});

// ---------------------------------------------------------------------------
// 3 — one slow step in a long program
// ---------------------------------------------------------------------------

describe('the step budget', () => {
  it('lets one slow step use time the fast ones did not', async () => {
    const session = await open('/slow-save');
    const result = await new DefaultExecutor().run(session, [
      { do: 'focus', target: { label: 'SMTP host' } },
      { do: 'type', target: { label: 'SMTP host' }, text: 'a', clear: true },
      { do: 'press', keys: 'Tab' },
      { do: 'assert', target: { label: 'SMTP host' }, value: 'a' },
      { do: 'hover', target: { role: 'button', name: 'Save' } },
      { do: 'click', target: { role: 'button', name: 'Save' } },
      { do: 'waitFor', text: 'Saved' },
    ]);

    expect(failures(result)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 4 — form filling on a page that is not there yet
// ---------------------------------------------------------------------------

describe('fillForm on a loading page', () => {
  it('waits for the fields instead of filling the tabs', async () => {
    const session = await open('/late');
    const result = await new DefaultExecutor().fillForm(session, {
      fields: { 'SMTP host': 'mail.test', 'SMTP port': '587', 'Use TLS': true },
    });

    expect(result.fields.map((f) => `${f.key}=${f.status}:${f.matchedName}`)).toEqual([
      'SMTP host=ok:SMTP host',
      'SMTP port=ok:SMTP port',
      'Use TLS=ok:Use TLS',
    ]);
    expect(await session.page.evaluate(() => (window as unknown as { clicked: string[] }).clicked)).toEqual([]);
  });

  it('leaves a field unmatched rather than writing into a lookalike', async () => {
    const session = await open('/lookalike');
    const result = await new DefaultExecutor().fillForm(session, { fields: { 'Use TLS': true } });

    expect(result.fields[0]?.status).toBe('unmatched');
    expect(await value(session, '#user')).toBe('');
  });
});
