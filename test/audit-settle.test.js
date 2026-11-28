import test from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { AuditBrowser } from '../src/audit/browser.js';

function settlePage({ fontsReady = () => Promise.resolve(), getAnimations = () => [], expireTimers = false } = {}) {
  const events = [];
  const pendingTimers = new Set();
  // Run the actual page callback with its own browser globals and no wall-clock waits.
  const globals = {
    document: {
      fonts: { get ready() { return fontsReady(); } },
      getAnimations() {
        events.push('animations');
        return getAnimations();
      },
    },
    setTimeout(callback, delay) {
      const id = Symbol();
      pendingTimers.add(id);
      events.push(delay);
      if (expireTimers) queueMicrotask(() => {
        if (!pendingTimers.delete(id)) return;
        events.push('timeout');
        callback();
      });
      return id;
    },
    clearTimeout(id) { pendingTimers.delete(id); },
    requestAnimationFrame(callback) {
      queueMicrotask(() => {
        events.push('frame');
        callback();
      });
    },
  };
  const browser = Object.create(AuditBrowser.prototype);
  browser.page = {
    async waitForLoadState(state) { events.push(state); },
    evaluate(callback) { return runInNewContext(`(${callback})()`, globals); },
  };
  return { settled: browser.settle(), events, pendingTimers };
}

function runningAnimation(finished) {
  return { playState: 'running', effect: { getComputedTiming: () => ({ endTime: 100 }) }, finished };
}

test('settle cancels both fallback timers when fonts and finite animations settle first', async () => {
  const { settled, events, pendingTimers } = settlePage({
    getAnimations: () => [
      runningAnimation(Promise.resolve()),
      runningAnimation(Promise.reject(new Error('Animation canceled'))),
    ],
  });
  await settled;
  assert.deepEqual(events, ['domcontentloaded', 1500, 'frame', 'frame', 'animations', 1500, 'frame', 'frame']);
  assert.equal(pendingTimers.size, 0, 'fallback timers remaining after fonts and animations settled');
});

test('settle keeps separate 1500 ms bounds before the two pairs of frames', async () => {
  const pending = new Promise(() => {});
  const { settled, events, pendingTimers } = settlePage({
    fontsReady: () => pending,
    getAnimations: () => [runningAnimation(pending)],
    expireTimers: true,
  });
  await settled;
  assert.deepEqual(events, ['domcontentloaded', 1500, 'timeout', 'frame', 'frame', 'animations', 1500, 'timeout', 'frame', 'frame']);
  assert.equal(pendingTimers.size, 0);
});

test('settle cancels the font timeout and propagates the font rejection', async () => {
  const failure = new Error('Fonts failed');
  const { settled, events, pendingTimers } = settlePage({ fontsReady: () => Promise.reject(failure) });
  await assert.rejects(settled, error => error === failure);
  assert.deepEqual(events, ['domcontentloaded', 1500]);
  assert.equal(pendingTimers.size, 0, 'fallback timers remaining after fonts rejected');
});
