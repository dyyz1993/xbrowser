import { describe, it, expect } from 'vitest';
import { DEFAULT_STEALTH_CONFIG, inertialWheelSteps } from '../../src/cdp-driver/stealth.js';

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

  it('a long scroll is several natural bursts, not one giant step', () => {
    for (let i = 0; i < 10; i++) {
      // 2000 px 比一拍的自然总量（约 546 px）大得多：没有任何一步被放大到峰值以上……
      const steps = inertialWheelSteps(2000);
      expect(Math.max(...steps)).toBeLessThanOrEqual(NATURAL_PEAK);
      // ……靠的是多发事件：至少三拍，每拍十来个事件
      expect(steps.length).toBeGreaterThan(30);
    }
  });

  it('keeps a ceiling on the number of events so a long scroll does not take seconds', () => {
    for (const distance of [5000, 50000, 1000000]) {
      // 最多 4 整拍 + 1 拍；默认配置下每拍不到 20 个事件
      expect(inertialWheelSteps(distance).length).toBeLessThan(100);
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
});
