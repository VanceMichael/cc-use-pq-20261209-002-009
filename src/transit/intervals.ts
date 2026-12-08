import { DeskFault, integer } from '../protocol/format.js';

export const MAX_CLOCK = 8_640_000_000_000_000;

export interface Interval {
  start: number;
  end: number;
}

export interface TimeWindow extends Interval {}

export function requireInterval(start: number, end: number, label = 'interval'): Interval {
  integer(start, `${label} start`, 0, MAX_CLOCK);
  integer(end, `${label} end`, 0, MAX_CLOCK);
  if (end <= start) {
    throw new DeskFault('invalid', `${label} must end after it starts`);
  }
  return { start, end };
}

/**
 * Merge intervals into the union timeline. Overlapping and touching ranges are
 * joined, so several loggers covering the same passage never inflate dwell.
 * The input is never mutated.
 */
export function mergeIntervals(intervals: readonly Interval[]): Interval[] {
  const sorted = intervals
    .map(interval => ({ start: interval.start, end: interval.end }))
    .sort((a, b) => (a.start - b.start) || (b.end - a.end));
  const merged: Interval[] = [];
  for (const interval of sorted) {
    if (!Number.isFinite(interval.start) || !Number.isFinite(interval.end) || interval.end <= interval.start) {
      throw new DeskFault('invalid', 'cannot merge an empty or reversed interval');
    }
    const last = merged[merged.length - 1];
    if (last && interval.start <= last.end) {
      if (interval.end > last.end) {
        last.end = interval.end;
      }
    } else {
      merged.push({ start: interval.start, end: interval.end });
    }
  }
  return merged;
}

/** Clip every interval to the required evidence window and drop empty pieces. */
export function clipToWindow(intervals: readonly Interval[], window: TimeWindow): Interval[] {
  const clipped: Interval[] = [];
  for (const interval of intervals) {
    const start = Math.max(interval.start, window.start);
    const end = Math.min(interval.end, window.end);
    if (end > start) {
      clipped.push({ start, end });
    }
  }
  return clipped;
}

export function unionDuration(intervals: readonly Interval[]): number {
  return intervals.reduce((total, interval) => total + (interval.end - interval.start), 0);
}

export function longestInterval(intervals: readonly Interval[]): Interval | null {
  let longest: Interval | null = null;
  for (const interval of intervals) {
    if (!longest || interval.end - interval.start > longest.end - longest.start) {
      longest = { start: interval.start, end: interval.end };
    }
  }
  return longest;
}

/**
 * Complement of the merged coverage inside the key window: the stretches that
 * no valid record proves. Resulting gaps are sorted and strictly positive.
 */
export function complementGaps(window: TimeWindow, mergedCoverage: readonly Interval[]): Interval[] {
  const gaps: Interval[] = [];
  let cursor = window.start;
  for (const interval of mergedCoverage) {
    if (interval.start > cursor) {
      gaps.push({ start: cursor, end: Math.min(interval.start, window.end) });
    }
    if (interval.end > cursor) {
      cursor = Math.min(interval.end, window.end);
    }
  }
  if (cursor < window.end) {
    gaps.push({ start: cursor, end: window.end });
  }
  return gaps.filter(gap => gap.end > gap.start);
}

export interface WindowCoverage {
  windowStart: number;
  windowEnd: number;
  windowMs: number;
  /** Union of valid records after clipping to the window and merging. */
  merged: Interval[];
  gaps: Interval[];
  coveredMs: number;
  gapMs: number;
  longest: Interval | null;
  longestMs: number;
  complete: boolean;
}

/**
 * Reconstruct proven exposure for one key interval. Raw logger ranges may overlap
 * arbitrarily; only their union counts as dwell, and continuity is measured on
 * the merged runs.
 */
export function coverageForWindow(window: TimeWindow, rawIntervals: readonly Interval[]): WindowCoverage {
  requireInterval(window.start, window.end, 'key window');
  const merged = mergeIntervals(clipToWindow(rawIntervals, window));
  const gaps = complementGaps(window, merged);
  const longest = longestInterval(merged);
  const coveredMs = unionDuration(merged);
  const windowMs = window.end - window.start;
  return {
    windowStart: window.start,
    windowEnd: window.end,
    windowMs,
    merged,
    gaps,
    coveredMs,
    gapMs: windowMs - coveredMs,
    longest,
    longestMs: longest ? longest.end - longest.start : 0,
    complete: gaps.length === 0,
  };
}
