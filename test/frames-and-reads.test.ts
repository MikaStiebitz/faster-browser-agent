/**
 * Reaching what a page keeps out of its own document, and handing back values
 * instead of pages.
 *
 * Iframes and web components hold payment fields, editors and consent dialogs;
 * `read` is what lets one program answer a question. Both run here against real
 * Chromium, with a second origin so the frames are truly foreign.
 */

import { createServer, type Server } from 'node:http';
import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { Session } from '../src/contracts.js';
import { createAgentBrowser, type AgentBrowser } from '../src/index.js';
import { createTools, type ToolContext } from '../src/mcp/tools.js';
import type { ActionStep, ActResult } from '../src/types.js';

let foreign = '';

const PAGES: Record<string, () => string> = {
  '/shop': () => `<h1>Checkout</h1><button onclick="window.outer = 1">Help</button>
    <iframe title="Card" src="${foreign}/card" width="400" height="200"></iframe>`,
  '/card': () => `<label>Card number <input id="n"></label><label>PIN <input id="p" type="password"></label>
    <button onclick="document.getElementById('o').textContent = 'Paid with ' + document.getElementById('n').value">Pay now</button>
    <p id="o"></p>`,
  '/outer': () => `<h1>Outer</h1><iframe title="Middle" src="${foreign}/middle" width="500" height="300"></iframe>`,
  '/middle': () => `<p>Middle page</p><iframe title="Inner" src="/inner" width="400" height="150"></iframe>`,
  '/inner': () => `<button onclick="this.textContent = 'Pressed'">Deep button</button>`,
  '/two-step': () => `<iframe title="Wizard" src="/first" width="400" height="200"></iframe>`,
  '/first': () => `<h2>First</h2><a href="/second">Continue</a>`,
  '/second': () => `<h2>Second</h2><button onclick="window.wrong = 1">Delete everything</button>`,
  '/pixel': () => `<h1>Tracked</h1><iframe title="px" src="/inner" width="1" height="1"></iframe>`,

  '/component': () => `<h1>Settings</h1><user-card></user-card>
    <script>
      customElements.define('user-card', class extends HTMLElement {
        connectedCallback() {
          const root = this.attachShadow({ mode: 'open' });
          root.innerHTML = '<label for="nick">Nickname</label><input id="nick"><button>Save card</button><p id="msg"></p>';
          root.querySelector('button').onclick = () => {
            root.getElementById('msg').textContent = 'Stored ' + root.getElementById('nick').value;
          };
        }
      });
    </script>`,

  '/orders': () => `<h1>Orders</h1><table><tr><th>Order</th><th>Name</th><th>Total</th></tr>
    ${Array.from({ length: 300 }, (_, i) => `<tr><td>A-${i + 1}</td><td>Customer ${i + 1}</td><td>${i + 1}.00 €</td></tr>`).join('')}
    </table>`,

  '/code': () => `<p id="wait">One moment</p><input id="target" aria-label="Code">
    <script>setTimeout(() => (document.getElementById('wait').textContent = 'Your code is QX-4711.'), 400);</script>`,
  '/key': () => `<label>Key <input id="k" type="password" value="s3cr3t-value"></label>
    <label>Repeat <input id="c" type="password"></label>`,
  '/evil': () => `<p id="v">'); window.hacked = 1; ('</p>`,
};

let server: Server;
let origin: string;
let root: string;
let agent: AgentBrowser;

beforeAll(async () => {
  server = createServer((req, res) => {
    const page = PAGES[(req.url ?? '').split('?')[0] ?? ''];
    res.writeHead(page ? 200 : 404, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><title>frames</title><body>${page?.() ?? ''}</body>`);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  origin = `http://127.0.0.1:${port}`;
  foreign = `http://localhost:${port}`;
  root = await realpath(await mkdtemp(join(tmpdir(), 'fba-frames-')));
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

async function call(name: string, args: Record<string, unknown>): Promise<{ text: string; isError?: boolean }> {
  const tool = createTools(agent as unknown as ToolContext).find((t) => t.name === name);
  if (!tool) throw new Error(`no tool ${name}`);
  return tool.handler(args);
}

const errors = (result: ActResult): string[] =>
  result.steps.filter((s) => s.status === 'failed').map((s) => s.error ?? '?');

const values = (result: ActResult): Array<string | undefined> => result.steps.map((s) => s.value);

describe('iframes', () => {
  it('shows what a foreign frame holds, under the frame', async () => {
    const opened = await call('browser_open', { url: `${origin}/shop`, full: true });
    expect(opened.text).toMatch(/f\d+e\d+ btn "Pay now"/);
    expect(opened.text).toMatch(/\be\d+ btn "Help"/);
  });

  it('works on a frame by role, label, ref and text', async () => {
    const { result, session } = await run('/shop', [
      { do: 'type', target: { label: 'Card number' }, text: '4242', clear: true },
      { do: 'click', target: { role: 'button', name: 'Pay now' } },
      { do: 'waitFor', text: 'Paid with 4242' },
      { do: 'read', pattern: 'Paid with (\\d+)' },
    ]);
    expect(errors(result)).toEqual([]);
    expect(values(result).at(-1)).toBe('4242');

    const ref = (await session.find({ role: 'button', name: 'Pay now', limit: 1 }))[0]?.ref;
    expect(ref).toMatch(/^f\d+e\d+$/);
    await session.page.frames()[1]?.evaluate('document.getElementById("o").textContent = ""');
    expect(errors(await agent.executor.run(session, [{ do: 'click', target: { ref } }, { do: 'waitFor', text: 'Paid with' }]))).toEqual([]);
  });

  it('reaches a frame inside a frame', async () => {
    const { result } = await run('/outer', [
      { do: 'click', target: { role: 'button', name: 'Deep button' } },
      { do: 'waitFor', text: 'Pressed' },
    ]);
    expect(errors(result)).toEqual([]);
  });

  it('does not let an old ref hit the next document of the frame', async () => {
    const { session } = await run('/two-step', []);
    const link = (await session.find({ role: 'link', name: 'Continue', limit: 1 }))[0]?.ref;
    expect(link).toBeDefined();
    expect(errors(await agent.executor.run(session, [{ do: 'click', target: { ref: link } }, { do: 'waitFor', text: 'Second' }]))).toEqual([]);
    const late = await agent.executor.run(session, [{ do: 'click', target: { ref: link } }], { timeoutMs: 1_500 });
    expect(late.ok).toBe(false);
    expect(await session.page.frames()[1]?.evaluate('window.wrong')).toBeUndefined();
  });

  it('ignores tracking pixels', async () => {
    const { session } = await run('/pixel', []);
    expect(await session.find({ role: 'button', name: 'Deep button' })).toEqual([]);
  });
});

describe('web components', () => {
  it('shows and operates what is in an open shadow root', async () => {
    const opened = await call('browser_open', { url: `${origin}/component`, full: true });
    expect(opened.text).toContain('Nickname');
    expect(opened.text).toMatch(/btn "Save card"/);
    const { result } = await run('/component', [
      { do: 'type', target: { label: 'Nickname' }, text: 'ada', clear: true },
      { do: 'click', target: { role: 'button', name: 'Save card' } },
      { do: 'waitFor', text: 'Stored ada' },
    ]);
    expect(errors(result)).toEqual([]);
  });
});

describe('long tables', () => {
  it('are one line per row, start and end shown, the rest counted', async () => {
    await call('browser_open', { url: `${origin}/orders` });
    const { text } = await call('browser_snapshot', { scope: 'page', full: true });
    expect(text).toContain('A-1 | Customer 1 | 1.00 €');
    expect(text).toContain('A-300 | Customer 300 | 300.00 €');
    expect(text).toMatch(/… \d+ more like these/);
    expect(text.length).toBeLessThan(4_000);
  });

  it('report what a wider look adds without repeating the rest', async () => {
    await call('browser_open', { url: `${origin}/orders`, full: true });
    const { text } = await call('browser_snapshot', { scope: 'page' });
    expect(text).toContain('A-300 | Customer 300');
    expect(text).not.toContain('A-1 |');
    expect(text).toMatch(/\+ … \d+ more like these/);
  });

  it('are searched whole by a filter, wherever the row is', async () => {
    await call('browser_open', { url: `${origin}/orders` });
    const { text } = await call('browser_snapshot', { filter: 'Customer 217' });
    expect(text).toContain('A-217 | Customer 217 | 217.00 €');
    expect(text).not.toContain('A-218');
  });
});

describe('read', () => {
  it('waits for the value, and later steps can use it', async () => {
    const { result, session } = await run('/code', [
      { do: 'read', pattern: 'code is ([A-Z]+-\\d+)', as: 'code' },
      { do: 'type', target: { label: 'Code' }, text: '{{code}}', clear: true },
    ]);
    expect(errors(result)).toEqual([]);
    expect(values(result)[0]).toBe('QX-4711');
    expect(await session.page.locator('#target').inputValue()).toBe('QX-4711');
  });

  it('answers with the value alone', async () => {
    await call('browser_open', { url: `${origin}/orders` });
    const { text } = await call('browser_act', {
      steps: [{ do: 'read', pattern: 'A-42 \\| .*?(\\d+\\.00)', as: 'total' }],
    });
    expect(text).toContain('total = "42.00"');
    expect(text).not.toContain('Customer 1 ');
    expect(text.length).toBeLessThan(300);
  });

  it('says so when nothing matches', async () => {
    const { result } = await run('/code', [{ do: 'read', pattern: 'no such thing', timeoutMs: 300 }]);
    expect(errors(result)[0]).toContain('matches /no such thing/');
  });

  it('keeps a password out of the report, also when it is used again', async () => {
    const { session } = await run('/key', []);
    const { text } = await call('browser_act', {
      session: session.id,
      steps: [
        { do: 'read', target: { label: 'Key' }, as: 'key' },
        { do: 'type', target: { label: 'Repeat' }, text: '{{key}}', clear: true },
      ],
    });
    expect(await session.page.locator('#c').inputValue()).toBe('s3cr3t-value');
    expect(text).not.toContain('s3cr3t-value');
  });

  it('never lets page text become code', async () => {
    const { session } = await run('/evil', []);
    await agent.executor.run(session, [
      { do: 'read', target: { css: '#v' }, as: 'v' },
      { do: 'eval', fn: "() => { window.seen = '{{v}}'; }" },
    ]);
    expect(await session.page.evaluate('window.hacked')).toBeUndefined();
    expect(await session.page.evaluate('window.seen')).toBe('{{v}}');
  });
});

describe('eval', () => {
  it('calls a function with its arguments and takes an expression as it is', async () => {
    const { result, session } = await run('/code', [
      { do: 'eval', fn: '(a, b) => { window.sum = a + b; return window.sum; }', args: [2, 3] },
      { do: 'eval', fn: 'document.title;' },
      { do: 'eval', fn: 'const n = 4; window.square = n * n;' },
    ]);
    expect(errors(result)).toEqual([]);
    expect(result.steps[0]?.detail).toContain('5');
    expect(result.steps[1]?.detail).toContain('frames');
    expect(await session.page.evaluate('[window.sum, window.square]')).toEqual([5, 16]);
  });
});

describe('a screenshot to a file', () => {
  it('is written where asked and costs one line', async () => {
    await call('browser_open', { url: `${origin}/code` });
    const path = join(root, 'shots', 'code.png');
    const { text } = await call('browser_screenshot', { path });
    expect(text).toContain(`saved ${path}`);
    expect((await readFile(path)).subarray(1, 4).toString()).toBe('PNG');
  });

  it('is refused for anything that is not an image', async () => {
    await call('browser_open', { url: `${origin}/code` });
    const path = join(root, 'ws', '.fbarc.json');
    const answer = await call('browser_screenshot', { path }).catch((e: Error) => ({ text: e.message, isError: true }));
    expect(answer.text).toContain('is not an image file');
    await expect(readFile(path)).rejects.toThrow();
  });
});
