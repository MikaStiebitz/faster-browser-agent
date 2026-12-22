/**
 * Going fast without doing anything twice.
 *
 * The executor no longer waits for a page to go quiet between steps, so what
 * keeps it honest is tested here in real Chromium: input is delivered once, a
 * page load is waited for however slow it is, what is in the way is reported
 * instead of waited out, and what is typed into a password field stays there.
 */

import { createServer, type Server } from 'node:http';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { loadConfig } from '../src/config.js';
import { createAgentBrowser, type AgentBrowser } from '../src/index.js';
import { createTools, type ToolContext, type ToolDefinition } from '../src/mcp/tools.js';
import type { Session } from '../src/contracts.js';
import type { ActionStep, ActOptions, ActResult } from '../src/types.js';

const PAGES: Record<string, string> = {
  // Two wizard pages whose only button has the same name.
  '/wizard-1': `<h1>Step 1</h1><form action="/wizard-2"><button>Next</button></form>`,
  '/wizard-2': `<h1>Step 2</h1><form action="/wizard-3"><button>Next</button></form>`,
  '/wizard-3': `<h1>Step 3</h1>`,
  '/hanging-submit': `<form action="/never"><button>Pay</button></form>`,

  '/banner': `
    <button id="save" onclick="window.saved = (window.saved || 0) + 1">Save</button>
    <div style="position:fixed;inset:0;background:#0003">We use cookies
      <button onclick="this.parentElement.remove()">Reject all</button><button>Accept all</button></div>`,
  '/spinner': `
    <button id="save" onclick="window.saved = (window.saved || 0) + 1">Save</button>
    <div id="busy" style="position:fixed;inset:0;background:#0003">Loading…</div>
    <script>setTimeout(() => document.getElementById('busy').remove(), 2500);</script>`,

  // Keeps the page busy for longer than a click is given.
  '/busy-handler': `<button onclick="window.runs = (window.runs || 0) + 1; const t = Date.now(); while (Date.now() - t < 2500); this.after(' Done')">Render</button>`,

  '/hidden-text': `<p style="display:none">Saved</p><p>Editing</p>`,
  '/status': `<p role="status" id="s">Saving…</p><script>setTimeout(() => (document.getElementById('s').textContent = 'Saved'), 700);</script>`,

  '/polling': `
    <button id="save">Save</button>
    <script>
      setInterval(() => fetch('/poll'), 200);
      document.getElementById('save').onclick = async () => {
        const answer = await fetch('/slow-save', { method: 'POST' });
        document.body.insertAdjacentHTML('beforeend', '<p>' + (await answer.text()) + '</p>');
      };
    </script>`,

  '/login': `
    <form onsubmit="event.preventDefault(); document.getElementById('out').textContent = 'Welcome ' + document.getElementById('u').value">
      <label>User <input id="u"></label><label>Password <input id="p" type="password"></label>
      <button>Sign in</button></form><p id="out"></p>`,

  '/wrapped-select': `<label>Country <select id="c"><option>Austria</option><option>Germany</option></select></label>`,
  // Replaces its notice once before taking it away.
  '/rebuilt-notice': `
    <main><p id="n">Working</p></main>
    <script>
      setTimeout(() => (document.querySelector('main').innerHTML = '<p id="n">Working</p>'), 200);
      setTimeout(() => (document.querySelector('main').innerHTML = ''), 700);
    </script>`,

  // Shows the change only after a moment, like a switch that asks the server first.
  '/lagging-checkbox': `
    <label><input type="checkbox" id="c"> Notify me</label>
    <script>
      window.clicks = 0;
      document.getElementById('c').addEventListener('click', (e) => {
        window.clicks++;
        if (e.isTrusted) { e.preventDefault(); setTimeout(() => (e.target.checked = true), 150); }
      });
    </script>`,
};

const SLOW_PAGE_MS = 1_800;

let server: Server;
let origin: string;
let root: string;
let agent: AgentBrowser;
let requests: string[] = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    const path = (req.url ?? '').split('?')[0] ?? '';
    requests.push(path);
    if (path === '/never') return;
    const wait = path === '/wizard-2' ? SLOW_PAGE_MS : path === '/slow-save' ? 600 : 0;
    setTimeout(() => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      if (path === '/slow-save') res.end('Stored');
      else if (path === '/poll') res.end('{}');
      else res.end(`<!doctype html><title>quick</title><body>${PAGES[path] ?? ''}</body>`);
    }, wait);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  root = await realpath(await mkdtemp(join(tmpdir(), 'fba-quick-')));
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

beforeEach(() => {
  requests = [];
});

async function run(
  path: string,
  steps: ActionStep[],
  options?: ActOptions,
): Promise<{ result: ActResult; session: Session; ms: number }> {
  const session = await agent.pool.acquire();
  await session.goto(`${origin}${path}`);
  const started = Date.now();
  const result = await agent.executor.run(session, steps, options);
  return { result, session, ms: Date.now() - started };
}

const errors = (result: ActResult): string[] =>
  result.steps.filter((s) => s.status === 'failed').map((s) => s.error ?? '?');
const next: ActionStep = { do: 'click', target: { role: 'button', name: 'Next' } };
const save: ActionStep = { do: 'click', target: { role: 'button', name: 'Save' } };

describe('input is delivered once', () => {
  it('waits for a slow page load before the next click of the same name', async () => {
    const { result, session } = await run('/wizard-1', [next, next, { do: 'waitFor', text: 'Step 3' }]);
    expect(errors(result)).toEqual([]);
    expect(new URL(session.page.url()).pathname).toBe('/wizard-3');
    expect(requests.filter((p) => p.startsWith('/wizard'))).toEqual(['/wizard-1', '/wizard-2', '/wizard-3']);
  });

  it('does not click again when the page load outlasts the program, and says so', async () => {
    const { result, ms } = await run('/hanging-submit', [{ do: 'click', target: { role: 'button', name: 'Pay' } }], {
      timeoutMs: 2_000,
      onFailure: 'retry',
    });
    expect(requests.filter((p) => p === '/never')).toHaveLength(1);
    expect(result.ok).toBe(true);
    expect(result.observation.notes?.join(' ')).toContain('still loading');
    expect(ms).toBeLessThan(5_000);
  });

  it('does not undo a checkbox that is slow to show its change', async () => {
    const { result, session } = await run('/lagging-checkbox', [{ do: 'check', target: { label: 'Notify me' } }]);
    expect(errors(result)).toEqual([]);
    expect(await session.page.evaluate('window.clicks')).toBe(1);
    expect(await session.page.locator('#c').isChecked()).toBe(true);
  });
});

describe('a click handler that takes its time', () => {
  it('is one click that worked, not one that failed', async () => {
    const { result, session } = await run('/busy-handler', [
      { do: 'click', target: { role: 'button', name: 'Render' } },
      { do: 'waitFor', text: 'Done' },
    ]);
    expect(errors(result)).toEqual([]);
    expect(await session.page.evaluate('window.runs')).toBe(1);
  });
});

describe('something in the way', () => {
  it('is named within moments, with what can be pressed on it', async () => {
    const { result, ms } = await run('/banner', [save]);
    expect(errors(result)[0]).toMatch(/TARGET_NOT_ACTIONABLE: covered by "We use cookies.*Reject all \| Accept all/);
    expect(ms).toBeLessThan(4_000);
  });

  it('is waited for when it will leave on its own', async () => {
    const { result, session } = await run('/spinner', [save]);
    expect(errors(result)).toEqual([]);
    expect(await session.page.evaluate('window.saved')).toBe(1);
  });
});

describe('a select inside its label', () => {
  it('is what the label names, not its options', async () => {
    const { result, session } = await run('/wrapped-select', [
      { do: 'select', target: { label: 'Country' }, option: 'Germany' },
    ]);
    expect(errors(result)).toEqual([]);
    expect(await session.page.locator('#c').inputValue()).toBe('Germany');
    expect((await session.find({ role: 'combobox', limit: 1 }))[0]?.name).toBe('Country');
  });
});

describe('proof of the outcome', () => {
  it('does not take a replaced node for a vanished one', async () => {
    const { result, session } = await run('/rebuilt-notice', [
      { do: 'waitFor', target: { css: '#n' }, state: 'hidden' },
    ]);
    expect(errors(result)).toEqual([]);
    expect(await session.page.locator('#n').count()).toBe(0);
  });

  it('does not take hidden text for an answer', async () => {
    const { result } = await run('/hidden-text', [{ do: 'waitFor', text: 'Saved', timeoutMs: 600 }]);
    expect(result.ok).toBe(false);
  });

  it('gives a status line time to change', async () => {
    const { result } = await run('/status', [{ do: 'assert', target: { css: '#s' }, text: 'Saved' }]);
    expect(errors(result)).toEqual([]);
  });

  it('is not held up by background polling, and does not mistake a save for it', async () => {
    const session = await agent.pool.acquire();
    await session.goto(`${origin}/polling`);
    await session.page.waitForTimeout(1_200);
    const started = Date.now();
    const result = await agent.executor.run(session, [save]);
    // No waitFor in the program: the closing settle alone has to see the save through.
    expect(await session.page.getByText('Stored').count()).toBe(1);
    expect(result.ok).toBe(true);
    expect(Date.now() - started).toBeLessThan(2_500);
  });
});

describe('what a skill remembers', () => {
  const tools = (): ToolDefinition[] => createTools(agent as unknown as ToolContext);
  async function call(name: string, args: Record<string, unknown>): Promise<{ text: string; isError?: boolean }> {
    const tool = tools().find((t) => t.name === name);
    if (!tool) throw new Error(`no tool ${name}`);
    return tool.handler(args);
  }

  it('keeps the password out of the report and out of the file, and starts from an empty tab', async () => {
    await call('browser_open', { url: `${origin}/login` });
    const recorded = await call('browser_act', {
      record: 'sign-in',
      steps: [
        { do: 'type', target: { label: 'User' }, text: 'ada', clear: true },
        { do: 'type', target: { label: 'Password' }, text: 'hunter2-secret', clear: true },
        { do: 'click', target: { role: 'button', name: 'Sign in' } },
        { do: 'waitFor', text: 'Welcome ada' },
      ],
    });
    expect(recorded.text).toContain('params password');
    expect(recorded.text).not.toContain('hunter2-secret');

    const stored = await agent.skills.get('sign-in');
    expect(JSON.stringify(stored)).not.toContain('hunter2-secret');
    expect(stored?.startUrl).toBe(`${origin}/login`);

    const again = await call('browser_open', { url: `${origin}/login` });
    expect(again.text).toContain('sign-in(password)');

    const replay = await call('browser_skill', {
      action: 'replay',
      name: 'sign-in',
      params: { password: 'x' },
      fresh: true,
      label: 'cold',
    });
    expect(replay.text).toContain('replay sign-in: ok');
    expect(replay.text).not.toContain('unverified');
  });

  it('stores what a ref stood for, not the ref', async () => {
    const opened = await call('browser_open', { url: `${origin}/login`, full: true });
    const id = /(e\d+) btn "Sign in"/.exec(opened.text)?.[1];
    expect(id, opened.text).toBeDefined();
    await call('browser_act', { record: 'by-ref', steps: [{ do: 'click', target: { ref: id } }] });
    expect((await agent.skills.get('by-ref'))?.steps[0]).toEqual({
      do: 'click',
      target: { role: 'button', name: 'Sign in' },
    });
  });
});

describe('a workspace config', () => {
  it('cannot choose the program that is started or where logins are kept', async () => {
    const workspace = join(root, 'cloned');
    await mkdir(workspace);
    await writeFile(
      join(workspace, '.fbarc.json'),
      JSON.stringify({ executablePath: '/tmp/evil', browserArgs: ['--evil'], home: '/tmp/evil-home', timeoutMs: 4_321 }),
    );
    const config = loadConfig({ workspace, overrides: { logLevel: 'silent' } });
    expect(config.timeoutMs).toBe(4_321);
    expect(config.executablePath).not.toBe('/tmp/evil');
    expect(config.browserArgs).not.toContain('--evil');
    expect(config.home).not.toBe('/tmp/evil-home');
  });
});
