import { describe, it, expect } from 'vitest';
import { DEFAULT_STEALTH_CONFIG, MAX_SCROLL_EVENTS, inertialWheelSteps } from '../../src/cdp-driver/stealth.js';

/** 默认配置下每个事件的上限：峰值 180 带 ±15% 抖动 */
const NATURAL_PEAK = Math.round(DEFAULT_STEALTH_CONFIG.wheelPeak * 1.15);

const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

describe('inertialWheelSteps', () => {
  it.each([0, 1, 7, 99, 300, 500, 560, 1000, 2000, 5000, 12345, 100000])(
    'the steps add up to exactly %i px, whatever the per-step jitter does',
    (distance) => {
      for (let i = 0; i < 20; i++) {
        const steps = inertialWheelSteps(distance);
        expect(sum(steps)).toBe(distance);
        for (const d of steps) expect(Number.isInteger(d) && d > 0).toBe(true);
      }
    },
  );

  it('rounds a fractional distance to whole pixels', () => {
    const steps = inertialWheelSteps(399.6);
    expect(sum(steps)).toBe(400);
  });

  it('within one natural burst nothing is enlarged: the peak stays the natural peak', () => {
    for (let i = 0; i < 20; i++) {
      const steps = inertialWheelSteps(500);
      expect(Math.max(...steps)).toBeLessThanOrEqual(NATURAL_PEAK);
      // 峰值起步、指数衰减：前半段的量大于后半段
      const half = Math.floor(steps.length / 2);
      expect(sum(steps.slice(half))).toBeLessThan(sum(steps.slice(0, half)));
    }
  });

  it('a scroll the event budget covers is several natural bursts, nothing enlarged', () => {
    for (let i = 0; i < 20; i++) {
      // 1000 px 是两到三拍（一拍的自然总量在 444–540 px 之间，看抖动），都装得下 30 个事件的额度：
      // 没有任何一步被放大到峰值以上……
      const steps = inertialWheelSteps(1000);
      expect(Math.max(...steps)).toBeLessThanOrEqual(NATURAL_PEAK);
      // ……靠的是多发事件：比一拍（8–9 个）多
      expect(steps.length).toBeGreaterThan(10);
    }
  });

  it('once the event budget runs out the bursts are scaled together, still at most 30 events', () => {
    for (let i = 0; i < 20; i++) {
      // 2000 px 装不进三拍的自然总量（约 1330–1620 px）：三拍按同一个比例放大（最多约 1.5 倍）
      const steps = inertialWheelSteps(2000);
      expect(steps.length).toBeLessThanOrEqual(MAX_SCROLL_EVENTS);
      expect(steps.length).toBeGreaterThan(20);
      expect(Math.max(...steps)).toBeLessThan(2 * NATURAL_PEAK);
    }
  });

  it('keeps a ceiling on the number of events so a long scroll does not take seconds', () => {
    for (let distance = 0; distance <= 6000; distance += 37) {
      expect(inertialWheelSteps(distance).length).toBeLessThanOrEqual(MAX_SCROLL_EVENTS);
    }
    for (const distance of [2000, 5000, 50000, 1000000]) {
      // 实测（基准机）每个事件约 35ms：2000 px 原来是 59 个事件、2.07 秒（#585）
      expect(inertialWheelSteps(distance).length).toBeLessThanOrEqual(MAX_SCROLL_EVENTS);
    }
  });

  it('matches a custom config', () => {
    const config = { ...DEFAULT_STEALTH_CONFIG, wheelPeak: 40, wheelDecayRate: 0.8 };
    for (let i = 0; i < 10; i++) {
      const steps = inertialWheelSteps(77, config);
      expect(sum(steps)).toBe(77);
      expect(Math.max(...steps)).toBeLessThanOrEqual(46);
    }
  });

  it('falls back to a single step when the config decays to nothing', () => {
    const config = { ...DEFAULT_STEALTH_CONFIG, wheelPeak: 0.4 };
    expect(inertialWheelSteps(120, config)).toEqual([120]);
  });

  it('a config whose peak is below the smallest kept step sends the whole distance as one event', () => {
    const config = { ...DEFAULT_STEALTH_CONFIG, wheelPeak: 5 };
    expect(inertialWheelSteps(120, config)).toEqual([120]);
  });

  it('the tail steps below 8 px are not sent on their own', () => {
    // 一拍里不足 8 px 的小事件不再单独出现：一整拍（约 500 px）的事件数不超过 10 个
    for (let i = 0; i < 20; i++) {
      const steps = inertialWheelSteps(440);
      expect(steps.length).toBeLessThanOrEqual(10);
    }
  });
});
