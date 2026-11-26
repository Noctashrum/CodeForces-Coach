'use strict';

const FAILURE_CATEGORIES = Object.freeze([
  'network', 'timeout', 'authentication', 'rate_limited', 'upstream_unavailable',
  'unsupported_options', 'rejected_request', 'invalid_response', 'no_answer',
  'client_disconnected', 'internal', 'unknown'
]);
const failureCategories = new Set(FAILURE_CATEGORIES);

function isFailureCategory(value) { return failureCategories.has(value); }

function modelHttpFailureCategory(status) {
  if (status === 401 || status === 403) return 'authentication';
  if (status === 429) return 'rate_limited';
  if (status === 408 || status === 504) return 'timeout';
  if (status >= 500 && status < 600) return 'upstream_unavailable';
  return status >= 400 && status < 500 ? 'rejected_request' : 'invalid_response';
}

function getModelFailureCategory(error, fallback = 'internal') {
  return isFailureCategory(error?.modelFailureCategory) ? error.modelFailureCategory : fallback;
}

function tagModelFailure(error, category) {
  if (error instanceof Error && Object.isExtensible(error)) error.modelFailureCategory = category;
  return error;
}

function emitModelEvent(hook, event) {
  if (typeof hook === 'function') {
    try { hook(event); } catch { /* 研究记录不能中断正常生成。 */ }
  }
}

module.exports = { FAILURE_CATEGORIES, isFailureCategory, modelHttpFailureCategory, getModelFailureCategory, tagModelFailure, emitModelEvent };
