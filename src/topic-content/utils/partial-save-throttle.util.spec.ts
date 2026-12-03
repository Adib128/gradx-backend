import { PartialSaveThrottle } from './partial-save-throttle.util';

describe('PartialSaveThrottle', () => {
  it('always allows the first save', () => {
    const throttle = new PartialSaveThrottle(2000, 5);
    expect(throttle.shouldSave(1)).toBe(true);
  });

  it('blocks rapid saves without enough percent gain', () => {
    const throttle = new PartialSaveThrottle(2000, 5);
    expect(throttle.shouldSave(10)).toBe(true);
    expect(throttle.shouldSave(12)).toBe(false);
  });

  it('allows save when percent gain crosses the threshold', () => {
    const throttle = new PartialSaveThrottle(60_000, 5);
    expect(throttle.shouldSave(10)).toBe(true);
    expect(throttle.shouldSave(16)).toBe(true);
  });

  it('allows save after the time window even with small percent gain', async () => {
    const throttle = new PartialSaveThrottle(20, 50);
    expect(throttle.shouldSave(10)).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(throttle.shouldSave(11)).toBe(true);
  });
});
