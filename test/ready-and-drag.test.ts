/**
 * Going ahead the moment the page is ready, and dragging like a hand does.
 *
 * Between two steps the executor asks the page what it still has to do instead
 * of listening for silence. Every page here has a different kind of work under
 * way that such a look could miss; the assertions are about what the next step
 * got to see. The second half drags things: lists, columns, sliders, a canvas.
 */

import { createServer, type Server } from 'node:http';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { Session } from '../src/contracts.js';
import { createAgentBrowser, type AgentBrowser } from '../src/index.js';
import type { ActionStep, ActResult } from '../src/types.js';

/** A button that says "Working" at once and `Ready` when `work` calls `done`. */
const working = (work: string): string => `
  <button id="go">Go</button><p id="out">Idle</p>
  <script>
    const out = document.getElementById('out');
    const done = () => (out.textContent = 'Ready');
    document.getElementById('go').onclick = () => { out.textContent = 'Working'; ${work} };
  </script>`;

/** Sorts while the item is held, by moving the element itself. */
const LIVE_LIST = `
  <ul id="list" style="list-style:none;padding:0;width:200px">
    ${['Alpha', 'Beta', 'Gamma', 'Delta'].map((n) => `<li style="padding:12px;touch-action:none">${n}</li>`).join('')}
  </ul>
  <script>
    let held = null, from = null, active = false;
    const list = document.getElementById('list');
    list.addEventListener('pointerdown', (e) => { held = e.target.closest('li'); from = [e.clientX, e.clientY]; active = false; });
    addEventListener('pointermove', (e) => {
      if (!held) return;
      if (!active) { active = Math.hypot(e.clientX - from[0], e.clientY - from[1]) > 8; if (active) held.style.opacity = .5; return; }
      held.style.pointerEvents = 'none';
      const over = document.elementFromPoint(e.clientX, e.clientY)?.closest('li');
      if (!over) return;
      const box = over.getBoundingClientRect();
      over[e.clientY < box.top + box.height / 2 ? 'before' : 'after'](held);
    });
    addEventListener('pointerup', () => { if (held) held.style.cssText = 'padding:12px;touch-action:none'; held = null; });
  </script>`;

/** Swaps places by index when the item is let go, whichever half it is dropped on. */
const INDEX_LIST = `
  <ul id="list" style="list-style:none;padding:0;width:200px">
    ${['Alpha', 'Beta', 'Gamma', 'Delta'].map((n) => `<li style="padding:12px">${n}</li>`).join('')}
  </ul>
  <script>
    window.drops = 0;
    let held = null, moved = 0;
    const list = document.getElementById('list');
    list.addEventListener('pointerdown', (e) => { held = e.target.closest('li'); moved = 0; });
    addEventListener('pointermove', (e) => { if (held && ++moved > 3) held.style.outline = '1px solid'; });
    addEventListener('pointerup', (e) => {
      const over = document.elementsFromPoint(e.clientX, e.clientY).map((n) => n.closest('li')).find((n) => n && n !== held);
      if (held && over && moved > 3) {
        const items = [...list.children];
        over[items.indexOf(held) < items.indexOf(over) ? 'after' : 'before'](held);
        window.drops++;
      }
      if (held) held.style.outline = '';
      held = null;
    });
  </script>`;

const PAGES: Record<string, string> = {
  '/timer': working('setTimeout(done, 30)'),
  '/frames': working('let n = 0; const f = () => (++n < 2 ? requestAnimationFrame(f) : done()); requestAnimationFrame(f)'),
  '/slices': working(`
    const { port1, port2 } = new MessageChannel(); let n = 0;
    port1.onmessage = () => { const t = Date.now(); while (Date.now() - t < 5); ++n < 12 ? port2.postMessage(0) : done(); };
    port2.postMessage(0)`),
  '/idle-callback': working('requestIdleCallback(done)'),
  '/body': working(`fetch('/slow-body').then((r) => r.text()).then(done)`),
  '/stream': working(`
    fetch('/slow-body').then(async (r) => { const reader = r.body.getReader(); while (!(await reader.read()).done); done(); })`),
  '/slow-answer': working(`fetch('/slower-body').then((r) => r.text()).then(() => setTimeout(done, 40))`),
  '/late-answer': working(`fetch('/quick').then(() => setTimeout(done, 40))`),
  '/database': working(`
    const open = indexedDB.open('t', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('s');
    open.onsuccess = () => {
      out.textContent = 'Reading';
      const all = open.result.transaction('s').objectStore('s').getAll();
      all.onsuccess = done;
    }`),
  '/import': working(`import('/module.js').then(done)`),
  '/on-screen': working(`
    const box = document.createElement('div'); box.textContent = 'x'; document.body.append(box);
    new IntersectionObserver((e) => e[0].isIntersecting && done()).observe(box)`),
  '/socket-like': working(`
    const w = new Worker(URL.createObjectURL(new Blob(['onmessage = () => postMessage(1)'])));
    w.onmessage = done; w.postMessage(0)`),
  '/quiet': `<button onclick="this.after(' Ready')">Go</button><script>setInterval(() => {}, 1000); setTimeout(() => {}, 60000);</script>`,
  '/tracked-link': `<a href="/slow-page" onclick="document.body.append('Tracked')">Open</a><p>Old page</p>`,
  '/slow-page': `<h1>New page</h1>`,
  '/fade': `
    <style>dialog[open] { animation: in .1s } @keyframes in { from { opacity: 0 } }</style>
    <button onclick="d.showModal()">Go</button><dialog id="d"><p>Really delete?</p><button>Yes</button></dialog>`,
  '/search': `
    <label>Search <input id="q"></label><ul id="hits"></ul>
    <script>
      let timer;
      document.getElementById('q').oninput = (e) => {
        clearTimeout(timer);
        timer = setTimeout(async () => {
          const answer = await (await fetch('/quick')).text();
          document.getElementById('hits').innerHTML = '<li>Result for ' + e.target.value + ' ' + answer + '</li>';
        }, 300);
      };
    </script>`,

  // Its menu closes, and the row under it moves up, as soon as the pointer arrives.
  '/trapdoor': `
    <button id="pay" onclick="window.paid = (window.paid || 0) + 1">Pay</button>
    <button id="other" style="display:none" onclick="window.wrong = true">Delete everything</button>
    <script>
      document.getElementById('pay').addEventListener('pointerenter', () => {
        if (window.sprung) return; window.sprung = true;
        const other = document.getElementById('other'), box = document.getElementById('pay').getBoundingClientRect();
        other.style.cssText = 'position:fixed;left:' + box.left + 'px;top:' + box.top + 'px;width:' + box.width + 'px;height:' + box.height + 'px';
        setTimeout(() => (other.style.display = 'none'), 400);
      });
    </script>`,
  '/sliding': `
    <style>@keyframes in { from { transform: translateX(600px) } } #b { animation: in .4s linear }</style>
    <button id="b" onclick="window.hits = (window.hits || 0) + 1">Catch me</button>`,
  '/alert': `<button onclick="alert('Sure?'); this.after('Answered')">Ask</button>`,
  '/fields': `
    <label>Name <input id="n" value="old" oninput="this.nextElementSibling.textContent = this.value"><b></b></label>
    <label>Fixed <input id="f" value="fixed" readonly></label>
    <label>Notes <textarea id="t">old</textarea></label>
    <label>Size <select id="s" onchange="window.size = this.value"><option value="s">Small</option><option value="m">Medium</option><option value="l" disabled>Large</option></select></label>
    <label><input type="radio" name="r" id="r1" checked> One</label><label><input type="radio" name="r" id="r2"> Two</label>`,

  '/live-list': LIVE_LIST,
  '/index-list': INDEX_LIST,
  '/hold': `
    <div style="display:flex;gap:20px">
      <div role="region" aria-label="Todo" style="width:160px;height:160px;background:#eee"><p id="card">Ticket 7</p></div>
      <div role="region" aria-label="Done" id="done" style="width:160px;height:160px;background:#eee"></div>
    </div>
    <script>
      // Moving too early calls the drag off, the way touch-friendly boards do it.
      const card = document.getElementById('card'); let timer, active = false;
      card.onpointerdown = () => { timer = setTimeout(() => { active = true; card.style.opacity = .5; }, 200); };
      addEventListener('pointermove', () => { if (!active) clearTimeout(timer); });
      addEventListener('pointerup', (e) => {
        if (active && document.elementsFromPoint(e.clientX, e.clientY).includes(done)) done.append(card);
        active = false;
      });
    </script>`,
  '/native': `
    <div id="a" draggable="true" style="width:120px;padding:10px">File</div>
    <div id="z" style="width:200px;height:80px;background:#eee">Drop here</div>
    <script>
      window.drops = 0;
      a.ondragstart = (e) => e.dataTransfer.setData('text/plain', 'payload');
      z.ondragover = (e) => e.preventDefault();
      z.ondrop = (e) => { e.preventDefault(); window.drops++; window.got = e.dataTransfer.getData('text/plain'); };
    </script>`,
  '/far-target': `
    <div id="a" style="width:120px;padding:10px">Box</div><div style="height:2500px"></div>
    <div id="z" style="width:200px;height:80px;background:#eee">Shelf</div><div style="height:800px"></div>
    <script>
      let held = false; a.onpointerdown = () => (held = true);
      z.onpointerup = () => { if (held) z.textContent = 'Shelved'; };
    </script>`,
  '/slider': `
    <div role="slider" tabindex="0" aria-label="Volume" aria-valuemin="0" aria-valuemax="100" aria-valuenow="20" id="v" style="width:20px;height:20px;background:#000"></div>
    <label>Zoom <input type="range" id="z" min="0" max="10" value="2"></label>
    <script>
      v.onkeydown = (e) => {
        const by = { ArrowRight: 5, ArrowLeft: -5 }[e.key]; if (!by) return;
        v.setAttribute('aria-valuenow', Math.max(0, Math.min(100, +v.getAttribute('aria-valuenow') + by)));
      };
    </script>`,
  '/divider': `
    <div style="display:flex;width:600px;height:60px"><div id="left" style="width:200px">Left</div>
    <div role="separator" tabindex="0" id="bar" style="width:8px;background:#000"></div><div>Right</div></div>
    <script>
      let held = false; bar.onpointerdown = () => (held = true);
      addEventListener('pointermove', (e) => { if (held) left.style.width = e.clientX - left.getBoundingClientRect().left + 'px'; });
      addEventListener('pointerup', () => (held = false));
    </script>`,
  '/canvas': `
    <canvas id="c" width="300" height="150"></canvas>
    <script>
      window.strokes = []; let from;
      c.onpointerdown = (e) => (from = [e.offsetX, e.offsetY]);
      c.onpointerup = (e) => strokes.push([...from, e.offsetX, e.offsetY].map(Math.round));
    </script>`,
};

let server: Server;
let origin: string;
let root: string;
let agent: AgentBrowser;

beforeAll(async () => {
  server = createServer((req, res) => {
    const path = (req.url ?? '').split('?')[0] ?? '';
    if (path === '/slow-body' || path === '/slower-body') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.write('first ');
      setTimeout(() => res.end('second'), path === '/slow-body' ? 250 : 700);
      return;
    }
    if (path === '/module.js') {
      res.writeHead(200, { 'content-type': 'text/javascript' });
      setTimeout(() => res.end('export default 1;'), 200);
      return;
    }
    setTimeout(
      () => {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(path === '/quick' ? 'ok' : `<!doctype html><title>ready</title><body>${PAGES[path] ?? ''}</body>`);
      },
      path === '/slow-page' ? 700 : 0,
    );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  root = await realpath(await mkdtemp(join(tmpdir(), 'fba-ready-')));
  await mkdir(join(root, 'ws'));
  agent = await createAgentBrowser({
    home: join(root, 'home'),
    workspace: join(root, 'ws'),
    headless: true,
    logLevel: 'silent',
  });
});

afterAll(async () => {
  await agent?.shutdown();
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  if (root) await rm(root, { recursive: true, force: true });
});

async function run(path: string, steps: ActionStep[]): Promise<{ result: ActResult; session: Session }> {
  const session = await agent.pool.acquire();
  await session.goto(`${origin}${path}`);
  return { result: await agent.executor.run(session, steps), session };
}

const errors = (result: ActResult): string[] =>
  result.steps.filter((s) => s.status === 'failed').map((s) => s.error ?? '?');
const go: ActionStep = { do: 'click', target: { role: 'button', name: 'Go' } };

describe('the next step sees what the last one set off', () => {
  for (const path of [
    '/timer', '/frames', '/slices', '/idle-callback', '/body', '/stream', '/slow-answer', '/late-answer', '/database', '/import',
    '/on-screen', '/socket-like',
  ]) {
    it(`after work of the kind of ${path}`, async () => {
      // An `eval` looks at the page as it is and waits for nothing itself.
      const { session } = await run(path, [go, { do: 'eval', fn: '() => { window.seen = document.getElementById("out").textContent }' }]);
      expect(await session.page.evaluate('window.seen')).toBe('Ready');
    });
  }

  it('and not the page a link is just leaving', async () => {
    const { result } = await run('/tracked-link', [
      { do: 'click', target: { role: 'link', name: 'Open' } },
      { do: 'read', pattern: '(Old|New) page' },
    ]);
    expect(result.steps[1]?.value).toBe('New');
  });

  it('nor an empty search that was about to run', async () => {
    const { result } = await run('/search', [{ do: 'type', target: { label: 'Search' }, text: 'bolts', clear: true }]);
    expect(JSON.stringify(result.observation)).toContain('Result for bolts ok');
  });

  it('nor a dialog that has yet to fade in', async () => {
    const { result } = await run('/fade', [go]);
    expect(JSON.stringify(result.observation)).toContain('Yes');
  });

  it('without waiting where there is nothing to wait for', async () => {
    const session = await agent.pool.acquire();
    await session.goto(`${origin}/quiet`);
    await agent.executor.run(session, [go]);
    const settled = await session.page.evaluate(() => window.__fba!.waitSettled());
    expect(settled).toMatchObject({ settled: true, proven: true });
    expect(settled.waitedMs).toBeLessThan(20);
  });
});

describe('input that goes out at once', () => {
  it('never lands on what slips under the pointer', async () => {
    const { result, session } = await run('/trapdoor', [{ do: 'click', target: { role: 'button', name: 'Pay' } }]);
    expect(errors(result)).toEqual([]);
    expect(await session.page.evaluate('[window.paid, window.wrong]')).toEqual([1, undefined]);
  });

  it('waits for a button that is still on the move', async () => {
    const { result, session } = await run('/sliding', [{ do: 'click', target: { role: 'button', name: 'Catch me' } }]);
    expect(errors(result)).toEqual([]);
    expect(await session.page.evaluate('window.hits')).toBe(1);
  });

  it('does not hang on a native dialog', async () => {
    const started = Date.now();
    const { result } = await run('/alert', [
      { do: 'click', target: { role: 'button', name: 'Ask' } },
      { do: 'dialog', accept: true },
      { do: 'waitFor', text: 'Answered' },
    ]);
    expect(errors(result)).toEqual([]);
    expect(Date.now() - started).toBeLessThan(2_500);
  });

  it('fills fields, chooses options and refuses what the page does not allow', async () => {
    const { result, session } = await run('/fields', [
      { do: 'type', target: { label: 'Name' }, text: 'Ada', clear: true },
      { do: 'type', target: { label: 'Notes' }, text: 'two\nlines', clear: true },
      { do: 'select', target: { label: 'Size' }, option: 'Medium' },
      { do: 'check', target: { role: 'radio', name: 'Two' } },
      { do: 'check', target: { role: 'radio', name: 'Two' } },
    ]);
    expect(errors(result)).toEqual([]);
    expect(
      await session.page.evaluate('[n.value, document.querySelector("b").textContent, t.value, window.size, r2.checked]'),
    ).toEqual(['Ada', 'Ada', 'two\nlines', 'm', true]);

    const cleared = await run('/fields', [{ do: 'type', target: { label: 'Name' }, text: '', clear: true }]);
    expect(await cleared.session.page.evaluate('n.value')).toBe('');
    const refused = await agent.executor.run(
      cleared.session,
      [{ do: 'type', target: { label: 'Fixed' }, text: 'x', clear: true }],
      { timeoutMs: 1_500 },
    );
    expect(refused.ok).toBe(false);
    expect(await cleared.session.page.evaluate('f.value')).toBe('fixed');
  });
});

describe('drag', () => {
  const order = (session: Session): Promise<unknown> =>
    session.page.evaluate('[...document.querySelectorAll("#list li")].map((n) => n.textContent).join(" ")');
  const move = (from: string, place: 'before' | 'after', to: string): ActionStep => ({
    do: 'drag',
    target: { text: from },
    to: { text: to },
    place,
  });

  for (const list of ['/live-list', '/index-list']) {
    it.each([
      ['Alpha', 'after', 'Gamma', 'Beta Gamma Alpha Delta'],
      ['Alpha', 'before', 'Gamma', 'Beta Alpha Gamma Delta'],
      ['Delta', 'before', 'Beta', 'Alpha Delta Beta Gamma'],
      ['Delta', 'after', 'Beta', 'Alpha Beta Delta Gamma'],
    ] as const)(`${list}: puts %s %s %s`, async (from, place, to, expected) => {
      const { result, session } = await run(list, [move(from, place, to)]);
      expect(errors(result)).toEqual([]);
      expect(await order(session)).toBe(expected);
    });
  }

  it('leaves an item alone that is where it should be', async () => {
    const { result, session } = await run('/index-list', [move('Alpha', 'before', 'Beta')]);
    expect(result.steps[0]).toMatchObject({ status: 'skipped' });
    expect(await session.page.evaluate('window.drops')).toBe(0);
  });

  it('says so when the item did not go where it was asked to', async () => {
    const { result } = await run('/quiet', [
      { do: 'eval', fn: '() => { document.body.innerHTML = "<ul><li>One</li><li>Two</li><li>Three</li></ul>" }' },
      { do: 'drag', target: { text: 'One' }, to: { text: 'Three' }, place: 'after' },
    ]);
    expect(errors(result)[0]).toContain('did not end up after');
  });

  it('holds still first where the page wants that', async () => {
    const { result, session } = await run('/hold', [
      { do: 'drag', target: { text: 'Ticket 7' }, to: { role: 'region', name: 'Done' } },
    ]);
    expect(errors(result)).toEqual([]);
    expect(await session.page.evaluate('document.getElementById("done").textContent')).toBe('Ticket 7');
  });

  it('works with the drag and drop of the browser, once', async () => {
    const { session } = await run('/native', [{ do: 'drag', target: { text: 'File' }, to: { css: '#z' } }]);
    expect(await session.page.evaluate('[window.got, window.drops]')).toEqual(['payload', 1]);
  });

  it('reaches a target that is far down the page', async () => {
    const { session } = await run('/far-target', [{ do: 'drag', target: { css: '#a' }, to: { css: '#z' } }]);
    expect(await session.page.evaluate('z.textContent')).toBe('Shelved');
  });

  it('goes by a distance, from an element or from a point', async () => {
    const divider = await run('/divider', [{ do: 'drag', target: { css: '#bar' }, by: { x: 100 } }]);
    expect(errors(divider.result)).toEqual([]);
    expect(await divider.session.page.evaluate('Math.round(left.offsetWidth)')).toBe(304);

    const { session } = await run('/canvas', [
      { do: 'drag', target: { css: 'canvas' }, by: { x: 40, y: -20 } },
      { do: 'drag', x: 28, y: 38, by: { x: 50, y: 10 } },
    ]);
    expect(await session.page.evaluate('strokes')).toEqual([[150, 75, 190, 55], [20, 30, 70, 40]]);
  });

  it('needs to know where to', async () => {
    const { result } = await run('/canvas', [{ do: 'drag', target: { css: 'canvas' } }]);
    expect(errors(result)[0]).toContain('either `to` or `by`');
  });
});

describe('setValue on a slider', () => {
  it('moves it with the keys, and a range input directly', async () => {
    const { result, session } = await run('/slider', [
      { do: 'setValue', target: { role: 'slider', name: 'Volume' }, value: '75' },
      { do: 'setValue', target: { label: 'Zoom' }, value: '7' },
    ]);
    expect(errors(result)).toEqual([]);
    expect(await session.page.evaluate('[v.getAttribute("aria-valuenow"), z.value]')).toEqual(['75', '7']);
  });

  it('says where it stopped when the value is not one of its steps', async () => {
    const { result } = await run('/slider', [
      { do: 'setValue', target: { role: 'slider', name: 'Volume' }, value: '73' },
    ]);
    expect(errors(result)[0]).toMatch(/stopped at 7[05] instead of 73/);
  });
});
