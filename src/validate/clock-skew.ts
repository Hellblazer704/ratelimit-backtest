import { NginxLimitReq, type NginxNode } from '../limiters/nginx.js';
import type { Outcome } from '../limiters/types.js';
import type { NginxPolicy } from './nginx-conf.js';

/** One request as stock nginx logged it. */
export interface Seen {
  id: string;
  key: string;
  /** Wall-clock millisecond at which nginx says it arrived. */
  arrival: number;
  actual: Outcome;
  /** In thousandths of a request; nginx logs it only for delayed and rejected requests. */
  excess: number | undefined;
}

export interface Explanation {
  /** Requests that need nginx to have been paused between its two clock readings. */
  paused: number;
  /** Requests that no clock difference explains. */
  unexplained: number;
}

/** Longest pause considered, in milliseconds. */
const LONGEST_PAUSE = 50;
/** How many of a key's requests back to look for the pause. Its effect can show up late. */
const LOOK_BACK = 30;

const ROUNDING = [-1, 0, 1];
const PAUSES = Array.from({ length: LONGEST_PAUSE - 1 }, (_, i) => i + 2);

type States = readonly NginxNode[];

/**
 * nginx reads the wall clock, which it logs, and then the monotonic clock, which it decides by.
 * Each is cut to whole milliseconds, so they can differ by one. If the process is paused between
 * the readings, which happens on a busy machine, it decides by a later time than it logs.
 *
 * This asks whether everything nginx logged for a policy, excess values included, is what the
 * engine gives under some such difference. It follows every limiter state that fits so far. Only
 * when none is left does it look for a pause, at this request or at a recent one with the same key.
 */
export function explain(policy: NginxPolicy, seen: readonly Seen[]): Explanation {
  const engine = new NginxLimitReq(policy);
  const result: Explanation = { paused: 0, unexplained: 0 };
  // For each key: its recent requests, each with the states that were possible before it.
  const recent = new Map<string, { request: Seen; before: States | undefined }[]>();
  const current = new Map<string, States>();

  for (const request of seen) {
    let history = recent.get(request.key);
    if (!history) recent.set(request.key, (history = []));
    const before = current.get(request.key);
    history.push({ request, before });
    if (history.length > LOOK_BACK) history.shift();

    let after = step(engine, before, request, ROUNDING);
    if (after.length === 0) {
      after = afterPause(engine, history);
      if (after.length > 0) {
        result.paused++;
        // The states kept for earlier requests assumed no pause.
        history.length = 0;
      }
    }
    if (after.length === 0) {
      result.unexplained++;
      continue;
    }
    current.set(request.key, after);
  }
  return result;
}

/** The states after a key's recent requests if nginx was paused at one of them, the latest that fits. */
function afterPause(engine: NginxLimitReq, history: readonly { request: Seen; before: States | undefined }[]): States {
  for (let i = history.length - 1; i >= 0; i--) {
    let states = step(engine, history[i]!.before, history[i]!.request, PAUSES);
    for (let j = i + 1; j < history.length && states.length > 0; j++) states = step(engine, states, history[j]!.request, ROUNDING);
    if (states.length > 0) return states;
  }
  return [];
}

/** Every state the limiter can be in after a request, given the states before it. None if nothing fits. */
function step(engine: NginxLimitReq, before: States | undefined, request: Seen, shifts: readonly number[]): States {
  const after = new Map<string, NginxNode>();
  for (const shift of shifts) {
    const now = request.arrival + shift;
    if (before === undefined) {
      after.set(`0 ${now}`, { excess: 0, last: now });
      continue;
    }
    for (const state of before) {
      const node = { ...state };
      const verdict = engine.update(node, now);
      if (verdict.outcome === request.actual && (request.excess === undefined || request.excess === verdict.excess)) after.set(`${node.excess} ${node.last}`, node);
    }
  }
  return [...after.values()];
}
