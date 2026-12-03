describe('ASSESSMENT_QUEUE_CONCURRENCY', () => {
  const ORIGINAL = process.env.ASSESSMENT_QUEUE_CONCURRENCY;

  afterEach(() => {
    if (ORIGINAL === undefined) delete process.env.ASSESSMENT_QUEUE_CONCURRENCY;
    else process.env.ASSESSMENT_QUEUE_CONCURRENCY = ORIGINAL;
    jest.resetModules();
  });

  it('defaults to 2', () => {
    delete process.env.ASSESSMENT_QUEUE_CONCURRENCY;
    jest.resetModules();
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require('./assessment.constants') as typeof import('./assessment.constants');
    expect(mod.ASSESSMENT_QUEUE_CONCURRENCY).toBe(2);
    expect(mod.ASSESSMENT_QUEUE).toBe('assessment-generation');
  });

  it('clamps env overrides between 1 and 4', () => {
    process.env.ASSESSMENT_QUEUE_CONCURRENCY = '9';
    jest.resetModules();
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    expect(require('./assessment.constants').ASSESSMENT_QUEUE_CONCURRENCY).toBe(4);

    process.env.ASSESSMENT_QUEUE_CONCURRENCY = '0';
    jest.resetModules();
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    expect(require('./assessment.constants').ASSESSMENT_QUEUE_CONCURRENCY).toBe(2);

    process.env.ASSESSMENT_QUEUE_CONCURRENCY = '1';
    jest.resetModules();
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    expect(require('./assessment.constants').ASSESSMENT_QUEUE_CONCURRENCY).toBe(1);
  });
});

describe('ASSESSMENT_QUESTION_CONCURRENCY', () => {
  const ORIGINAL = process.env.ASSESSMENT_QUESTION_CONCURRENCY;

  afterEach(() => {
    if (ORIGINAL === undefined) {
      delete process.env.ASSESSMENT_QUESTION_CONCURRENCY;
    } else {
      process.env.ASSESSMENT_QUESTION_CONCURRENCY = ORIGINAL;
    }
    jest.resetModules();
  });

  it('defaults to 2 and clamps to 1–3', () => {
    delete process.env.ASSESSMENT_QUESTION_CONCURRENCY;
    jest.resetModules();
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    expect(require('./assessment.constants').ASSESSMENT_QUESTION_CONCURRENCY).toBe(
      2,
    );

    process.env.ASSESSMENT_QUESTION_CONCURRENCY = '9';
    jest.resetModules();
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    expect(require('./assessment.constants').ASSESSMENT_QUESTION_CONCURRENCY).toBe(
      3,
    );

    process.env.ASSESSMENT_QUESTION_CONCURRENCY = '1';
    jest.resetModules();
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    expect(require('./assessment.constants').ASSESSMENT_QUESTION_CONCURRENCY).toBe(
      1,
    );
  });
});
