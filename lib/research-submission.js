'use strict';

const SUBMISSION_PATH = '/v1/research/submissions';
const MAX_SUBMISSION_BYTES = 512 * 1024;
const SUBMISSION_VERSION = 1;
const MAX_TURNS = 500;
const MAX_DURATION_MS = 86_400_000;

const TURN_FIELDS = Object.freeze([
  'mode', 'outcome', 'failureCount', 'failedToolCalls', 'durationMs', 'firstResponseMs',
  'problemRating', 'problemRatingSource', 'hasAnswer', 'hasRichAnswer',
  'questionLengthBucket', 'answerLengthBucket'
]);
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

function validTurn(turn) {
  return exactFields(turn, TURN_FIELDS) &&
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

function validateSubmission(value) {
  if (!exactFields(value, ['schemaVersion', 'campaign', 'submissionId', 'turns']) ||
    value.schemaVersion !== SUBMISSION_VERSION || !isCampaign(value.campaign) ||
    !isSubmissionId(value.submissionId) || !Array.isArray(value.turns) ||
    !integerInRange(value.turns.length, 1, MAX_TURNS)) return null;

  const turns = [];
  for (const turn of value.turns) {
    if (!validTurn(turn)) return null;
    turns.push(Object.fromEntries(TURN_FIELDS.map((key) => [key, turn[key]])));
  }

  return {
    schemaVersion: SUBMISSION_VERSION,
    campaign: value.campaign,
    submissionId: value.submissionId,
    turns
  };
}

module.exports = {
  SUBMISSION_PATH, MAX_SUBMISSION_BYTES, TURN_FIELDS,
  isCampaign, isToken, isSubmissionId, validateSubmission
};
