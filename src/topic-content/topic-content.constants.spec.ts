describe('TOPIC_CONTENT_QUEUE_CONCURRENCY', () => {
  const ORIGINAL = process.env.TOPIC_CONTENT_QUEUE_CONCURRENCY;

  afterEach(() => {
    if (ORIGINAL === undefined) delete process.env.TOPIC_CONTENT_QUEUE_CONCURRENCY;
    else process.env.TOPIC_CONTENT_QUEUE_CONCURRENCY = ORIGINAL;
    jest.resetModules();
  });

  it('defaults to 2', () => {
    delete process.env.TOPIC_CONTENT_QUEUE_CONCURRENCY;
    jest.resetModules();
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require('./topic-content.constants') as typeof import('./topic-content.constants');
    expect(mod.TOPIC_CONTENT_QUEUE_CONCURRENCY).toBe(2);
    expect(mod.TOPIC_CONTENT_QUEUE).toBe('topic-content-generation');
  });

  it('clamps env overrides between 1 and 4', () => {
    process.env.TOPIC_CONTENT_QUEUE_CONCURRENCY = '9';
    jest.resetModules();
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    expect(require('./topic-content.constants').TOPIC_CONTENT_QUEUE_CONCURRENCY).toBe(
      4,
    );

    process.env.TOPIC_CONTENT_QUEUE_CONCURRENCY = '0';
    jest.resetModules();
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    expect(require('./topic-content.constants').TOPIC_CONTENT_QUEUE_CONCURRENCY).toBe(
      2,
    );

    process.env.TOPIC_CONTENT_QUEUE_CONCURRENCY = '1';
    jest.resetModules();
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    expect(require('./topic-content.constants').TOPIC_CONTENT_QUEUE_CONCURRENCY).toBe(
      1,
    );
  });
});
