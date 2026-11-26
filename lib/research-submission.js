'use strict';

const { cleanResearchExcerpt, MAX_EXCERPT_LENGTH } = require('./research-excerpt');
const { isFailureCategory } = require('./research-diagnostics');

const SUBMISSION_PATH = '/v1/research/submissions';
const MAX_SUBMISSION_BYTES = 512 * 1024;
const SUBMISSION_VERSION = 2;
const MAX_TURNS = 500;
const MAX_DURATION_MS = 86_400_000;
const MAX_MODEL_COUNT = 1000;

const TURN_FIELDS_V1 = Object.freeze([
  'mode', 'outcome', 'failureCount', 'failedToolCalls', 'durationMs', 'firstResponseMs',
  'problemRating', 'problemRatingSource', 'hasAnswer', 'hasRichAnswer',
  'questionLengthBucket', 'answerLengthBucket'
]);
const MODEL_COUNTER_FIELDS = Object.freeze([
  'modelAttempts', 'modelApiRetries', 'modelRecoveryRetries', 'modelFailedAttempts'
]);
const TURN_FIELDS = Object.freeze([...TURN_FIELDS_V1, ...MODEL_COUNTER_FIELDS, 'modelFailureCategory', 'failureCategory']);
const MODES = new Set(['send', 'edit', 'regenerate', 'continue', 'unknown']);
const OUTCOMES = new Set(['success', 'failed', 'cancelled']);
const RATING_SOURCES = new Set(['official', 'estimated', 'unknown']);
const LENGTH_BUCKETS = new Set(['0', '1-99', '100-499', '500-999', '1000-1999', '2000-3999', '4000-7999', '8000+']);

function isCampaign(value) {
  return typeof value === 'string' && /^[a-z0-9][a-z0-9_-]{0,63}$/.test(value);
}

function isToken(value) {
  return typeof value === 'string' && /^[A-Za-z0-9._~-]{16,256}$/.test(value);
}

function isSubmissionId(value) {
  return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
}

function exactFields(value, fields) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === fields.length && fields.every((key) => Object.hasOwn(value, key));
}

function integerInRange(value, min, max) {
  return Number.isInteger(value) && value >= min && value <= max;
}

function quantizedOrNull(value, min, max) {
  return value === null || (integerInRange(value, min, max) && value % 100 === 0);
}

function validTurn(turn, fields) {
  return exactFields(turn, fields) &&
    MODES.has(turn.mode) && OUTCOMES.has(turn.outcome) &&
    integerInRange(turn.failureCount, turn.outcome === 'failed' ? 1 : 0, 100) &&
    integerInRange(turn.failedToolCalls, 0, 100) &&
    quantizedOrNull(turn.durationMs, 0, MAX_DURATION_MS) &&
    quantizedOrNull(turn.firstResponseMs, 0, turn.durationMs ?? MAX_DURATION_MS) &&
    quantizedOrNull(turn.problemRating, 800, 3500) &&
    RATING_SOURCES.has(turn.problemRatingSource) &&
    (turn.problemRating !== null || turn.problemRatingSource === 'unknown') &&
    typeof turn.hasRichAnswer === 'boolean' &&
    turn.hasAnswer === (turn.hasRichAnswer || turn.answerLengthBucket !== '0') &&
    LENGTH_BUCKETS.has(turn.questionLengthBucket) && LENGTH_BUCKETS.has(turn.answerLengthBucket);
}

function validModelTelemetry(turn) {
  return MODEL_COUNTER_FIELDS.every((key) => turn[key] === null || integerInRange(turn[key], 0, MAX_MODEL_COUNT)) &&
    (turn.modelFailureCategory === null || isFailureCategory(turn.modelFailureCategory)) &&
    (turn.failureCategory === null || (turn.outcome === 'failed' && isFailureCategory(turn.failureCategory)));
}

function isExampleText(question, answer) {
  return typeof question === 'string' && typeof answer === 'string' &&
    question.length <= MAX_EXCERPT_LENGTH && answer.length <= MAX_EXCERPT_LENGTH &&
    Boolean(question.trim() || answer.trim()) &&
    question === cleanResearchExcerpt(question) && answer === cleanResearchExcerpt(answer);
}

function validateSubmission(value) {
  const version = value?.schemaVersion;
  const submissionFields = ['schemaVersion', 'campaign', 'submissionId', 'turns'];
  const hasExample = version === SUBMISSION_VERSION && Object.hasOwn(value, 'example');
  if (hasExample) submissionFields.push('example');
  if (!exactFields(value, submissionFields) ||
    (version !== 1 && version !== SUBMISSION_VERSION) || !isCampaign(value.campaign) ||
    !isSubmissionId(value.submissionId) || !Array.isArray(value.turns) ||
    !integerInRange(value.turns.length, 1, MAX_TURNS)) return null;

  // Keep each protocol version's canonical field order, including for replays of persisted batches.
  const fields = version === 1 ? TURN_FIELDS_V1 : TURN_FIELDS;
  const turns = [];
  for (const turn of value.turns) {
    if (!validTurn(turn, fields) || (version !== 1 && !validModelTelemetry(turn))) return null;
    turns.push(Object.fromEntries(fields.map((key) => [key, turn[key]])));
  }

  const submission = {
    schemaVersion: version,
    campaign: value.campaign,
    submissionId: value.submissionId,
    turns
  };
  if (hasExample) {
    const example = value.example;
    if (!exactFields(example, ['turnIndex', 'question', 'answer']) ||
      !integerInRange(example.turnIndex, 0, turns.length - 1) || !isExampleText(example.question, example.answer)) return null;
    const { turnIndex, question, answer } = example;
    submission.example = { turnIndex, question, answer };
  }
  return submission;
}

module.exports = {
  SUBMISSION_PATH, MAX_SUBMISSION_BYTES, SUBMISSION_VERSION, TURN_FIELDS,
  MODEL_COUNTER_FIELDS, MAX_MODEL_COUNT,
  isCampaign, isToken, isSubmissionId, isFailureCategory, isExampleText, validateSubmission
};
