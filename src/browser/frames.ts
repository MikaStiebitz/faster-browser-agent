/**
 * Seeing into iframes.
 *
 * Payment fields, embedded editors, consent dialogs and half of all admin
 * consoles live in an iframe, and the page runtime can only see its own
 * document. The runtime is installed in every frame anyway (init scripts run in
 * all of them, whatever their origin), so all that is left to do is to ask each
 * frame for its own view and hang the answer under the iframe it belongs to.
 *
 * A ref from inside a frame carries the frame's prefix: `f1e12` is `e12` in
 * frame `f1`. A frame that loads another document gets a new prefix, because
 * the numbering starts over there and an old ref must not hit a new element.
 */

import type { Frame, Page } from 'playwright-core';

import type { FindCandidate, FindQuery, RuntimeSnapshot } from '../contracts.js';
import { PAGE_RUNTIME_SOURCE } from '../runtime/index.js';
import type { Ref, SettleOptions, SnapNode, SnapshotOptions } from '../types.js';
import { errorMessage } from '../util/errors.js';
import { createLogger } from '../util/logger.js';

const logger = createLogger('frames');

/** More than this many iframes on one page are advertising, not interface. */
const MAX_FRAMES = 12;

/** A frame that takes longer than this to answer is left out rather than waited for. */
const FRAME_TIMEOUT_MS = 1_000;

/** Smaller than this in either direction is a tracking pixel or a hidden helper. */
const MIN_FRAME_PX = 10;

const FRAME_REF = /^(f\d+)(e\d+)$/;

/** Split `f1e12` into its frame and the ref inside it; undefined for a ref of the page itself. */
export function splitFrameRef(ref: Ref): { frameId: string; ref: Ref } | undefined {
  const match = FRAME_REF.exec(ref);
  return match?.[1] && match[2] ? { frameId: match[1], ref: match[2] } : undefined;
}

export class FrameIndex {
  private readonly ids = new WeakMap<Frame, string>();
  private counter = 0;
  /** The frame last acted in: the one whose reaction is worth waiting for. */
  private active: Frame | undefined;

  constructor(private readonly page: Page) {}

  /** The refs handed out for this frame are void from here on. */
  forget(frame: Frame): void {
    this.ids.delete(frame);
    if (this.active === frame) this.active = undefined;
  }

  list(): Array<{ id: string; frame: Frame }> {
    // The common page has no iframe at all and must not pay for the possibility.
    const frames = this.page.frames();
    if (frames.length < 2) return [];
    const main = this.page.mainFrame();
    return frames
      .filter((frame) => frame !== main && !frame.isDetached())
      .slice(0, MAX_FRAMES)
      .map((frame) => ({ id: this.idOf(frame), frame }));
  }

  /** The frame a ref lives in, noted as the one being worked in. */
  frameOf(ref: Ref): Frame | undefined {
    const parts = splitFrameRef(ref);
    if (!parts) {
      this.active = undefined;
      return undefined;
    }
    this.active = this.list().find((entry) => entry.id === parts.frameId)?.frame;
    return this.active;
  }

  /** Wait for the frame last acted in; the page's own settling cannot see into it. */
  async settle(options: SettleOptions, timeoutMs: number): Promise<void> {
    const frame = this.active;
    if (!frame || frame.isDetached()) return;
    await inFrame(frame, timeoutMs, (f) => f.evaluate((o) => window.__fba?.waitSettled(o), options));
  }

  /**
   * Hang the content of every visible iframe under its node in `snapshot`.
   *
   * What the main document left out stays left out: a frame whose node was not
   * emitted is off screen, behind a dialog or hidden.
   */
  async fill(snapshot: RuntimeSnapshot, options: SnapshotOptions): Promise<void> {
    await this.fillTree(snapshot, options, this.page.mainFrame());
  }

  private async fillTree(snapshot: RuntimeSnapshot, options: SnapshotOptions, parent: Frame): Promise<void> {
    const children = this.list().filter(({ frame }) => frame.parentFrame() === parent);
    if (children.length === 0) return;

    const nodes = new Map<Ref, SnapNode>();
    collectFrames(snapshot.tree, nodes);
    // A filter drops the iframe's own node, which seldom matches, but what is
    // inside may well be what was asked for.
    if (nodes.size === 0 && !options.filter) return;

    let unread = 0;
    await Promise.all(
      children.map(async ({ id, frame }) => {
        const node = nodes.get((await hostRef(frame)) ?? '');
        if (!node && !options.filter) return;
        const inner = await this.read(frame, options);
        if (!inner) {
          if (node) unread += 1;
          return;
        }
        prefixRefs(inner.tree, id);
        const content = inner.tree.children ?? [];
        if (content.length === 0) return;
        if (node) node.children = content;
        else (snapshot.tree.children ??= []).push({ role: 'iframe', name: inner.title, children: content });
        snapshot.stats.interactive += inner.stats.interactive;
        snapshot.stats.emitted += inner.stats.emitted;
        snapshot.stats.elided += inner.stats.elided;
      }),
    );
    if (unread > 0) {
      (snapshot.notes ??= []).push(`${unread} iframe${unread === 1 ? '' : 's'} did not answer and ${unread === 1 ? 'is' : 'are'} not shown`);
    }
  }

  /** Narrow `snapshot` to one region inside a frame. */
  async focus(snapshot: RuntimeSnapshot, root: { frameId: string; ref: Ref }, options: SnapshotOptions): Promise<void> {
    const target = this.list().find(({ id }) => id === root.frameId);
    const inner = target ? await this.read(target.frame, { ...options, root: root.ref }) : undefined;
    if (!target || !inner) {
      (snapshot.notes ??= []).push(`${root.frameId}${root.ref} is gone; showing the page instead`);
      return;
    }
    prefixRefs(inner.tree, target.id);
    snapshot.tree = inner.tree;
    snapshot.stats = inner.stats;
    snapshot.notes = inner.notes;
    snapshot.overlay = undefined;
  }

  /** One frame's own snapshot, with the frames inside it filled in. */
  async read(frame: Frame, options: SnapshotOptions): Promise<RuntimeSnapshot | undefined> {
    const snapshot = await inFrame(frame, FRAME_TIMEOUT_MS, async (f) => {
      const take = (): Promise<RuntimeSnapshot | null> =>
        f.evaluate((o) => window.__fba?.snapshot(o) ?? null, options);
      const first = await take();
      if (first) return first;
      await f.evaluate<void>(PAGE_RUNTIME_SOURCE);
      return (await take()) ?? undefined;
    });
    if (snapshot) await this.fillTree(snapshot, options, frame);
    return snapshot;
  }

  /** Ask the visible frames for candidates; their refs come back prefixed. */
  async find(query: FindQuery): Promise<FindCandidate[]> {
    const within = query.within ? splitFrameRef(query.within) : undefined;
    const asked = within ? { ...query, within: within.ref } : query;
    const frames = this.list().filter(({ id }) => !within || id === within.frameId);
    const found = await Promise.all(
      frames.map(async ({ id, frame }) => {
        const hits = await inFrame(frame, FRAME_TIMEOUT_MS, (f) =>
          f.evaluate(
            ({ q, min }) => (innerWidth < min || innerHeight < min ? [] : (window.__fba?.find(q) ?? [])),
            { q: asked, min: MIN_FRAME_PX },
          ),
        );
        return (hits ?? []).map((hit) => ({ ...hit, ref: id + hit.ref }));
      }),
    );
    return found.flat();
  }

  private idOf(frame: Frame): string {
    let id = this.ids.get(frame);
    if (!id) {
      this.counter += 1;
      id = `f${this.counter}`;
      this.ids.set(frame, id);
    }
    return id;
  }
}

function collectFrames(node: SnapNode, into: Map<Ref, SnapNode>): void {
  if (node.role === 'iframe' && node.ref) into.set(node.ref, node);
  for (const child of node.children ?? []) collectFrames(child, into);
}

function prefixRefs(node: SnapNode, id: string): void {
  // Frames nested in this one were filled in first and carry their own prefix.
  if (node.ref && !splitFrameRef(node.ref)) node.ref = id + node.ref;
  for (const child of node.children ?? []) prefixRefs(child, id);
}

/** The ref the iframe element carries in the document around it. */
async function hostRef(frame: Frame): Promise<Ref | undefined> {
  return inFrame(frame, FRAME_TIMEOUT_MS, async (f) => {
    const element = await f.frameElement();
    try {
      return (await element.getAttribute('data-fba')) ?? undefined;
    } finally {
      void element.dispose().catch(() => undefined);
    }
  });
}

/** Run something against a frame that may be gone, busy or still loading. */
async function inFrame<T>(frame: Frame, timeoutMs: number, run: (frame: Frame) => Promise<T>): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), timeoutMs);
    timer.unref();
  });
  const work = run(frame).catch((e: unknown) => {
    logger.debug(`frame did not answer: ${errorMessage(e)}`);
    return undefined;
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}
