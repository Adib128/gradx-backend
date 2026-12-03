import { computeTypePercentageShares } from './redistribute-type-percentages.util';

describe('computeTypePercentageShares', () => {
  const plan = [{ type: 'Quizzes', percentage: 30 }];

  it('splits 30% across two quizzes as 15/15', () => {
    expect(
      computeTypePercentageShares({
        type: 'Quizzes',
        assessmentIds: [1, 2],
        assessmentPlan: plan,
      }),
    ).toEqual([
      { id: 1, percentage: 15 },
      { id: 2, percentage: 15 },
    ]);
  });

  it('splits 30% across three quizzes as 10/10/10', () => {
    expect(
      computeTypePercentageShares({
        type: 'Quiz',
        assessmentIds: [1, 2, 3],
        assessmentPlan: [{ type: 'Quizzes', percentage: 30 }],
      }).map((row) => row.percentage),
    ).toEqual([10, 10, 10]);
  });

  it('returns empty when the plan has no weight for the type', () => {
    expect(
      computeTypePercentageShares({
        type: 'Lab',
        assessmentIds: [1, 2],
        assessmentPlan: plan,
      }),
    ).toEqual([]);
  });
});
