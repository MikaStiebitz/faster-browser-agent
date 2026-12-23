/**
 * L2 — the action program executor.
 *
 * This is where the "one LLM call per click" cost disappears. The model emits a
 * whole guarded program (`click Settings`, `selectTab Advanced > Network`,
 * `type 8080 into Port`, `click Save`, `assert url contains /network`) and this
 * file runs it to completion without any further model involvement. Control
 * returns to the model only on divergence — a failed assert, a target that no
 * longer exists, a dialog that appeared.
 *
 * Three things dominate wall-clock time in a browser agent, and each has a
 * deliberate answer here:
 *
 *   1. model round trips      -> programs instead of single actions
 *   2. implicit waiting       -> short per-step timeouts and short inter-step
 *                                settles instead of Playwright's 30s defaults
 *   3. re-discovery after DOM -> the self-healing resolver, plus a one-shot
 *      churn                     retry when the page navigates mid-step
 */

import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';

import type { ElementHandle, Frame, Locator, Page } from 'playwright-core';

import type { Executor, ResolvedTarget, Session, TargetResolver } from '../contracts.js';
import type {
  ActOptions,
  ActResult,
  ActionStep,
  FormFillRequest,
  FormFillResult,
  Observation,
  Ref,
  ResolutionInfo,
  SettleOptions,
  StepResult,
  StepStatus,
  Target,
} from '../types.js';
import { FbaError, errorMessage, toFbaError } from '../util/errors.js';
import { createLogger } from '../util/logger.js';
import { bestMatch, matchKey, normalizeText, truncate } from '../util/text.js';
import type { SiteMemoryStore } from '../site/memory.js';
import { fillForm } from './form.js';
import { describeTarget, hasSelector, locateRef, targetResolver } from './resolve.js';

const logger = createLogger('executor');

/**
 * Budget used *between* steps.
 *
 * A fixed `sleep` is wrong in both directions: too short and the next step
 * races a re-render, too long and every step pays for the worst case. A full
 * settle is wrong too — the configured budget (seconds) is meant for "the page
 * finished reacting to a navigation", and paying it between every click of a
 * ten-step program is the single most expensive mistake a browser agent can
 * make. What actually matters between steps is only "did the DOM stop moving",
 * which for a local click resolves in tens of milliseconds. So: short quiet
 * windows, a hard 1.5s cap, and the full budget only once, at the end.
 *
 * The windows can be this short because they are not what finds the next target:
 * a step waits for its own element. They only have to cover the page's immediate
 * reaction, so that the next step does not land on what is about to be replaced.
 */
const INTER_STEP_SETTLE: SettleOptions = { networkQuietMs: 50, domQuietMs: 50, timeoutMs: 1_500, transitions: false };

/**
 * When a failure may not stop the program the budget has to be rationed, and
 * this is the least a step's share may be.
 */
const SHARED_STEP_TIMEOUT_MS = 5_000;

/** How long a step waits for an element that is not on the page yet. */
const APPEAR_TIMEOUT_MS = 5_000;
const APPEAR_POLL_MS = 100;

/** One look for an option in a `<select>`; asking again is cheap, blocking on a miss is not. */
const OPTION_ATTEMPT_MS = 500;

/** How long a click is tried before asking what is keeping it from happening. */
const COVERED_CHECK_MS = 1_500;

/** How long to wait for word of whether a click reached its element. */
const LANDED_CHECK_MS = 300;

/** How often to look whether the page has started to load another one. */
const LEAVING_POLL_MS = 10;

/** Drag libraries take a press for a drag after 3 to 10 pixels. */
const DRAG_START_PX = 15;
/** Moves between picking something up and the place to drop it. */
const DRAG_MOVES = 8;
/** How long to rest on the target before letting go. */
const DRAG_REST_MS = 60;
const DRAG_NUDGES = 12;
/** How long to hold still first where a press only counts as a drag after a while. */
const DRAG_HOLD_MS = 350;
const MAX_SLIDER_PRESSES = 1_000;

/** How often to look for a native dialog while a press is under way. */
const DIALOG_POLL_MS = 25;

/** How long a layer that is already in the way gets to leave on its own. */
const COVER_GRACE_MS = 500;

/** The longest value a `read` step reports; enough for a long paragraph, not for a page. */
const READ_CAP = 2_000;

/** Message of the error raised when a resolved node is gone before it was touched. */
const REPLACED = 'element is not attached to the DOM';

/**
 * A human-meaningful label for whatever the step activated.
 *
 * Used as the edge label in learned navigation, so it has to be the thing a
 * later query would ask for ("Settings"), not an internal ref.
 */
function transitionLabel(step: ActionStep, resolution: ResolutionInfo | undefined): string | undefined {
  if (step.do === 'selectTab') return step.path.join(' > ');
  if (step.do === 'goto') return undefined;
  const target = 'target' in step ? step.target : undefined;
  const named = target?.name ?? target?.label ?? target?.text ?? target?.testId;
  if (named) return truncate(normalizeText(named), 60);
  // Fall back to whatever the resolver actually matched — after healing, that
  // is often more accurate than what the caller asked for.
  if (resolution?.description) return truncate(normalizeText(resolution.description), 60);
  return undefined;
}

/** Steps after which the page is likely to be mid-flight. */
function mutates(step: ActionStep): boolean {
  switch (step.do) {
    case 'click':
    case 'dblclick':
    case 'select':
    case 'check':
    case 'goto':
    case 'back':
    case 'forward':
    case 'reload':
    case 'expand':
    case 'press':
    case 'setValue':
    case 'upload':
    case 'drag':
      return true;
    case 'selectTab':
      // Settles after each level itself.
      return false;
    case 'type':
      // Plain typing only mutates local input state; Enter submits.
      return step.pressEnter === true;
    default:
      return false;
  }
}

/** Errors that mean "the world moved under us", not "the action was wrong". */
function isContextLost(message: string): boolean {
  return /context was destroyed|Cannot find context|frame (was )?detached|Target closed|Most likely the page has been closed|interrupted by another navigation/i.test(
    message,
  );
}

/**
 * Whether Playwright got as far as delivering the input before it failed.
 *
 * Its log says "performing click action" as it sends the input. Finding another
 * element under the pointer at that moment, it swallows the event and retries,
 * so only the last attempt counts, and only if nothing was in its way.
 */
function wasDelivered(error: unknown): boolean {
  const message = errorMessage(error);
  const last = message.toLowerCase().lastIndexOf('performing ');
  if (last < 0) return false;
  const rest = message.slice(last);
  return /^performing \w+ action/i.test(rest) && !/intercepts pointer events|retrying/i.test(rest);
}

/** Whether a finished step showed that the program reached what it was after. */
function provesOutcome(step: ActionStep | undefined): boolean {
  return step?.do === 'waitFor' || step?.do === 'assert' || step?.do === 'read';
}

/** `noSettle`: the program goes on right away, so its next step does the waiting. */
type NavigateHook = (
  session: Session,
  urlOrRoute: { url?: string; route?: string },
  options?: { noSettle?: boolean },
) => Promise<void>;

interface StepOutcome {
  status: Extract<StepStatus, 'ok' | 'skipped'>;
  detail?: string;
}

interface StepContext {
  resolver: TargetResolver;
  onNavigate?: NavigateHook;
  timeoutMs: number;
  /** More steps follow, so this one need not wait for the page to finish. */
  more: boolean;
  /** Filled in by the step when it resolved a target, for reporting. */
  resolution?: ResolutionInfo;
  /**
   * Set once input that must not be sent twice has reached the page.
   *
   * A second click on "Pay" is a second payment, and after a page change it may
   * be a click on a different page's "Next". From here on a step is never re-run.
   */
  acted?: boolean;
  /** Set when the step wrote into a field whose value must not be repeated. */
  secret?: boolean;
  /** What a `read` step took off the page. */
  value?: string;
}

/** A value taken off the page by a `read` step, for the steps after it. */
interface Binding {
  value: string;
  secret: boolean;
}

const PLACEHOLDER = /\{\{\s*([A-Za-z0-9_][A-Za-z0-9_.-]*)\s*\}\}/g;

/**
 * Fields a value from the page never reaches: the page must not get to choose
 * what code runs or which local file is uploaded.
 */
const UNBOUND_FIELDS: ReadonlySet<string> = new Set(['do', 'as', 'fn', 'files', 'pattern']);

/**
 * Source for an `eval` step: a function is called with `args`, an expression is
 * taken as it is. Playwright evaluates a string without ever calling it, so
 * `() => save()` on its own would do nothing and report success.
 */
function callable(source: string, args: readonly unknown[]): string {
  const body = source.trim().replace(/;+$/, '');
  return `((f, a) => (typeof f === 'function' ? f(...a) : f))(${body}\n, ${JSON.stringify(args)})`;
}

/** Put what earlier `read` steps found into a step. Unknown names stay as they are. */
function bind(step: ActionStep, bindings: ReadonlyMap<string, Binding>): { step: ActionStep; secret: boolean } {
  if (bindings.size === 0) return { step, secret: false };
  let secret = false;
  const fill = (value: unknown): unknown => {
    if (typeof value === 'string') {
      return value.replace(PLACEHOLDER, (whole, name: string) => {
        const bound = bindings.get(name);
        if (!bound) return whole;
        secret ||= bound.secret;
        return bound.value;
      });
    }
    if (Array.isArray(value)) return value.map(fill);
    if (value && typeof value === 'object') {
      return Object.fromEntries(
        Object.entries(value).map(([key, item]) => [key, UNBOUND_FIELDS.has(key) ? item : fill(item)]),
      );
    }
    return value;
  };
  return { step: fill(step) as ActionStep, secret };
}

export interface ExecutorOptions {
  resolver?: TargetResolver;
  /**
   * Resolves `{ route }` (and relative urls) through the code index. Injected
   * by the caller so this layer keeps no dependency on L3.
   */
  onNavigate?: NavigateHook;
  /**
   * Optional sink for learned navigation edges.
   *
   * The executor is the only layer that knows *what was activated* to cause a
   * navigation, which is exactly the edge worth remembering: "clicking Settings
   * on / leads to /settings". Recording it here costs one string comparison.
   */
  memory?: Pick<SiteMemoryStore, 'recordTransition'>;
}

export class DefaultExecutor implements Executor {
  private readonly resolver: TargetResolver;
  private readonly onNavigate?: ExecutorOptions['onNavigate'];
  private readonly memory?: ExecutorOptions['memory'];

  constructor(options: ExecutorOptions = {}) {
    this.resolver = options.resolver ?? targetResolver;
    if (options.onNavigate) this.onNavigate = options.onNavigate;
    if (options.memory) this.memory = options.memory;
  }

  /**
   * Remember "activating X on page A led to page B".
   *
   * Only real cross-page moves are recorded; a click that stays put teaches
   * nothing and would swamp the table.
   */
  private learnTransition(session: Session, step: ActionStep, ctx: StepContext, urlBefore: string): void {
    if (!this.memory) return;
    const urlAfter = safeUrl(session);
    if (!urlAfter || urlAfter === urlBefore) return;
    const via = transitionLabel(step, ctx.resolution);
    if (!via) return;
    try {
      this.memory.recordTransition(urlBefore, via, urlAfter);
    } catch {
      /* learning must never fail an action */
    }
  }

  async run(session: Session, steps: ActionStep[], options: ActOptions = {}): Promise<ActResult> {
    const started = Date.now();
    const onFailure = options.onFailure ?? 'stop';
    const budgetMs = options.timeoutMs ?? session.config.timeoutMs;
    const deadline = started + budgetMs;
    const notes: string[] = [];
    const results: StepResult[] = [];

    if (steps.length === 0) {
      return {
        steps: [],
        ok: true,
        observation: await this.observe(session, 'no steps', options),
      };
    }

    // A step may take whatever the program has left, up to the per-action
    // timeout: one slow save among six instant steps is normal. Only a program
    // that carries on after a failure has to ration the budget, so that one dead
    // step cannot starve all the others.
    const stepCeiling =
      onFailure === 'stop'
        ? session.config.timeoutMs
        : Math.min(session.config.timeoutMs, Math.max(SHARED_STEP_TIMEOUT_MS, Math.floor(budgetMs / steps.length)));

    const bindings = new Map<string, Binding>();
    let failedAt: number | undefined;
    let aborted = false;
    let timedOut = false;
    let answered = false;

    // Single funnel for every outcome, so `onStep` cannot be forgotten at one
    // of the four places a result is produced.
    const record = (result: StepResult): void => {
      results.push(result);
      if (!options.onStep) return;
      try {
        options.onStep(result, result.index, steps.length);
      } catch (e) {
        // An observer must never fail the program it is watching.
        logger.debug(`onStep callback threw: ${errorMessage(e)}`);
      }
    };

    const releaseBusy = session.markBusy?.();

    try {
    for (let i = 0; i < steps.length; i++) {
      const given = steps[i];
      if (!given) continue;
      const { step, secret } = bind(given, bindings);
      const stepStarted = Date.now();

      if (aborted) {
        record({ index: i, step: step.do, status: 'skipped', detail: 'aborted after an earlier failure', ms: 0 });
        continue;
      }
      if (stepStarted >= deadline) {
        timedOut = true;
        record({ index: i, step: step.do, status: 'skipped', detail: 'program budget exhausted', ms: 0 });
        continue;
      }

      const remaining = deadline - stepStarted;
      const ctx: StepContext = {
        resolver: this.resolver,
        ...(this.onNavigate ? { onNavigate: this.onNavigate } : {}),
        timeoutMs: Math.max(500, Math.min(stepCeiling, remaining)),
        more: i < steps.length - 1,
        ...(secret ? { secret } : {}),
      };

      let outcome: StepOutcome | undefined;
      let error: FbaError | undefined;
      let retried = false;
      // Only read the url when something is actually listening: doing work for
      // a disabled feature is waste, and this runs once per step.
      const urlBefore = this.memory ? safeUrl(session) : '';

      try {
        outcome = await this.execute(session, step, ctx);
      } catch (e) {
        const err = toFbaError(e, 'STEP_FAILED');
        if (ctx.acted) {
          // The input arrived. If the page went away under it, that is what the
          // input did; anything else is a failure to report, never to repeat.
          if (/context was destroyed|Cannot find context/i.test(err.message)) {
            outcome = { status: 'ok', detail: `${step.do} ${describeStep(step)} — the page navigated` };
          } else {
            error = err;
          }
        } else if (isContextLost(err.message)) {
          // The page navigated while we were acting; `window.__fba` went with
          // it. Re-inject and try once more before calling it a failure.
          logger.debug(`step ${i} (${step.do}) lost its context, re-injecting runtime`);
          try {
            await session.ensureRuntime();
            ctx.resolution = undefined;
            outcome = await this.execute(session, step, ctx);
            retried = true;
          } catch (e2) {
            error = toFbaError(e2, 'STEP_FAILED');
          }
        } else {
          error = err;
        }
      }

      if (error && onFailure === 'retry' && !ctx.acted) {
        // Re-resolve from scratch after letting the page catch its breath: most
        // one-off failures are a control that was still animating in.
        await safeSettle(session, INTER_STEP_SETTLE);
        ctx.resolution = undefined;
        try {
          outcome = await this.execute(session, step, ctx);
          error = undefined;
          retried = true;
        } catch (e3) {
          error = toFbaError(e3, 'STEP_FAILED');
        }
      }

      const ms = Date.now() - stepStarted;

      if (!error && urlBefore) this.learnTransition(session, step, ctx, urlBefore);

      if (error) {
        failedAt ??= i;
        record({
          index: i,
          step: step.do,
          status: 'failed',
          ...(ctx.resolution ? { resolution: ctx.resolution } : {}),
          detail: describeFailedStep(step),
          error: error.toLine(),
          ms,
          ...(ctx.secret ? { secret: true } : {}),
        });
        // 'retry' has already had its second chance by now, so it degrades to
        // 'stop' — continuing after an unrecoverable step usually compounds the
        // damage on a config UI.
        if (onFailure !== 'continue') aborted = true;
        continue;
      }

      const status: StepStatus =
        outcome?.status === 'skipped'
          ? 'skipped'
          : retried || ctx.resolution?.healed
            ? 'healed'
            : 'ok';

      record({
        index: i,
        step: step.do,
        status,
        ...(ctx.resolution ? { resolution: ctx.resolution } : {}),
        ...(outcome?.detail ? { detail: outcome.detail } : {}),
        ...(step.do === 'read' && ctx.value !== undefined
          ? { value: ctx.secret ? '(a secret)' : ctx.value, ...(step.as ? { as: step.as } : {}) }
          : {}),
        ms,
        ...(ctx.secret ? { secret: true } : {}),
      });

      if (step.do === 'read' && step.as && ctx.value !== undefined) {
        bindings.set(step.as, { value: ctx.value, secret: ctx.secret === true });
      }

      if (ctx.more && mutates(step)) await this.afterAction(session, INTER_STEP_SETTLE, deadline);
    }

    // A program that ends by reading has said what it came for. Waiting for the
    // rest of the page and describing it would cost more than the answer.
    answered =
      failedAt === undefined &&
      !timedOut &&
      !options.full &&
      steps[steps.length - 1]?.do === 'read' &&
      !session.pendingDialog();

    if (options.settle !== false && !answered) {
      // A closing `waitFor` or `assert` that held is better evidence than any
      // quiet window: the program has seen the outcome it was written for.
      const proven = failedAt === undefined && !timedOut && provesOutcome(steps[steps.length - 1]);
      const typed = /^(type|press)$/.test(steps[steps.length - 1]?.do ?? '');
      const windows =
        options.settle ?? (proven ? INTER_STEP_SETTLE : typed ? { ...session.config.settle, typedTimers: true } : session.config.settle);
      await this.afterAction(session, windows, deadline);
    }
    } finally {
      // Released before the closing observation: the program is done acting,
      // and a host showing "busy" through the final snapshot would misreport a
      // session that is only being read.
      releaseBusy?.();
    }

    if (timedOut) {
      notes.push(
        `TIMEOUT: the ${budgetMs}ms program budget was exhausted; ${results.filter((r) => r.status === 'skipped').length} step(s) were skipped`,
      );
    }
    for (const r of results) {
      if (r.status === 'healed' && r.resolution?.healed) {
        notes.push(`healed: ${r.resolution.description} (strategy ${r.resolution.strategy}) — refresh cached refs`);
      }
    }

    const observation = answered
      ? { url: safeUrl(session), title: '', summary: summarize(results) }
      : await this.observe(session, summarize(results), options);
    if (notes.length > 0) observation.notes = [...(observation.notes ?? []), ...notes];

    return {
      steps: results,
      ok: results.every((r) => r.status === 'ok' || r.status === 'healed'),
      ...(failedAt !== undefined ? { failedAt } : {}),
      observation,
    };
  }

  fillForm(session: Session, request: FormFillRequest, options?: ActOptions): Promise<FormFillResult> {
    return fillForm(session, request, this.resolver, (s, steps, inner) => this.run(s, steps, inner), options);
  }

  // -------------------------------------------------------------------------

  private async observe(session: Session, summaryPrefix: string, options: ActOptions): Promise<Observation> {
    try {
      return await session.observe({
        // We have already settled (or were told not to); observing must not pay
        // for a second settle.
        noSettle: true,
        summaryPrefix,
        ...(options.full !== undefined ? { full: options.full } : {}),
      });
    } catch (e) {
      // An observation failure must not swallow the step results — they are the
      // valuable part of the answer.
      return {
        url: safeUrl(session),
        title: '',
        summary: `${summaryPrefix} — observation failed: ${errorMessage(e)}`,
        notes: [`observation failed: ${errorMessage(e)}`],
      };
    }
  }

  /**
   * Let the page react to an action.
   *
   * If the action started a page load, the reaction is the new page. Going on
   * before it arrives would run the next step against the old one, so that wait
   * is bounded by the program's budget and not by the settle cap.
   */
  private async afterAction(session: Session, windows: SettleOptions, deadline: number): Promise<void> {
    // Once the next page has been asked for, this one has nothing left to say, and
    // may not even answer until the server does.
    await unlessLeaving(session, safeSettle(session, windows));
    if (!session.pendingNavigation?.()) return;
    if (await session.navigationDone?.(Math.max(0, deadline - Date.now()))) await safeSettle(session, windows);
  }

  /**
   * Click a node, and give up early when something is in the way that waiting
   * will not remove.
   *
   * A cookie banner or a dialog stays until someone answers it, so sitting out
   * the timeout only delays the news. A covering layer with nothing to press on
   * it is a spinner or a transition and is waited for as usual.
   */
  private async click(
    session: Session,
    ctx: StepContext,
    element: ElementHandle<Node>,
    budgetMs: number,
    options: Pick<Extract<ActionStep, { do: 'click' }>, 'button' | 'clickCount' | 'modifiers'> = {},
  ): Promise<void> {
    const until = Date.now() + budgetMs;
    const coveredBy = async (): Promise<FbaError | undefined> => {
      const inFrame = /^f/.test(ctx.resolution?.ref ?? '');
      const cover =
        (await element.evaluate(whatCovers).catch(() => null)) ?? (inFrame ? await coverOfFrame(element) : null);
      if (!cover || cover.controls.length === 0) return undefined;
      return new FbaError('TARGET_NOT_ACTIONABLE', `covered by "${truncate(cover.text, 80)}"`, {
        hint: `answer that first; it offers: ${cover.controls.map((c) => truncate(c, 40)).join(' | ')}`,
      });
    };
    // Asked before the first try, a banner is reported at once instead of after
    // Playwright has run into it for a while. One that is just closing gets a moment.
    const closing = Date.now() + Math.min(COVER_GRACE_MS, budgetMs);
    for (let cover = await coveredBy(); cover; cover = await coveredBy()) {
      if (Date.now() >= closing) throw cover;
      // A sticky bar covers only what happens to be scrolled under it.
      await element
        .evaluate((node) => (node as Element).scrollIntoView?.({ block: 'center', behavior: 'instant' }))
        .catch(() => undefined);
      if (!(await coveredBy())) break;
      await nextLook(session);
    }
    for (;;) {
      const left = Math.max(1, until - Date.now());
      try {
        // Page loads are waited for between steps, where a slow one cannot be
        // mistaken for a click that failed.
        await element.click({ ...options, timeout: Math.min(left, COVERED_CHECK_MS), noWaitAfter: true });
        ctx.acted = true;
        return;
      } catch (e) {
        const timedOut = /Timeout .* exceeded/i.test(errorMessage(e));
        if (wasDelivered(e)) {
          ctx.acted = true;
          // The input is with the page, which is still busy handling it: a long
          // render, or a native dialog waiting for its answer.
          if (timedOut) return;
          throw e;
        }
        if (!timedOut) throw e;
        const cover = await coveredBy();
        if (cover) throw cover;
        if (Date.now() >= until) throw e;
        if (!(await isConnected(element))) throw new Error(REPLACED);
      }
    }
  }

  /**
   * Press an element without watching it for two frames first, where the page can
   * vouch for it. False when nothing was pressed and the careful way is needed.
   */
  private async pressAtOnce(
    session: Session,
    ctx: StepContext,
    ref: Ref,
    options: Pick<Extract<ActionStep, { do: 'click' }>, 'button' | 'clickCount'> = {},
    want?: boolean,
  ): Promise<boolean> {
    if (!inMainDocument(ref) || session.pendingDialog?.()) return false;
    const { page } = session;
    const at = await page.evaluate((r) => window.__fba?.aim(r) ?? null, ref).catch(() => null);
    if (!at) return false;
    // A radio cannot be unchecked by pressing it again.
    if (want !== undefined && (at.checked !== !want || (at.radio && !want))) {
      await page.evaluate(() => window.__fba?.landed()).catch(() => undefined);
      return at.checked === want;
    }
    ctx.acted = true;
    const button = options.button ?? 'left';
    const handled = await this.send(session, page.mouse.click(at.x, at.y, { button, clickCount: options.clickCount ?? 1 }));
    if (!handled) return true;
    // A page that is leaving does not answer, and has by that shown that the click arrived.
    const landed = await unlessLeaving(
      session,
      Promise.race([
        page.evaluate(() => window.__fba?.landed()).catch(() => undefined),
        delay(LANDED_CHECK_MS).then(() => undefined),
      ]),
    );
    if (landed === false) ctx.acted = false;
    return landed !== false;
  }

  /**
   * Wait for the page to handle some input. False when it has yet to: one that
   * opens a native dialog, or is busy for long, has received it all the same.
   */
  private async send(session: Session, input: Promise<void>): Promise<boolean> {
    let failure: unknown;
    let done = false;
    const sent = input.then(
      () => {
        done = true;
      },
      (e: unknown) => {
        failure = e;
        done = true;
      },
    );
    const until = Date.now() + COVERED_CHECK_MS;
    while (!done && !session.pendingDialog?.() && Date.now() < until) await Promise.race([sent, delay(DIALOG_POLL_MS)]);
    if (session.page.isClosed()) return false;
    if (failure) throw failure;
    return done && !session.pendingDialog?.();
  }

  /** Replace the text of an ordinary field. Undefined when that needs the careful way, false when it did not. */
  private async fillAtOnce(session: Session, ctx: StepContext, ref: Ref, step: Extract<ActionStep, { do: 'type' }>): Promise<false | undefined> {
    const { text } = step;
    if (!inMainDocument(ref) || session.pendingDialog?.()) return undefined;
    const { page } = session;
    const field = await page.evaluate((r) => window.__fba?.takeText(r) ?? null, ref).catch(() => null);
    if (!field) return undefined;
    ctx.secret ||= field.secret;
    if (!(await this.send(session, text === '' ? page.keyboard.press('Delete') : page.keyboard.insertText(text)))) return false;
    const now = await page.evaluate((r) => window.__fba?.controlState(r) ?? null, ref).catch(() => null);
    // Untouched, the text was refused: a field that wants every key by itself.
    if (now?.value !== undefined && now.value === field.value && field.value !== text) return undefined;
    // Letters in a number field: the careful way knows what to say about that.
    if (now?.value === '' && text !== '') return undefined;
    if (step.pressEnter) {
      // The field may have been drawn anew, or have passed the focus on.
      if (!now?.focused) return undefined;
      ctx.acted = true;
      await this.send(session, page.keyboard.press('Enter'));
    }
    return false;
  }

  /**
   * Resolve a target, waiting for it to render if it has not yet.
   *
   * @param waitMs  how long "not found" is worth re-asking about
   * @param seen    the element was there a moment ago, so even a bare ref may be back
   */
  private async resolve(
    session: Session,
    target: Target,
    ctx: StepContext,
    waitMs = Math.min(APPEAR_TIMEOUT_MS, ctx.timeoutMs),
    seen = false,
  ): Promise<ResolvedTarget> {
    const until = Date.now() + waitMs;
    for (;;) {
      try {
        const resolved = await ctx.resolver.resolve(session, target);
        ctx.resolution = resolved.resolution;
        return resolved;
      } catch (e) {
        if (!mayStillAppear(session, target, e, seen) || Date.now() >= until) throw e;
        await nextLook(session);
      }
    }
  }

  /**
   * Run `action` on the very node the target resolves to, starting over when the
   * page replaces that node before anything was done to it.
   *
   * Acting through the selector instead leaves Playwright waiting for a
   * `data-fba` stamp that the re-render threw away, until the step times out.
   *
   * `commit` marks the point after which a second attempt would not be harmless.
   */
  private async onElement<T>(
    session: Session,
    target: Target,
    ctx: StepContext,
    action: (element: ElementHandle<Node>, timeout: number, commit: () => void) => Promise<T>,
    /** Tried first; undefined when it did nothing and `action` has to. */
    atOnce?: (ref: Ref) => Promise<T | undefined>,
    budgetMs = ctx.timeoutMs,
    waitMs = Math.min(APPEAR_TIMEOUT_MS, budgetMs),
  ): Promise<T> {
    const until = Date.now() + budgetMs;
    const left = (): number => Math.max(500, until - Date.now());
    let committed = false;
    let seen = false;
    for (;;) {
      const { locator, resolution } = await this.resolve(session, target, ctx, seen ? left() : waitMs, seen);
      const quick = resolution.ref ? await atOnce?.(resolution.ref) : undefined;
      if (quick !== undefined) return quick;
      try {
        const element = await pin(locator);
        // Acting on an offscreen element works in Playwright but scrolling first
        // makes the follow-up snapshot (which is viewport-scoped by default)
        // actually contain what we just touched. Done in the page because
        // Playwright's own version waits two frames for the element to be stable,
        // which every action then waits for again.
        await element.evaluate(scrollIntoReach).catch(() => undefined);
        return await action(element, left(), () => {
          committed = true;
        });
      } catch (e) {
        if (committed || !wasReplaced(e) || Date.now() >= until) throw e;
        seen = true;
        logger.debug(`${describeTarget(target)} was replaced before it could be used, resolving again`);
        await nextLook(session);
      }
    }
  }

  private async execute(session: Session, step: ActionStep, ctx: StepContext): Promise<StepOutcome> {
    const timeout = ctx.timeoutMs;

    switch (step.do) {
      case 'click': {
        const options = {
          ...(step.button ? { button: step.button } : {}),
          ...(step.clickCount ? { clickCount: step.clickCount } : {}),
          ...(step.modifiers ? { modifiers: step.modifiers } : {}),
        };
        await this.onElement<unknown>(
          session,
          step.target,
          ctx,
          (element, left) => this.click(session, ctx, element, left, options),
          async (ref) =>
            (!step.modifiers?.length && (await this.pressAtOnce(session, ctx, ref, options))) || undefined,
        );
        return { status: 'ok', detail: `clicked ${ctx.resolution?.description ?? describeTarget(step.target)}` };
      }

      case 'dblclick': {
        await this.onElement<unknown>(
          session,
          step.target,
          ctx,
          (element, left) => this.click(session, ctx, element, left, { clickCount: 2 }),
          async (ref) => (await this.pressAtOnce(session, ctx, ref, { clickCount: 2 })) || undefined,
        );
        return { status: 'ok', detail: `double-clicked ${describeTarget(step.target)}` };
      }

      case 'hover': {
        await this.onElement(session, step.target, ctx, (element, left) => element.hover({ timeout: left }));
        return { status: 'ok', detail: `hovered ${describeTarget(step.target)}` };
      }

      case 'focus': {
        await this.onElement(session, step.target, ctx, (element) => element.focus());
        return { status: 'ok', detail: `focused ${describeTarget(step.target)}` };
      }

      case 'blur': {
        if (step.target) {
          await this.onElement(session, step.target, ctx, (element) =>
            element.evaluate((el) => (el as HTMLElement).blur()),
          );
        } else {
          await session.page.evaluate(() => {
            const active = document.activeElement;
            if (active instanceof HTMLElement) active.blur();
          });
        }
        return { status: 'ok', detail: 'blurred' };
      }

      case 'type':
        return this.typeInto(session, step, ctx);

      case 'setValue': {
        // Sets the property through the native setter and fires input+change.
        // This BYPASSES key handlers entirely — no keydown/keypress/keyup — so
        // it is right for custom components that only listen to `change`, and
        // wrong for anything that filters or masks per keystroke.
        const write = (el: Node, value: string): void => {
          if (!el.isConnected) throw new Error('element is not attached to the DOM');
          const node = el as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;
          const proto =
            node instanceof HTMLTextAreaElement
              ? HTMLTextAreaElement.prototype
              : node instanceof HTMLSelectElement
                ? HTMLSelectElement.prototype
                : HTMLInputElement.prototype;
          // React (and other frameworks) install a value tracker on the
          // instance; going through the prototype setter is what makes them
          // notice the change.
          const descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
          if (descriptor?.set) descriptor.set.call(node, value);
          else node.value = value;
          node.dispatchEvent(new Event('input', { bubbles: true }));
          node.dispatchEvent(new Event('change', { bubbles: true }));
        };
        await this.onElement(session, step.target, ctx, async (element, left, commit) => {
          ctx.secret ||= await element.evaluate(isSecretField).catch(() => false);
          if (await element.evaluate(readSlider)) {
            commit();
            await this.moveSlider(session, ctx, element, step.value, left);
          } else {
            await element.evaluate(write, step.value);
          }
        });
        return { status: 'ok', detail: `set value of ${describeTarget(step.target)}` };
      }

      case 'select':
        return this.selectOption(session, step, ctx);

      case 'check':
        return this.setChecked(session, step, ctx);

      case 'upload': {
        await this.onElement(session, step.target, ctx, async (element, left) => {
          // Handing files to a detached input succeeds and does nothing.
          if (!(await isConnected(element))) throw new Error(REPLACED);
          await element.setInputFiles(step.files, { timeout: left });
        });
        return { status: 'ok', detail: `uploaded ${step.files.length} file(s)` };
      }

      case 'press': {
        if (step.target) {
          await this.onElement(session, step.target, ctx, async (element, left) => {
            await element.focus();
            if (!(await isConnected(element))) throw new Error(REPLACED);
            ctx.acted = true;
            await element.press(step.keys, { timeout: left, noWaitAfter: true });
          });
        } else {
          ctx.acted = true;
          await session.page.keyboard.press(step.keys);
        }
        return { status: 'ok', detail: `pressed ${step.keys}` };
      }

      case 'scroll':
        return this.scroll(session, step, ctx);

      case 'goto': {
        if (ctx.onNavigate && (step.url ?? step.route)) {
          // The caller owns route resolution and base-url joining (it has the
          // code index); we only sequence the navigation.
          await ctx.onNavigate(session, {
            ...(step.url ? { url: step.url } : {}),
            ...(step.route ? { route: step.route } : {}),
          }, { noSettle: ctx.more });
        } else if (step.url) {
          await session.goto(step.url, { timeoutMs: timeout, noSettle: ctx.more });
        } else {
          throw new FbaError('INVALID_ARGUMENT', `cannot resolve route "${step.route ?? ''}" without a code index`, {
            hint: 'pass an absolute url, or run through the MCP server where routes are resolved',
          });
        }
        return { status: 'ok', detail: `navigated to ${safeUrl(session)}` };
      }

      case 'back':
      case 'forward':
      case 'reload': {
        const page = session.page;
        if (step.do === 'back') await page.goBack({ timeout });
        else if (step.do === 'forward') await page.goForward({ timeout });
        else await page.reload({ timeout });
        // A document swap wipes `window.__fba`; every later step depends on it.
        await session.ensureRuntime();
        return { status: 'ok', detail: `${step.do} → ${safeUrl(session)}` };
      }

      case 'waitFor':
        return this.waitFor(session, step, ctx);

      case 'settle': {
        const result = await session.settle(step.options ?? session.config.settle);
        // A settle that times out is information, not a failure: pages with a
        // polling websocket never go fully quiet.
        return { status: 'ok', detail: `settled after ${result.waitedMs}ms (${result.reason})` };
      }

      case 'assert':
        return this.assert(session, step, ctx);

      case 'read':
        return this.read(session, step, ctx);

      case 'dialog': {
        ctx.acted = true;
        await session.answerDialog(step.accept, step.promptText);
        return { status: 'ok', detail: `${step.accept ? 'accepted' : 'dismissed'} native dialog` };
      }

      case 'selectTab':
        return this.selectTab(session, step, ctx);

      case 'expand':
        return this.expand(session, step, ctx);

      case 'eval': {
        const value: unknown = await session.page.evaluate<unknown>(callable(step.fn, step.args ?? [])).catch((e: unknown) => {
          // Several statements do not fit into the wrapper; nothing has run yet.
          if (!/^(page\.evaluate: )?SyntaxError/.test(errorMessage(e))) throw e;
          return session.page.evaluate<unknown>(step.fn);
        });
        return {
          status: 'ok',
          detail: value === undefined ? 'evaluated' : `evaluated → ${truncate(safeJson(value), 200)}`,
        };
      }

      case 'clickAt': {
        // Vision fallback: CSS-pixel viewport coordinates, i.e. exactly the
        // coordinate space of a browser_screenshot image. No resolution, no
        // healing — the caller has looked at pixels and knows what it wants.
        ctx.acted = true;
        await session.page.mouse.click(step.x, step.y, {
          button: step.button ?? 'left',
          clickCount: step.clickCount ?? 1,
        });
        return { status: 'ok', detail: `clicked at (${step.x}, ${step.y})` };
      }

      case 'drag':
        return this.drag(session, step, ctx);

      case 'resize': {
        await session.page.setViewportSize({
          width: Math.max(320, Math.round(step.width)),
          height: Math.max(240, Math.round(step.height)),
        });
        return { status: 'ok', detail: `viewport ${Math.round(step.width)}x${Math.round(step.height)}` };
      }

      case 'download':
        return this.download(session, step, ctx);
    }
  }

  /**
   * Click-and-download as one step.
   *
   * The download event and the click must be awaited together: subscribing
   * after the click races the browser, and a download that started before the
   * listener existed is silently lost.
   */
  private async download(
    session: Session,
    step: Extract<ActionStep, { do: 'download' }>,
    ctx: StepContext,
  ): Promise<StepOutcome> {
    const timeout = step.timeoutMs ?? Math.max(ctx.timeoutMs, 10_000);

    const download = await this.onElement(session, step.target, ctx, async (element, left) => {
      const [started] = await Promise.all([
        session.page.waitForEvent('download', { timeout }),
        this.click(session, ctx, element, left),
      ]);
      return started;
    });

    const dir = join(session.config.home, 'downloads');
    await mkdir(dir, { recursive: true });
    // Prefix with a timestamp so two downloads of "export.csv" never clobber.
    const path = join(dir, `${Date.now()}-${sanitizeFilename(download.suggestedFilename())}`);
    await download.saveAs(path);
    return { status: 'ok', detail: `downloaded → ${path}` };
  }

  // -------------------------------------------------------------------------
  // individual actions that need more than a couple of lines
  // -------------------------------------------------------------------------

  private async typeInto(
    session: Session,
    step: Extract<ActionStep, { do: 'type' }>,
    ctx: StepContext,
  ): Promise<StepOutcome> {
    const slowPath = await this.onElement(session, step.target, ctx, async (element, timeout, commit) => {
      let slow = false;
      ctx.secret ||= await element.evaluate(isSecretField).catch(() => false);
      if (step.clear) {
        // `fill()` sets the value and fires one input event; `type()` fires a
        // full key sequence per character. For a 40-character API key that is
        // 120 extra CDP round trips, so fill() is the default and the slow path
        // is entered only when we can prove it was needed.
        const before = await readInputValue(element, timeout);
        await element.fill(step.text, { timeout });
        const after = await readInputValue(element, timeout);
        if (after !== undefined && after === before && before !== step.text) {
          // The value did not move: a controlled component with per-keystroke
          // handlers (masked input, autocomplete) rejected the synthetic event.
          slow = true;
          await element.type(step.text, { timeout });
        }
      } else {
        await element.focus();
        await element.press('End', { timeout }).catch((e: unknown) => {
          if (wasReplaced(e)) throw e;
        });
        // From here on a second attempt would append the text twice.
        commit();
        ctx.acted = true;
        await element.type(step.text, { timeout });
      }
      if (step.pressEnter) {
        ctx.acted = true;
        await element.press('Enter', { timeout, noWaitAfter: true });
      }
      return slow;
    }, async (ref) => (step.clear ? this.fillAtOnce(session, ctx, ref, step) : undefined));

    const how = step.clear ? (slowPath ? 'typed (per-keystroke)' : 'filled') : 'appended';
    return {
      status: 'ok',
      detail: `${how} ${ctx.secret ? 'a secret' : truncate(step.text, 40)} into ${describeTarget(step.target)}${step.pressEnter ? ' + Enter' : ''}`,
    };
  }

  private async selectOption(
    session: Session,
    step: Extract<ActionStep, { do: 'select' }>,
    ctx: StepContext,
  ): Promise<StepOutcome> {
    const wanted = Array.isArray(step.option) ? step.option : [step.option];

    const atOnce = async (ref: Ref): Promise<StepOutcome | undefined> => {
      if (!inMainDocument(ref) || session.pendingDialog?.()) return undefined;
      let chosen = false;
      const choice = session.page
        .evaluate(([r, labels]) => window.__fba?.choose(r, labels) === true, [ref, wanted] as const)
        .then(
          (done) => {
            chosen = done;
          },
          (e: unknown) => {
            // Choosing took the page elsewhere before it could answer.
            chosen = isContextLost(errorMessage(e));
          },
        );
      const answered = await this.send(session, choice);
      return chosen || !answered ? { status: 'ok', detail: `selected ${wanted.join(', ')}` } : undefined;
    };

    return this.onElement(session, step.target, ctx, async (element, timeout, commit): Promise<StepOutcome> => {
      const giveUp = Date.now() + Math.min(APPEAR_TIMEOUT_MS, timeout);
      const attempt = Math.min(OPTION_ATTEMPT_MS, timeout);
      for (;;) {
        // Label first: it is what the model saw in the snapshot. Values are an
        // implementation detail that only sometimes coincides with the label.
        try {
          await element.selectOption(
            wanted.map((label) => ({ label })),
            { timeout: attempt },
          );
          return { status: 'ok', detail: `selected ${wanted.join(', ')}` };
        } catch (e) {
          if (wasReplaced(e)) throw e;
          if (/not a <select>|Element is not a/i.test(errorMessage(e))) {
            return this.selectCustom(session, element, wanted, step, ctx, commit);
          }
        }
        try {
          await element.selectOption(
            wanted.map((value) => ({ value })),
            { timeout: attempt },
          );
          return { status: 'ok', detail: `selected ${wanted.join(', ')} by value` };
        } catch (e) {
          if (wasReplaced(e)) throw e;
        }
        // Last resort: fuzzy-match the option texts ourselves and select by
        // index, which handles labels that differ by whitespace or casing.
        const texts = await element.$$eval('option', (options) => options.map((o) => o.textContent ?? ''));
        const indices: number[] = [];
        for (const want of wanted) {
          const hit = bestMatch(want, texts.map((text, index) => ({ text, index })), (o) => [o.text], {
            minScore: 0.6,
          });
          if (hit) indices.push(hit.item.index);
        }
        if (indices.length === wanted.length) {
          await element.selectOption(
            indices.map((index) => ({ index })),
            { timeout },
          );
          return { status: 'ok', detail: `selected ${wanted.join(', ')} by option index` };
        }
        // The options may still be on their way.
        if (Date.now() >= giveUp) {
          throw new FbaError('STEP_FAILED', `no option matching ${wanted.join(', ')}`, {
            hint: `available options: ${texts.slice(0, 12).map((t) => normalizeText(t)).join(' | ')}`,
          });
        }
        await nextLook(session);
      }
    }, atOnce);
  }

  private async setChecked(
    session: Session,
    step: Extract<ActionStep, { do: 'check' }>,
    ctx: StepContext,
  ): Promise<StepOutcome> {
    const want = step.checked ?? true;
    const word = want ? 'checked' : 'unchecked';

    const done: StepOutcome = { status: 'ok', detail: `${word} ${describeTarget(step.target)}` };
    const refused = (): FbaError =>
      new FbaError('STEP_FAILED', `${describeTarget(step.target)} is ${want ? 'unchecked' : 'checked'} after asking for ${word}`, {
        hint: 'the control may be disabled, or its state is driven by another field',
      });
    const atOnce = async (ref: Ref): Promise<StepOutcome | undefined> => {
      if (!(await this.pressAtOnce(session, ctx, ref, {}, want))) return undefined;
      const until = Date.now() + 1_000;
      for (;;) {
        const now = await session.page.evaluate((r) => window.__fba?.controlState(r) ?? null, ref).catch(() => null);
        // Drawn anew or gone: what stands there now is for the next step to say.
        if (now?.checked === undefined || now.checked === want) return done;
        if (Date.now() >= until) throw refused();
        await nextLook(session);
      }
    };

    return this.onElement(session, step.target, ctx, async (element, timeout): Promise<StepOutcome> => {
      // A framework may re-render the control in answer to the change, so the
      // state is read from whatever node stands there now.
      const state = async (): Promise<boolean | undefined> => {
        if (await isConnected(element)) return readChecked(element);
        const current = await ctx.resolver.tryResolve(session, step.target);
        return current ? readChecked(await pin(current.locator)) : undefined;
      };

      // Clicked, and the page may have yet to show it. A second click would undo the first.
      const changed = async (): Promise<boolean> => {
        ctx.acted = true;
        const until = Date.now() + 1_000;
        while ((await state()) !== want && Date.now() < until) await nextLook(session);
        return (await state()) === want;
      };

      try {
        await element.setChecked(want, { timeout: Math.min(timeout, COVERED_CHECK_MS) });
      } catch (e) {
        if (wasReplaced(e)) throw e;
        if (wasDelivered(e) || /did not change its state/i.test(errorMessage(e))) {
          if (!(await changed())) throw e;
          return done;
        }
        // `setChecked` only understands real <input> checkboxes and radios.
        // Custom switches (div[role=switch]) need a plain click, and only
        // when they are not already in the wanted state.
        const current = await state();
        if (current === want) return { status: 'ok', detail: `already ${word}` };
        if (current === undefined) throw e;
        await this.click(session, ctx, element, timeout);
      }
      const after = await state();
      if (after !== undefined && after !== want) throw refused();
      return done;
    }, atOnce);
  }

  /**
   * Press, move and let go the way a hand does it.
   *
   * Drag libraries want more than a jump from one point to the other: a few
   * pixels of movement before they start, several moves on the way to notice what
   * is underneath, and a moment of rest before the button is released.
   */
  private async drag(
    session: Session,
    step: Extract<ActionStep, { do: 'drag' }>,
    ctx: StepContext,
  ): Promise<StepOutcome> {
    const { page } = session;
    const { to, place } = step;
    const fromPoint = step.x !== undefined && step.y !== undefined;
    if ((!step.target && !fromPoint) || !to === !step.by || (place && (!to || !step.target))) {
      throw new FbaError('INVALID_ARGUMENT', 'drag needs a target (or x and y) and either `to` or `by`', {
        hint: 'e.g. {do:"drag",target:{text:"Card"},to:{text:"Done"}} or {do:"drag",target:{role:"separator"},by:{x:80}}',
      });
    }
    const what = step.target ? describeTarget(step.target) : `(${step.x}, ${step.y})`;
    // Asked for before anything is pressed: a drag to nowhere must not begin.
    if (to) await this.resolve(session, to, ctx);

    let held: ResolutionInfo | undefined;
    let reacted = true;
    const alreadyThere = async (source: ElementHandle<Node> | undefined): Promise<boolean> => {
      if (!place || !to || !source) return false;
      const other = await pin((await this.resolve(session, to, ctx)).locator);
      return source.evaluate(isBeside, { other, place }).catch(() => false);
    };
    const once = async (holdMs = 0): Promise<ElementHandle<Node> | undefined> => {
      let source: ElementHandle<Node> | undefined;
      let start = { x: step.x ?? 0, y: step.y ?? 0 };
      if (step.target) {
        // Hovering waits until the element is at rest and not covered.
        source = await this.onElement(session, step.target, ctx, async (element, left) => {
          await element.hover({ timeout: left });
          return element;
        });
        const box = await source.boundingBox();
        if (!box) throw new Error(REPLACED);
        start = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
      }
      const { resolution } = ctx;
      held = resolution;
      const goal = async (): Promise<{ x: number; y: number }> => {
        if (!to) return { x: start.x + (step.by?.x ?? 0), y: start.y + (step.by?.y ?? 0) };
        const element = await pin((await this.resolve(session, to, ctx)).locator);
        ctx.resolution = resolution;
        await element.evaluate(scrollIntoReach);
        const box = await element.boundingBox();
        if (!box) throw new Error(REPLACED);
        const spot = place ? await element.evaluate(edgeOf, place) : { x: 0.5, y: 0.5 };
        return { x: box.x + box.width * spot.x, y: box.y + box.height * spot.y };
      };

      const origin = await source?.evaluate(indexOf);
      await page.mouse.move(start.x, start.y);
      ctx.acted = true;
      // Text the first attempt has selected would be what is dragged now.
      if (holdMs > 0) await page.evaluate(() => getSelection()?.removeAllRanges()).catch(() => undefined);
      await page.mouse.down();
      let pressed = true;
      try {
        if (holdMs > 0) await delay(holdMs);
        const before = await changesOf(page);
        // Enough to get past the distance after which a press counts as a drag.
        const heading = to ? await goal() : { x: start.x + (step.by?.x ?? 0), y: start.y + (step.by?.y ?? 0) };
        const far = Math.hypot(heading.x - start.x, heading.y - start.y) || 1;
        const first = Math.min(DRAG_START_PX, far);
        const near = {
          x: start.x + ((heading.x - start.x) / far) * first,
          y: start.y + ((heading.y - start.y) / far) * first,
        };
        await page.mouse.move(near.x, near.y, { steps: 3 });
        await nextFrame(page);
        // Picking something up can move everything else.
        const end = await goal();
        // Some lists sort while the item is being held, and can be watched doing it.
        let sorting = false;
        for (let i = 1; i <= DRAG_MOVES; i += 1) {
          const share = i / DRAG_MOVES;
          await page.mouse.move(near.x + (end.x - near.x) * share, near.y + (end.y - near.y) * share);
          if (place && source && !sorting) sorting = (await source.evaluate(indexOf).catch(() => origin)) !== origin;
        }
        await nextFrame(page);
        // Drop targets are often found on the move after the one that got there,
        // and a list that is still making room does not look for one.
        // One that already shows the item in its place is better left alone.
        if (!(await alreadyThere(source))) {
          await atRest(page);
          await page.mouse.move(end.x + 1, end.y);
          await page.mouse.move(end.x, end.y);
          // Some look only every 50 ms.
          await delay(DRAG_REST_MS);
          for (let i = 0; sorting && i < DRAG_NUDGES && !(await alreadyThere(source)); i += 1) {
            await page.mouse.move(end.x + (i % 2), end.y);
            await delay(DRAG_REST_MS / 2);
          }
        }
        pressed = false;
        if (await this.send(session, page.mouse.up())) {
          // A dropped item often glides into its place before the list is put in order.
          await nextFrame(page);
          await atRest(page);
          await safeSettle(session, INTER_STEP_SETTLE);
          reacted = (await changesOf(page)) !== before;
        }
      } finally {
        if (pressed) await page.mouse.up().catch(() => undefined);
      }
      return source;
    };

    if (place && step.target) {
      const mine = await pin((await this.resolve(session, step.target, ctx)).locator);
      held = ctx.resolution;
      if (await alreadyThere(mine)) {
        ctx.resolution = held;
        return { status: 'skipped', detail: `${what} is already ${place} ${to ? describeTarget(to) : ''}` };
      }
    }
    let source = await once();
    // Not a trace of it on the page: some lists want the press to last a moment
    // before they take it for a drag. Not so the browser's own drag and drop, and
    // a canvas may have been drawn on without a trace.
    if (!reacted && to && source && (await source.evaluate(mayWantHolding).catch(() => false))) {
      source = await once(DRAG_HOLD_MS);
    }
    if (place && to) {
      const placed = async (): Promise<boolean> => {
        if (session.pendingDialog?.()) return true;
        const other = await pin((await this.resolve(session, to, ctx)).locator);
        let mine = source;
        if (!mine || !(await isConnected(mine))) {
          mine = step.target ? await pin((await this.resolve(session, step.target, ctx)).locator) : undefined;
        }
        return mine ? mine.evaluate(isBeside, { other, place }) : false;
      };
      // Many lists put an item where the one under the pointer was, whichever
      // half it is dropped on. It then sits on the wrong side of its neighbour,
      // and the same drag once more takes it to the right one.
      if (!(await placed())) {
        source = await once();
        if (!(await placed())) {
          throw new FbaError('STEP_FAILED', `${what} did not end up ${place} ${describeTarget(to)}`, {
            hint: 'look at the list as it is now; a grip inside the item may be what has to be dragged',
          });
        }
      }
    }
    if (step.target) ctx.resolution = held;
    const where = to
      ? `${place ?? 'to'} ${describeTarget(to)}`
      : `by (${step.by?.x ?? 0}, ${step.by?.y ?? 0})px`;
    return { status: 'ok', detail: `dragged ${what} ${where}` };
  }

  /** Bring a `role=slider` to a value with the arrow keys, which every one of them has to support. */
  private async moveSlider(
    session: Session,
    ctx: StepContext,
    element: ElementHandle<Node>,
    value: string,
    budgetMs: number,
  ): Promise<void> {
    const want = Number(value);
    const until = Date.now() + budgetMs;
    const read = async (): Promise<number> => (await element.evaluate(readSlider))?.now ?? NaN;
    const press = async (key: string, times: number): Promise<number> => {
      for (let i = 0; i < times && Date.now() < until; i += 1) await session.page.keyboard.press(key);
      await safeSettle(session, INTER_STEP_SETTLE);
      return read();
    };
    const range = await element.evaluate(readSlider);
    if (!range || Number.isNaN(want) || want < range.min || want > range.max) {
      throw new FbaError('STEP_FAILED', `the slider takes ${range?.min ?? 0} to ${range?.max ?? 100}, not "${value}"`);
    }
    ctx.acted = true;
    await (element as ElementHandle<HTMLElement>).focus();
    let now = range.now;
    // The first press shows how far one goes, the rest are counted from there.
    for (let round = 0; now !== want && round < 6 && Date.now() < until; round += 1) {
      const key = want > now ? 'ArrowRight' : 'ArrowLeft';
      const next = await press(key, 1);
      const stride = Math.abs(next - now);
      if (!(stride > 0) || Math.abs(want - next) >= Math.abs(want - now)) {
        now = next;
        break;
      }
      now = await press(key, Math.min(MAX_SLIDER_PRESSES, Math.round(Math.abs(want - next) / stride)));
    }
    if (now !== want) {
      throw new FbaError('STEP_FAILED', `the slider stopped at ${now} instead of ${want}`, {
        hint: 'its steps may not include that value',
      });
    }
  }

  /** Custom (non-`<select>`) comboboxes: open, then click the option. */
  private async selectCustom(
    session: Session,
    element: ElementHandle<Node>,
    wanted: string[],
    step: Extract<ActionStep, { do: 'select' }>,
    ctx: StepContext,
    commit: () => void,
  ): Promise<StepOutcome> {
    const first = wanted[0];
    if (wanted.length !== 1 || !first) {
      throw new FbaError('STEP_FAILED', 'multi-select is only supported on <select> elements', {
        hint: 'click the control and select the options one by one',
      });
    }
    await this.click(session, ctx, element, ctx.timeoutMs);
    // The trigger is a toggle: opening it a second time would close it.
    commit();
    // The listbox is usually rendered asynchronously into a portal.
    await safeSettle(session, { networkQuietMs: 100, domQuietMs: 100, timeoutMs: 800 });

    for (const role of ['option', 'menuitem', 'treeitem'] as const) {
      const candidates = await session.find({ role, name: first, limit: 5 }).catch(() => []);
      const top = candidates[0];
      if (top && top.score >= 0.6) {
        if (!(await this.pressAtOnce(session, ctx, top.ref))) {
          await locateRef(session, top.ref).first().click({ timeout: ctx.timeoutMs });
        }
        return { status: 'ok', detail: `selected ${first} from a custom ${describeTarget(step.target)}` };
      }
    }
    throw new FbaError('STEP_FAILED', `no option named "${first}" appeared after opening the control`, {
      hint: 'snapshot the page to see what the dropdown rendered',
    });
  }

  private async scroll(
    session: Session,
    step: Extract<ActionStep, { do: 'scroll' }>,
    ctx: StepContext,
  ): Promise<StepOutcome> {
    if (step.target) {
      const { locator, resolution } = await this.resolve(session, step.target, ctx);
      if (/^e/.test(resolution.ref)) {
        // The runtime knows about scroll containers that are not the window.
        const done = await session.page.evaluate(
          (ref: string) => window.__fba?.scrollIntoView(ref) ?? false,
          resolution.ref,
        );
        if (done) return { status: 'ok', detail: `scrolled ${describeTarget(step.target)} into view` };
      }
      await locator.scrollIntoViewIfNeeded({ timeout: ctx.timeoutMs });
      return { status: 'ok', detail: `scrolled ${describeTarget(step.target)} into view` };
    }

    const where = step.to ?? (step.by !== undefined ? 'by' : 'bottom');
    await session.page.evaluate(
      (arg: { where: string; by: number }) => {
        if (arg.where === 'top') window.scrollTo({ top: 0 });
        else if (arg.where === 'bottom') window.scrollTo({ top: document.documentElement.scrollHeight });
        else window.scrollBy({ top: arg.by });
      },
      { where, by: step.by ?? 0 },
    );
    return { status: 'ok', detail: where === 'by' ? `scrolled by ${step.by ?? 0}px` : `scrolled to ${where}` };
  }

  private async waitFor(
    session: Session,
    step: Extract<ActionStep, { do: 'waitFor' }>,
    ctx: StepContext,
  ): Promise<StepOutcome> {
    const timeout = step.timeoutMs ?? ctx.timeoutMs;

    if (step.urlContains !== undefined) {
      const needle = step.urlContains;
      await session.page.waitForURL((url) => url.href.includes(needle), { timeout, waitUntil: 'commit' });
      return { status: 'ok', detail: `url contains "${needle}"` };
    }

    if (step.target) {
      const state = step.state ?? 'visible';
      if (state === 'enabled') {
        // Playwright's waitFor() has no 'enabled' state, so poll — cheaply, and
        // bounded by the same timeout.
        const until = Date.now() + timeout;
        for (;;) {
          const resolved = await ctx.resolver.tryResolve(session, step.target);
          if (resolved) {
            ctx.resolution = resolved.resolution;
            if (await resolved.locator.isEnabled().catch(() => false)) {
              return { status: 'ok', detail: `${describeTarget(step.target)} is enabled` };
            }
          }
          if (Date.now() >= until) {
            throw new FbaError('TIMEOUT', `${describeTarget(step.target)} did not become enabled within ${timeout}ms`);
          }
          await nextLook(session);
        }
      }
      if (state === 'hidden') {
        // Hidden includes "not in the DOM at all". The target is looked up anew
        // each time: a node that was replaced is gone, its successor may not be.
        const until = Date.now() + timeout;
        for (;;) {
          const resolved = await ctx.resolver.tryResolve(session, step.target);
          if (!resolved) return { status: 'ok', detail: `${describeTarget(step.target)} is gone` };
          ctx.resolution = resolved.resolution;
          if (!(await resolved.locator.isVisible().catch(() => true))) {
            return { status: 'ok', detail: `${describeTarget(step.target)} is hidden` };
          }
          if (Date.now() >= until) {
            throw new FbaError('TIMEOUT', `${describeTarget(step.target)} was still visible after ${timeout}ms`);
          }
          await nextLook(session);
        }
      }
      await this.onElement(
        session,
        step.target,
        ctx,
        (element, left) => element.waitForElementState('visible', { timeout: left }),
        undefined,
        timeout,
        timeout,
      );
      return { status: 'ok', detail: `${describeTarget(step.target)} is visible` };
    }

    if (step.text !== undefined) {
      // Only visible matches: a page often carries its messages hidden, and the
      // first match in the document may be one of those.
      await this.untilShown(session, step.text, timeout);
      return { status: 'ok', detail: `"${truncate(step.text, 40)}" appeared` };
    }

    throw new FbaError('INVALID_ARGUMENT', 'waitFor needs a target, text or urlContains');
  }

  /**
   * Wait until `text` is visible.
   *
   * Playwright's own wait backs off to half a second between looks; this one
   * looks again the moment the page changes.
   */
  private async untilShown(session: Session, text: string, timeout: number): Promise<void> {
    const until = Date.now() + timeout;
    for (;;) {
      for (const place of documents(session)) {
        try {
          if ((await place.getByText(text).filter({ visible: true }).count()) > 0) return;
        } catch (e) {
          // A page load between two looks is part of waiting for its result.
          if (!isContextLost(errorMessage(e))) throw e;
        }
      }
      if (Date.now() >= until) {
        throw new FbaError('TIMEOUT', `"${truncate(text, 60)}" did not appear within ${timeout}ms`);
      }
      await nextLook(session);
    }
  }

  /**
   * Take a value off the page.
   *
   * The pattern runs in the page and not in Node: an expression that backtracks
   * forever then costs this step its timeout and not the whole server.
   */
  private async read(
    session: Session,
    step: Extract<ActionStep, { do: 'read' }>,
    ctx: StepContext,
  ): Promise<StepOutcome> {
    const { target, pattern } = step;
    if (!target && !pattern) throw new FbaError('INVALID_ARGUMENT', 'read needs a target, a pattern or both');
    if (pattern) {
      try {
        new RegExp(pattern, 'm');
      } catch (e) {
        throw new FbaError('INVALID_ARGUMENT', `read pattern: ${errorMessage(e)}`);
      }
    }

    const until = Date.now() + (step.timeoutMs ?? Math.min(APPEAR_TIMEOUT_MS, ctx.timeoutMs));
    const left = (): number => Math.max(250, until - Date.now());
    let found: string | null = null;
    for (;;) {
      if (target) {
        const { locator } = await this.resolve(session, target, ctx, left());
        try {
          const element = await pin(locator);
          ctx.secret ||= await element.evaluate(isSecretField);
          found = await within(element.evaluate(readText, pattern ?? null), left());
        } catch (e) {
          if (!wasReplaced(e) && !isContextLost(errorMessage(e))) throw e;
        }
      } else {
        for (const place of documents(session)) {
          found = await within(place.evaluate(readPage, pattern ?? ''), left()).catch((e: unknown) => {
            if (!isContextLost(errorMessage(e))) throw e;
            return null;
          });
          if (found !== null) break;
        }
      }
      if (found || Date.now() >= until) break;
      await nextLook(session);
    }

    // An element may well be empty; a pattern that never matched is a miss.
    if (found === null) {
      throw new FbaError('TIMEOUT', `nothing ${target ? `in ${describeTarget(target)} ` : ''}matches /${truncate(pattern ?? '', 80)}/`, {
        hint: 'the observation below shows what the page says',
      });
    }
    ctx.value = truncate(found, READ_CAP);
    return { status: 'ok', detail: `read ${ctx.secret ? 'a secret' : `"${truncate(found, 80)}"`}` };
  }

  private async assert(
    session: Session,
    step: Extract<ActionStep, { do: 'assert' }>,
    ctx: StepContext,
  ): Promise<StepOutcome> {
    const checks: string[] = [];

    if (step.urlContains !== undefined) {
      const needle = step.urlContains;
      if (!safeUrl(session).includes(needle)) {
        await session.page
          .waitForURL((next) => next.href.includes(needle), {
            timeout: Math.min(APPEAR_TIMEOUT_MS, ctx.timeoutMs),
            waitUntil: 'commit',
          })
          .catch(() => undefined);
      }
      const url = safeUrl(session);
      if (!url.includes(needle)) {
        throw new FbaError('ASSERTION_FAILED', `url "${url}" does not contain "${step.urlContains}"`);
      }
      checks.push(`url contains "${step.urlContains}"`);
    }

    let resolved: ResolvedTarget | undefined;
    if (step.target) {
      // Something expected to be there gets the chance to render; something
      // expected to be gone is looked for once.
      resolved =
        step.exists === false
          ? await ctx.resolver.tryResolve(session, step.target)
          : await this.resolve(session, step.target, ctx).catch(() => undefined);
      if (resolved) ctx.resolution = resolved.resolution;
    }
    // A status line is often there before it says what it is going to say.
    const until = Date.now() + Math.min(APPEAR_TIMEOUT_MS, ctx.timeoutMs);
    const readUntil = async (
      read: (from: Locator) => Promise<string>,
      matches: (actual: string) => boolean,
    ): Promise<string> => {
      for (;;) {
        // Asked for anew each time: the node may have been replaced meanwhile.
        const current = await ctx.resolver.tryResolve(session, step.target ?? {});
        const actual = current ? await read(current.locator).catch(() => '') : '';
        if (matches(actual) || Date.now() >= until) return actual;
        await nextLook(session);
      }
    };

    if (step.exists !== undefined) {
      const exists = resolved !== undefined;
      if (exists !== step.exists) {
        throw new FbaError(
          'ASSERTION_FAILED',
          `${describeTarget(step.target ?? {})} ${exists ? 'exists' : 'does not exist'}, expected ${step.exists ? 'it to exist' : 'it to be absent'}`,
          { hint: 'snapshot the page to see what is actually there' },
        );
      }
      checks.push(step.exists ? 'exists' : 'absent');
    }

    if (step.text !== undefined) {
      if (resolved) {
        const wanted = matchKey(step.text);
        const holds = (actual: string): boolean => matchKey(actual).includes(wanted);
        const actual = await readUntil(async (from) => normalizeText(await from.textContent({ timeout: 1_000 })), holds);
        if (!holds(actual)) {
          throw new FbaError(
            'ASSERTION_FAILED',
            `${describeTarget(step.target ?? {})} reads "${truncate(actual, 80)}", expected it to contain "${step.text}"`,
          );
        }
      } else if (step.target) {
        throw new FbaError('ASSERTION_FAILED', `${describeTarget(step.target)} not found, cannot check its text`);
      } else {
        try {
          await this.untilShown(session, step.text, Math.min(APPEAR_TIMEOUT_MS, ctx.timeoutMs));
        } catch {
          throw new FbaError('ASSERTION_FAILED', `"${truncate(step.text, 60)}" is not on the page`);
        }
      }
      checks.push(`text contains "${truncate(step.text, 40)}"`);
    }

    if (step.value !== undefined) {
      if (!resolved) {
        throw new FbaError('ASSERTION_FAILED', `${describeTarget(step.target ?? {})} not found, cannot check its value`);
      }
      const wanted = normalizeText(step.value);
      const holds = (actual: string): boolean => normalizeText(actual) === wanted;
      const actual = await readUntil(async (from) => (await readAnyValue(from, 1_000)) ?? '', holds);
      if (!holds(actual)) {
        throw new FbaError(
          'ASSERTION_FAILED',
          `${describeTarget(step.target ?? {})} has value "${truncate(actual ?? '', 60)}", expected "${truncate(step.value, 60)}"`,
        );
      }
      checks.push(`value is "${truncate(step.value, 40)}"`);
    }

    if (checks.length === 0) {
      // `{ do: 'assert', target: X }` has exactly one sensible reading — "X is
      // there" — and rejecting it would cost a round trip to learn a keyword.
      // Only a bare assert with no target at all is genuinely underspecified.
      if (step.target) {
        if (!resolved) {
          throw new FbaError('ASSERTION_FAILED', `${describeTarget(step.target)} not found`);
        }
        checks.push('exists');
      } else {
        throw new FbaError('INVALID_ARGUMENT', 'assert needs a target, or one of exists, text, value or urlContains');
      }
    }
    return { status: 'ok', detail: `asserted ${checks.join(', ')}` };
  }

  /**
   * Tab navigation is a first-class step because deep tabbed configuration UIs
   * are exactly the case where a naive agent burns the most round trips: each
   * level costs a snapshot, a decision and a click. Here the whole path is one
   * deterministic walk, and tabs that are already active cost nothing.
   */
  private async selectTab(
    session: Session,
    step: Extract<ActionStep, { do: 'selectTab' }>,
    ctx: StepContext,
  ): Promise<StepOutcome> {
    if (step.path.length === 0) throw new FbaError('INVALID_ARGUMENT', 'selectTab needs a non-empty path');

    const clicked: string[] = [];
    const already: string[] = [];

    for (const label of step.path) {
      // Both "not there yet" and "replaced as we reached for it" mean: look again.
      const until = Date.now() + Math.min(APPEAR_TIMEOUT_MS, ctx.timeoutMs);
      for (;;) {
        const structure = await session.structure();
        const hit = bestMatch(label, structure.tabs, (t) => [t.label], { minScore: 0.55 });
        if (!hit) {
          if (Date.now() < until) {
            await nextLook(session);
            continue;
          }
          throw new FbaError('TARGET_NOT_FOUND', `no tab named "${label}"`, {
            hint:
              structure.tabs.length > 0
                ? `available tabs: ${structure.tabs.map((t) => t.label).slice(0, 12).join(' | ')}`
                : 'this page exposes no tablist — navigate by url or click the section directly',
          });
        }
        if (hit.item.selected) {
          already.push(hit.item.label);
          break;
        }
        try {
          if (!(await this.pressAtOnce(session, ctx, hit.item.ref))) {
            const tab = await pin(locateRef(session, hit.item.ref).first());
            await this.click(session, ctx, tab, ctx.timeoutMs);
          }
        } catch (e) {
          if (wasReplaced(e) && Date.now() < until) continue;
          throw e;
        }
        clicked.push(hit.item.label);
        // The next level of tabs only exists after this one has rendered.
        await safeSettle(session, INTER_STEP_SETTLE);
        break;
      }
    }

    return {
      status: 'ok',
      detail: `tab path ${step.path.join(' > ')} — ${clicked.length} click(s), ${already.length} already active`,
    };
  }

  private async expand(
    session: Session,
    step: Extract<ActionStep, { do: 'expand' }>,
    ctx: StepContext,
  ): Promise<StepOutcome> {
    return this.onElement(session, step.target, ctx, async (element, timeout): Promise<StepOutcome> => {
      const collapsed = await element.evaluate((el): boolean | null => {
        // A node that was swapped out still answers, with yesterday's state.
        if (!el.isConnected) throw new Error('element is not attached to the DOM');
        const node = el as HTMLElement;
        const aria = node.getAttribute('aria-expanded') ?? node.closest('[aria-expanded]')?.getAttribute('aria-expanded');
        if (aria != null) return aria === 'false';
        const details = node.closest('details');
        if (details instanceof HTMLDetailsElement) return !details.open;
        return null;
      });

      if (collapsed === false) {
        // Already open. Clicking would collapse it, so this is a deliberate no-op
        // rather than a failure — `expand` is declarative.
        return { status: 'skipped', detail: `${describeTarget(step.target)} is already expanded` };
      }

      await this.click(session, ctx, element, timeout);
      return {
        status: 'ok',
        detail:
          collapsed === null
            ? `clicked ${describeTarget(step.target)} (expansion state not exposed)`
            : `expanded ${describeTarget(step.target)}`,
      };
    });
  }
}

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

/** Wait until the page has drawn what the last input did. */
async function nextFrame(page: Page): Promise<void> {
  const drawn = page
    .evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0))))
    .catch(() => undefined);
  await Promise.race([drawn, delay(100)]);
}

/** Wait for the transitions that are under way to end, but not for one that never does. */
async function atRest(page: Page): Promise<void> {
  const ended = page
    .evaluate(() =>
      Promise.all(
        document
          .getAnimations()
          .filter((a) => a.playState === 'running' && Number.isFinite(Number(a.effect?.getComputedTiming().endTime)))
          .map((a) => a.finished.catch(() => undefined)),
      ).then(() => undefined),
    )
    .catch(() => undefined);
  await Promise.race([ended, delay(600)]);
}

async function changesOf(page: Page): Promise<number> {
  return page.evaluate(() => window.__fba?.changes() ?? 0).catch(() => 0);
}

/** Runs in the page: how many siblings stand before an element. */
function indexOf(node: Node): number {
  return node.parentElement ? [...node.parentElement.children].indexOf(node as Element) : -1;
}

/** Runs in the page: whether a drag that left no trace may have been let go of too early to count. */
function mayWantHolding(node: Node): boolean {
  const element = node instanceof Element ? node : node.parentElement;
  return !!element && !element.closest('[draggable="true"], canvas, a[href], img');
}

/** Runs in the page: which part of a list item stands for the spot before or after it. */
function edgeOf(node: Node, place: 'before' | 'after'): { x: number; y: number } {
  const element = node instanceof Element ? node : node.parentElement;
  const share = place === 'before' ? 0.2 : 0.8;
  const box = element?.getBoundingClientRect();
  const next = (element?.nextElementSibling ?? element?.previousElementSibling)?.getBoundingClientRect();
  const sideways = box && next && Math.abs(next.top - box.top) < box.height / 2 && next.left !== box.left;
  return sideways ? { x: share, y: 0.5 } : { x: 0.5, y: share };
}

/** Runs in the page: whether an item now stands directly before or after another one. */
function isBeside(node: Node, { other, place }: { other: Node; place: 'before' | 'after' }): boolean {
  let mine: Element | null = node instanceof Element ? node : node.parentElement;
  let its: Element | null = other instanceof Element ? other : other.parentElement;
  if (!mine || !its || mine.contains(its) || its.contains(mine)) return false;
  // The items of the list are the outermost parts that hold only one of the two.
  while (mine.parentElement && !mine.parentElement.contains(its)) mine = mine.parentElement;
  while (its.parentElement && !its.parentElement.contains(mine)) its = its.parentElement;
  let next: Element | null = place === 'before' ? mine : its;
  const last: Element = place === 'before' ? its : mine;
  do next = next.nextElementSibling;
  while (next && next !== last && next.getClientRects().length === 0);
  return next === last;
}

/** Runs in the page: where a `role=slider` stands, or null for anything else. */
function readSlider(node: Node): { now: number; min: number; max: number } | null {
  if (!(node instanceof Element) || node instanceof HTMLInputElement) return null;
  if (!/^(slider|spinbutton|separator|scrollbar)$/.test(node.getAttribute('role') ?? '') || !node.hasAttribute('aria-valuenow')) return null;
  const read = (name: string, otherwise: number): number => {
    const value = node.getAttribute(name);
    return value === null || value === '' || Number.isNaN(Number(value)) ? otherwise : Number(value);
  };
  return { now: read('aria-valuenow', 0), min: read('aria-valuemin', 0), max: read('aria-valuemax', 100) };
}

/** False for a ref in an iframe, which a press on the page cannot be aimed at. */
function inMainDocument(ref: Ref): boolean {
  return /^e\d/.test(ref);
}

/** The node a locator addresses right now, without waiting for one to turn up. */
async function pin(locator: Locator): Promise<ElementHandle<Node>> {
  const [element] = await locator.elementHandles();
  if (!element) throw new Error(REPLACED);
  return element;
}

async function isConnected(element: ElementHandle<Node>): Promise<boolean> {
  return element.evaluate((el) => el.isConnected).catch(() => false);
}

/**
 * True when the node went away before anything was done to it.
 *
 * "performing click action" in Playwright's call log means the event was already
 * sent, so a second attempt could do it twice.
 */
function wasReplaced(error: unknown): boolean {
  const message = errorMessage(error);
  return /not attached to the DOM|element was detached/i.test(message) && !wasDelivered(error);
}

/** True when asking again could turn a "not found" into a match. */
function mayStillAppear(session: Session, target: Target, error: unknown, seen: boolean): boolean {
  if (!(error instanceof FbaError) || error.code !== 'TARGET_NOT_FOUND') return false;
  // A native dialog freezes the page until someone answers it.
  if (session.pendingDialog?.()) return false;
  // A ref names one node that has existed; unless it was just there, a dead one
  // does not come back.
  return seen || hasSelector({ ...target, ref: undefined });
}

async function safeSettle(session: Session, options: SettleOptions): Promise<void> {
  try {
    await session.settle(options);
  } catch (e) {
    // Settling is an optimisation; never let it fail a program.
    logger.debug(`settle failed: ${errorMessage(e)}`);
  }
}

/** The outcome of `work`, or undefined as soon as the page is on its way to another document. */
async function unlessLeaving<T>(session: Session, work: Promise<T>): Promise<T | undefined> {
  let done = false;
  const finished = work.finally(() => {
    done = true;
  });
  for (;;) {
    const result = await Promise.race([finished, delay(LEAVING_POLL_MS).then(() => undefined)]);
    if (done) return finished;
    if (session.pendingNavigation?.()) return result;
  }
}

/** Runs in the page: bring an element that is out of view into it. */
function scrollIntoReach(node: Node): void {
  const element = node instanceof Element ? node : node.parentElement;
  if (!element) return;
  const box = element.getBoundingClientRect();
  const inView = box.top >= 0 && box.left >= 0 && box.bottom <= innerHeight && box.right <= innerWidth;
  if (!inView) element.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
}

/**
 * Runs in the page: the layer lying over an element, and what can be pressed on it.
 *
 * Null when the element itself would receive the click.
 */
function whatCovers(node: Node): { text: string; controls: string[] } | null {
  const element = node instanceof Element ? node : node.parentElement;
  if (!element) return null;
  const box = element.getBoundingClientRect();
  const root = element.getRootNode() as Document | ShadowRoot;
  const top = root.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
  if (!top || top === element || element.contains(top) || top.contains(element)) return null;
  // Climb to the whole layer: the last ancestor the element is not part of.
  let layer: Element = top;
  while (layer.parentElement && !layer.parentElement.contains(element)) layer = layer.parentElement;
  const words = (el: Element): string =>
    (el.getAttribute('aria-label') || (el as HTMLElement).innerText || (el as HTMLInputElement).value || '')
      .replace(/\s+/g, ' ')
      .trim();
  const controls = [...layer.querySelectorAll('button, [role="button"], a[href], input[type="submit"], input[type="button"]')]
    .filter((el) => el.getClientRects().length > 0)
    .map(words)
    .filter(Boolean);
  return { text: words(layer) || layer.tagName.toLowerCase(), controls: [...new Set(controls)].slice(0, 6) };
}

/** What lies over the iframe an element sits in: the element's own document cannot tell. */
async function coverOfFrame(element: ElementHandle<Node>): Promise<ReturnType<typeof whatCovers>> {
  try {
    const frame = await element.ownerFrame();
    if (!frame?.parentFrame()) return null;
    return await (await frame.frameElement()).evaluate(whatCovers);
  } catch {
    return null;
  }
}

/** The page and the iframes in it. */
function documents(session: Session): Array<Page | Frame> {
  return [session.page, ...(session.childFrames?.() ?? []).map(({ frame }) => frame)];
}

/** Runs in the page: an element's value or visible text, or what `pattern` finds in it. */
function readText(node: Node, pattern: string | null): string | null {
  if (!node.isConnected) throw new Error('element is not attached to the DOM');
  const text: string =
    node instanceof HTMLSelectElement
      ? [...node.selectedOptions].map((option) => option.label).join(', ')
      : node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement
        ? node.value
        : node instanceof HTMLElement
          ? node.innerText
          : (node.textContent ?? '');
  if (pattern === null) return text.trim();
  // Cells are separated by tabs here but by " | " in what the caller was shown.
  const expression = new RegExp(pattern, 'm');
  const match = expression.exec(text) ?? expression.exec(text.replace(/\t/g, ' | '));
  return match ? (match[1] ?? match[0]).trim() : null;
}

/** Runs in the page: what `pattern` finds in the visible text, open shadow roots included. */
function readPage(pattern: string): string | null {
  const expression = new RegExp(pattern, 'm');
  const search = (text: string): string | null => {
    const match = expression.exec(text) ?? expression.exec(text.replace(/\t/g, ' | '));
    return match ? (match[1] ?? match[0]).trim() : null;
  };
  const own = search(document.body?.innerText ?? '');
  if (own !== null) return own;
  // `innerText` stops at a shadow root, so each one is read on its own.
  const roots: Array<Document | ShadowRoot> = [document];
  for (let i = 0; i < roots.length && i < 200; i += 1) {
    for (const host of roots[i]?.querySelectorAll('*') ?? []) {
      if (!host.shadowRoot) continue;
      roots.push(host.shadowRoot);
      for (const child of host.shadowRoot.children) {
        const hit = child instanceof HTMLElement && !/^(STYLE|SCRIPT)$/.test(child.tagName) ? search(child.innerText) : null;
        if (hit !== null) return hit;
      }
    }
  }
  return null;
}

/** Give up on a page that does not answer. */
function within<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new FbaError('TIMEOUT', `the page did not answer within ${ms}ms`)), ms);
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

/** Runs in the page: whether what is typed here is not meant to be read back. */
function isSecretField(node: Node): boolean {
  if (!(node instanceof HTMLInputElement)) return false;
  return node.type === 'password' || /password|one-time-code|cc-(number|csc)/.test(node.autocomplete);
}

/** Until the page changes, or it is time to look again anyway. */
function nextLook(session: Session): Promise<void> {
  return session.nextChange?.(APPEAR_POLL_MS) ?? delay(APPEAR_POLL_MS);
}

function safeUrl(session: Session): string {
  try {
    return session.page.url();
  } catch {
    return '';
  }
}

/** Keep suggested filenames from escaping the downloads directory. */
function sanitizeFilename(name: string): string {
  const safe = name.replace(/[/\\<>:"|?*\u0000-\u001f]/g, '_').slice(0, 120);
  return safe || 'download';
}

function safeJson(value: unknown): string {
  try {
    return typeof value === 'string' ? value : JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function readInputValue(
  control: Locator | ElementHandle<Node>,
  timeout: number,
): Promise<string | undefined> {
  try {
    return await control.inputValue({ timeout });
  } catch {
    // Not an <input>/<textarea>/<select> — nothing to verify against.
    return undefined;
  }
}

async function readAnyValue(locator: Locator, timeout: number): Promise<string | undefined> {
  const value = await readInputValue(locator, timeout);
  if (value !== undefined) return value;
  try {
    return (await locator.textContent({ timeout })) ?? undefined;
  } catch {
    return undefined;
  }
}

async function readChecked(element: ElementHandle<Node>): Promise<boolean | undefined> {
  try {
    return await element.isChecked();
  } catch {
    try {
      const aria = await element.getAttribute('aria-checked');
      if (aria === 'true') return true;
      if (aria === 'false') return false;
    } catch {
      /* element vanished */
    }
    return undefined;
  }
}

/**
 * A one-line "what was this step aiming at", for failure detail lines.
 *
 * A `target` is the common case but not the only one: `waitFor` and `assert`
 * can be driven purely by `text` or `urlContains`, and describing only targets
 * produced `"waitFor  failed"` — two spaces and no information — for exactly
 * the steps whose failure is hardest to diagnose.
 *
 * The same reasoning finishes the job for the steps that carry no target at
 * all: `goto` has a url or a route, `press` has keys, `dialog` has a verdict,
 * `settle` has its windows. Each of those used to fall through to `''` and
 * report "goto  failed" — the action named, the argument that would let an
 * agent fix it hidden. Steps that genuinely have no argument (back, forward,
 * reload, a conditionless waitFor) still return `''`, and `describeFailedStep`
 * collapses the sentence rather than emitting the doubled space.
 */
function describeStep(step: ActionStep): string {
  if ('target' in step && step.target) return describeTarget(step.target);
  if ('urlContains' in step && step.urlContains) return `url containing "${step.urlContains}"`;
  if ('text' in step && step.text) return `text "${truncate(normalizeText(step.text), 60)}"`;
  if (step.do === 'read') return step.pattern ? `/${truncate(step.pattern, 60)}/` : '';
  if (step.do === 'selectTab') return step.path.join(' > ');
  if (step.do === 'goto') {
    if (step.url) return step.url;
    if (step.route) return `route "${step.route}"`;
    return '';
  }
  if (step.do === 'press') return step.keys;
  if (step.do === 'dialog') return step.accept ? 'accept' : 'dismiss';
  if (step.do === 'settle') return step.options ? describeSettle(step.options) : '';
  if (step.do === 'waitFor') return step.state ?? '';
  if (step.do === 'scroll') return step.to ?? (step.by !== undefined ? `by ${step.by}` : '');
  if (step.do === 'eval') return truncate(step.fn, 60);
  if (step.do === 'clickAt') return `(${step.x}, ${step.y})`;
  if (step.do === 'resize') return `${step.width}x${step.height}`;
  return '';
}

/** The settle windows that were actually asked for, in the order they read. */
function describeSettle(options: SettleOptions): string {
  const parts: string[] = [];
  if (options.networkQuietMs !== undefined) parts.push(`network ${options.networkQuietMs}ms`);
  if (options.domQuietMs !== undefined) parts.push(`dom ${options.domQuietMs}ms`);
  if (options.timeoutMs !== undefined) parts.push(`timeout ${options.timeoutMs}ms`);
  return parts.join(', ');
}

/**
 * The `detail` on a failed step: never a doubled space, never a bare verb when
 * the step carried an argument worth naming.
 */
function describeFailedStep(step: ActionStep): string {
  const what = describeStep(step);
  return what ? `${step.do} ${what} failed` : `${step.do} failed`;
}

function summarize(results: StepResult[]): string {
  const count = (status: StepStatus): number => results.filter((r) => r.status === status).length;
  const parts = [`${results.length} step${results.length === 1 ? '' : 's'}`, `${count('ok')} ok`];
  if (count('healed') > 0) parts.push(`${count('healed')} healed`);
  if (count('failed') > 0) parts.push(`${count('failed')} failed`);
  if (count('skipped') > 0) parts.push(`${count('skipped')} skipped`);
  return `ran ${parts.join(', ')}`;
}

/** Shared default executor (no route resolution; the MCP layer injects that). */
export const executor: Executor = new DefaultExecutor();
