import { describe, expect, it } from 'vitest';
import { allocate, formatUsd, mulDiv, toCents, toDecimal } from '../src/money.js';

describe('money', () => {
  it('parses the amount formats exports use, exactly', () => {
    expect(toCents('1234.56')).toBe(123456);
    expect(toCents('1,234.5')).toBe(123450);
    expect(toCents('-12')).toBe(-1200);
    expect(toCents('(12.00)')).toBe(-1200);
    expect(toCents('$1,234.56')).toBe(123456);
    expect(toCents('0.1')).toBe(10);
    expect(toCents('-0.00')).toBe(0);
    expect(Object.is(toCents('-0.00'), -0)).toBe(false);
    // 0.1 + 0.2 style float drift can't happen: no float is ever involved
    expect(toCents('0.29') + toCents('0.01')).toBe(30);
  });

  it('refuses anything that is not an amount, naming it', () => {
    expect(() => toCents('12.345', 'fee')).toThrow("fee: '12.345' is not an amount");
    expect(() => toCents('abc')).toThrow();
    expect(() => toCents('')).toThrow();
    expect(() => toCents(1.5)).toThrow('float');
  });

  it('writes and formats cents', () => {
    expect(toDecimal(-5)).toBe('-0.05');
    expect(toDecimal(123456)).toBe('1234.56');
    expect(formatUsd(-123456789)).toBe('-$1,234,567.89');
  });

  it('allocates so the parts add back to the total', () => {
    expect(allocate(100, [1, 1, 1])).toEqual([34, 33, 33]);
    expect(allocate(-100, [1, 1, 1])).toEqual([-34, -33, -33]);
    expect(allocate(5, [0, 0])).toEqual([5, 0]);
    const parts = allocate(99_999, [3, 7, 11, 13]);
    expect(parts.reduce((a, b) => a + b, 0)).toBe(99_999);
  });

  it('mulDiv rounds half up in integer arithmetic', () => {
    expect(mulDiv(1, 1, 2)).toBe(1); // 0.5 -> 1
    expect(mulDiv(1, 3, 2)).toBe(2); // 1.5 -> 2
    expect(mulDiv(-1, 1, 2)).toBe(0); // -0.5 -> 0, as Math.round does
    expect(mulDiv(1234, 1000, 3000)).toBe(411); // 411.33
    expect(() => mulDiv(1, 1, 0)).toThrow();
  });
});
