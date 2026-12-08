import { describe, it, expect } from 'vitest';
import { nextStepHint, classifyFailure } from '../../src/fail-codes.js';

describe('nextStepHint (#573)', () => {
  it('gives concrete next steps for selector-not-found', () => {
    const fc = classifyFailure('Element not found: #name');
    const hint = nextStepHint(fc.code, 'fill');
    expect(hint).toContain('snapshot');
    expect(hint).toContain('find text');
    expect(hint).toContain('wait --selector');
  });

  it('covers the "not found:" wording the interaction commands use', () => {
    const fc = classifyFailure('Element not found: #add');
    expect(nextStepHint(fc.code, 'click')).toBeDefined();
  });

  it('gives next steps for page-not-ready timeouts', () => {
    // 注意：带 'selector' 的超时会被 classifyFailure 归为 selector-not-found（既有行为）
    const fc = classifyFailure('Timeout 30000ms exceeded');
    const hint = nextStepHint(fc.code, 'wait');
    expect(hint).toContain('waitFor --text');
    expect(hint).toContain('readyState');
  });

  it('returns nothing for failures that already explain themselves (captcha, login)', () => {
    expect(nextStepHint(classifyFailure('检测到验证码').code, 'goto')).toBeUndefined();
    expect(nextStepHint(classifyFailure('需要登录').code, 'twitter')).toBeUndefined();
  });

  it('returns nothing for unknown failures (no made-up advice)', () => {
    expect(nextStepHint(classifyFailure('某未知错误').code, 'goto')).toBeUndefined();
  });
});
