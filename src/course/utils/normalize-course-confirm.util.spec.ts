import {
  mergeReferencesPreservingBodies,
  slimReferencesForClient,
} from './normalize-course-confirm.util';

describe('slimReferencesForClient', () => {
  it('strips chapter bodies and marks bodiesOmitted', () => {
    const slim = slimReferencesForClient([
      {
        type: 'ESSENTIAL',
        title: 'OS Book',
        chapters: [
          { name: 'Intro', content: 'x'.repeat(5000), startPage: 1, endPage: 10 },
        ],
        extractedText: 'legacy',
        characterCount: 5000,
      },
    ]);

    expect(slim).toHaveLength(1);
    expect(slim[0].bodiesOmitted).toBe(true);
    expect(slim[0].extractedText).toBeNull();
    expect(slim[0].chapters).toEqual([
      {
        name: 'Intro',
        startPage: 1,
        endPage: 10,
        characterCount: 5000,
      },
    ]);
    expect(JSON.stringify(slim).length).toBeLessThan(500);
  });
});

describe('mergeReferencesPreservingBodies', () => {
  it('keeps existing chapter text when the client sent a slim payload', () => {
    const existing = [
      {
        title: 'OS Book',
        chapters: [{ name: 'Intro', content: 'full chapter body' }],
        extractedText: null,
      },
    ];
    const incoming = slimReferencesForClient(existing);
    const merged = mergeReferencesPreservingBodies(incoming, existing) as Array<
      Record<string, unknown>
    >;

    expect(merged[0].bodiesOmitted).toBeUndefined();
    expect((merged[0].chapters as Array<Record<string, unknown>>)[0].content).toBe(
      'full chapter body',
    );
  });
});
