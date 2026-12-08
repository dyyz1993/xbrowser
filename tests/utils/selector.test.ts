import { describe, it, expect } from 'vitest';
import { normalizeSelector } from '../../src/utils/selector.js';

describe('normalizeSelector', () => {
  it('keeps snapshot refs as-is: the executor resolves them, a prefixed # would hide them (#577)', () => {
    expect(normalizeSelector('@e1')).toBe('@e1');
    expect(normalizeSelector('@e11')).toBe('@e11');
    expect(normalizeSelector('@e999')).toBe('@e999');
  });

  it('still auto-prefixes bare ids', () => {
    expect(normalizeSelector('save-btn')).toBe('#save-btn');
    expect(normalizeSelector('username')).toBe('#username');
    // 没有 @ 的 e11 仍然当 id：页面元素可以叫这个名字
    expect(normalizeSelector('e11')).toBe('#e11');
  });

  it('leaves things that are already selectors or selector DSL alone', () => {
    expect(normalizeSelector('#save-btn')).toBe('#save-btn');
    expect(normalizeSelector('.btn.primary')).toBe('.btn.primary');
    expect(normalizeSelector('[data-testid="ok"]')).toBe('[data-testid="ok"]');
    expect(normalizeSelector('text=保存')).toBe('text=保存');
    expect(normalizeSelector('button')).toBe('button');
    expect(normalizeSelector('div > span')).toBe('div > span');
    expect(normalizeSelector('*')).toBe('*');
  });

  it('passes non-string input through String() like before', () => {
    expect(normalizeSelector(true as unknown as string)).toBe('#true');
  });
});
