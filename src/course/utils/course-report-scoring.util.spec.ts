import {
  computeCloScores,
  computeStudentTotals,
  earnedQuestionMark,
} from './course-report-scoring.util';

describe('earnedQuestionMark', () => {
  it('keeps a mark that is already on the question scale', () => {
    expect(earnedQuestionMark({ earnedPoints: 8, maxPoints: 10 }, 10)).toBe(8);
    expect(earnedQuestionMark({ earnedPoints: 0, maxPoints: 1 }, 1)).toBe(0);
  });

  it('uses the question’s exact points when a full-credit result used another maximum', () => {
    expect(earnedQuestionMark({ earnedPoints: 1, maxPoints: 1, isCorrect: true }, 13)).toBe(13);
    expect(earnedQuestionMark({ earnedPoints: 0, maxPoints: 1, isCorrect: false }, 13)).toBe(0);
  });

  it('keeps the same fraction of the question’s points for partial credit', () => {
    expect(earnedQuestionMark({ earnedPoints: 1, maxPoints: 2 }, 10)).toBe(5);
  });
});

describe('computeCloScores', () => {
  const clos = [
    { id: 1, assessmentMethods: [] },
    { id: 2, assessmentMethods: [] },
  ];

  it('sums exact question marks and does not scale them to the exam total', () => {
    const result = computeCloScores({
      clos,
      topics: [],
      weights: new Map([[7, 20]]),
      assessments: [
        {
          id: 7,
          title: 'Mock Mid Term Exam',
          questions: [
            { id: 1, type: 'MCQ', points: 1, topicId: null, questionClos: [{ cloId: 1 }] },
            { id: 3, type: 'MCQ', points: 13, topicId: null, questionClos: [{ cloId: 1 }] },
            { id: 11, type: 'MCQ', points: 1, topicId: null, questionClos: [{ cloId: 2 }] },
          ],
          assessmentVersions: [],
        },
      ],
      scans: [
        {
          studentKey: 'STU001',
          assessmentId: 7,
          score: 3,
          maxScore: 3,
          decodedFormId: null,
          questionDetails: [
            { questionId: 1, earnedPoints: 1, maxPoints: 1, isCorrect: true },
            { questionId: 3, earnedPoints: 1, maxPoints: 1, isCorrect: true },
            { questionId: 11, earnedPoints: 1, maxPoints: 1, isCorrect: true },
          ],
        },
        {
          studentKey: 'STU005',
          assessmentId: 7,
          score: 1,
          maxScore: 3,
          decodedFormId: null,
          questionDetails: [
            { questionId: 1, earnedPoints: 1, maxPoints: 1, isCorrect: true },
            { questionId: 3, earnedPoints: 0, maxPoints: 1, isCorrect: false },
            { questionId: 11, earnedPoints: 0, maxPoints: 1, isCorrect: false },
          ],
        },
      ],
    });

    expect(result.cloTotals.get(1)).toBe(14);
    expect(result.cloTotals.get(2)).toBe(1);
    expect(result.studentCloScores.get(1)?.get('STU001')).toBe(14);
    expect(result.studentCloScores.get(2)?.get('STU001')).toBe(1);
    expect(result.studentCloScores.get(1)?.get('STU005')).toBe(1);
    expect(result.studentCloScores.get(2)?.get('STU005')).toBeUndefined();
  });
});

describe('computeStudentTotals', () => {
  it('normalizes by graded assessment weight so partial-term grades map to 0–100', () => {
    const weights = new Map([[1, 20]]);
    const totals = computeStudentTotals(
      [
        { studentKey: 'STU001', assessmentId: 1, score: 20, maxScore: 20, decodedFormId: null, questionDetails: [] },
        { studentKey: 'STU002', assessmentId: 1, score: 18, maxScore: 20, decodedFormId: null, questionDetails: [] },
        { studentKey: 'STU010', assessmentId: 1, score: 9, maxScore: 20, decodedFormId: null, questionDetails: [] },
      ],
      weights,
    );

    expect(totals.get('STU001')).toBe(100);
    expect(totals.get('STU002')).toBe(90);
    expect(totals.get('STU010')).toBe(45);
  });
});
