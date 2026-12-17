const test = require('node:test');
const assert = require('node:assert/strict');

const {
  GENERIC_PHRASE_RULES,
  detectFeedbackSignal,
  isGenericFeedbackText,
  assessFeedbackActionability,
  buildClarificationMessage,
} = require('../scripts/feedback-quality');

test('GENERIC_PHRASE_RULES has positive and negative lists', () => {
  assert.ok(Array.isArray(GENERIC_PHRASE_RULES.positive));
  assert.ok(Array.isArray(GENERIC_PHRASE_RULES.negative));
  assert.ok(GENERIC_PHRASE_RULES.positive.length > 5);
  assert.ok(GENERIC_PHRASE_RULES.negative.length > 5);
});

test('isGenericFeedbackText detects bare positive phrases', () => {
  assert.equal(isGenericFeedbackText('thumbs up', 'positive'), true);
  assert.equal(isGenericFeedbackText('lgtm', 'positive'), true);
  assert.equal(isGenericFeedbackText('good job', 'positive'), true);
  assert.equal(isGenericFeedbackText('perfect', 'positive'), true);
});

test('isGenericFeedbackText detects bare negative phrases', () => {
  assert.equal(isGenericFeedbackText('thumbs down', 'negative'), true);
  assert.equal(isGenericFeedbackText('bad', 'negative'), true);
  assert.equal(isGenericFeedbackText('wrong', 'negative'), true);
});

test('isGenericFeedbackText rejects detailed feedback', () => {
  assert.equal(isGenericFeedbackText('The API call failed because the token expired', 'negative'), false);
  assert.equal(isGenericFeedbackText('Great fix for the race condition in the auth flow', 'positive'), false);
});

test('detectFeedbackSignal accepts explicit standalone and leading signals', () => {
  const cases = [
    ['thumbs up', 'up'],
    ['thumbs down: reason', 'down'],
    ['thumbss up, evidence was clear', 'up'],
    ['thubs don this skipped verification', 'down'],
    ['thums down: wrong claim', 'down'],
    ['👍 verified before claiming done', 'up'],
    ['👎 claimed published without npm proof', 'down'],
    ['perfect, the verification was clear', 'up'],
    ['great job', 'up'],
    ['great work on the rotation guard', 'up'],
    ['well done', 'up'],
    ['this response is inadequate', 'down'],
    ['that answer was wrong', 'down'],
    ["that didn't work", 'down'],
  ];

  for (const [value, expectedSignal] of cases) {
    assert.equal(detectFeedbackSignal(value)?.signal, expectedSignal, value);
  }
});

test('detectFeedbackSignal rejects quoted, descriptive, negated, and mid-sentence mentions', () => {
  const cases = [
    'This is not perfect',
    'I just gave you a thumbs up; did it work?',
    'Did ThumbGate capture my 👎?',
    'the text says "thumbs up"',
    'I will fix this bug',
    'fix this bug before closing the task',
    'the operator typed thumbss up in the transcript',
    'the example contains 👎 but is not feedback',
    '"thumbs down: reason"',
    'please update the docs',
    'I think great job postings need work',
    'the answer is inadequate documentation of the API',
  ];

  for (const value of cases) {
    assert.equal(detectFeedbackSignal(value), null, value);
  }
});

test('assessFeedbackActionability returns promotable for detailed negative', () => {
  const result = assessFeedbackActionability({
    signal: 'negative',
    context: 'The test suite was skipped before pushing',
    whatWentWrong: 'Tests were not run',
    whatToChange: 'Always run tests before push',
  });
  assert.equal(result.promotable, true);
  assert.equal(result.signal, 'negative');
  assert.deepEqual(result.missingFields, []);
});

test('assessFeedbackActionability returns non-promotable for bare signal', () => {
  const result = assessFeedbackActionability({
    signal: 'negative',
    context: 'bad',
  });
  assert.equal(result.promotable, false);
  assert.equal(result.isGenericContext, true);
});

test('buildClarificationMessage returns message for vague negative', () => {
  const result = buildClarificationMessage({
    signal: 'negative',
    context: 'bad',
  });
  assert.ok(result);
  assert.ok(result.message);
  assert.ok(result.message.length > 10);
});

test('buildClarificationMessage returns null for detailed feedback', () => {
  const result = buildClarificationMessage({
    signal: 'negative',
    context: 'The deploy script failed because NODE_ENV was not set',
    whatWentWrong: 'Missing environment variable',
    whatToChange: 'Add NODE_ENV check to deploy script',
  });
  assert.equal(result, null);
});

test('detectFeedbackSignal tolerates misspelled and variant thumbs feedback', () => {
  const down = ['thumbs dwon', 'thumbs doen', 'thumbs dowm', 'thumbs dwn', 'thumbsdown', 'thumbsdwon', 'thumbs-down',
    'THUMBS DOWN', 'thumb down', 'thums down', 'thumbz down: bad claim', 'td', '-1: wrong claim', '-1'];
  const up = ['thumbs uo', 'thumbs upp', 'thumbs ip', 'thumbs UP', 'thumbsup', 'thumbs-up', 'thumb up', 'tu', '+1', '+1, nice'];
  for (const value of down) assert.equal(detectFeedbackSignal(value)?.signal, 'down', value);
  for (const value of up) assert.equal(detectFeedbackSignal(value)?.signal, 'up', value);
});

test('detectFeedbackSignal does not turn near-miss words into feedback', () => {
  const none = ['thumbs us', 'thumbs in', 'thumbs on', 'thumbs town', 'not thumbs up', 'no thumbs down',
    '-1 is the return value', '-1.5 is the expected value', '+1.0 is supported', '-1 != 0', 'tu es', 'td element', 'thumbnail up', 'the thumbs dwon typo is handled'];
  for (const value of none) assert.equal(detectFeedbackSignal(value), null, value);
});

test('bare typo and shorthand signals are generic, not promotable lessons', () => {
  for (const value of ['tu', '+1', 'thumbs uo', 'thumbsup']) assert.equal(isGenericFeedbackText(value, 'positive'), true, value);
  for (const value of ['td', '-1', 'thumbs dwon', 'thumbsdown']) assert.equal(isGenericFeedbackText(value, 'negative'), true, value);
  assert.equal(isGenericFeedbackText('thumbs dwon: skipped the tests', 'negative'), false);
});
