import { describe, expect, it } from 'vitest';
import { addBusinessDays, businessDaysBetween, fedHolidays, isBusinessDay, isIsoDate, monthRange } from '../src/dates.js';

describe('banking days', () => {
  it("knows 2026's Federal Reserve holidays", () => {
    expect([...fedHolidays(2026)].sort()).toEqual([
      '2026-01-01', '2026-01-19', '2026-02-16', '2026-05-25', '2026-06-19', '2026-07-04',
      '2026-09-07', '2026-10-12', '2026-11-11', '2026-11-26', '2026-12-25',
    ]);
  });

  it('moves a Sunday holiday to Monday but leaves a Saturday one alone (the Fed is open that Friday)', () => {
    expect(fedHolidays(2027).has('2027-07-05')).toBe(true); // July 4, 2027 is a Sunday
    expect(isBusinessDay('2026-07-03')).toBe(true); // July 4, 2026 is a Saturday
    expect(isBusinessDay('2026-11-27')).toBe(true); // the day after Thanksgiving
    expect(isBusinessDay('2026-11-26')).toBe(false);
  });

  it('counts business days across weekends and holidays', () => {
    expect(businessDaysBetween('2026-11-06', '2026-11-09')).toBe(1); // Fri -> Mon
    expect(businessDaysBetween('2026-11-10', '2026-11-12')).toBe(1); // over Veterans Day
    expect(businessDaysBetween('2026-11-12', '2026-11-10')).toBe(-1);
    expect(businessDaysBetween('2026-11-25', '2026-11-30')).toBe(2); // Thanksgiving week
    expect(addBusinessDays('2026-10-09', 1)).toBe('2026-10-13'); // over Columbus Day
    expect(addBusinessDays('2026-11-28', 0)).toBe('2026-11-30');
  });

  it('parses periods and dates strictly', () => {
    expect(monthRange('2026-12')).toEqual({ start: '2026-12-01', end: '2027-01-01' });
    expect(() => monthRange('2026-13')).toThrow();
    expect(isIsoDate('2026-02-29')).toBe(false);
    expect(isIsoDate('2028-02-29')).toBe(true);
  });
});
