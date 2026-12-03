import { allocateEqualIntegerMarks } from './allocate-question-marks.util';

describe('allocateEqualIntegerMarks', () => {
  it('gives 1 mark each when total equals question count', () => {
    expect(allocateEqualIntegerMarks(30, 30)).toEqual(Array(30).fill(1));
  });

  it('gives 2 marks each for 20 / 10', () => {
    expect(allocateEqualIntegerMarks(20, 10)).toEqual(Array(10).fill(2));
  });

  it('distributes remainder so the sum equals totalMarks', () => {
    const marks = allocateEqualIntegerMarks(20, 7);
    expect(marks).toHaveLength(7);
    expect(marks.reduce((sum, value) => sum + value, 0)).toBe(20);
    expect(marks.filter((value) => value === 3)).toHaveLength(6);
    expect(marks.filter((value) => value === 2)).toHaveLength(1);
  });

  it('falls back to 1 each when totalMarks is missing', () => {
    expect(allocateEqualIntegerMarks(null, 3)).toEqual([1, 1, 1]);
  });
});
