'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const {
  MODEL_COUNTER_FIELDS, MAX_MODEL_COUNT, isCampaign, isSubmissionId, isFailureCategory
} = require('./research-submission');
const { MAX_RESEARCH_ZIP_BYTES, buildResearchPackage } = require('./research-package');
const MAX_TURNS = 500;
const MAX_REPRODUCTIONS = 100;
const MAX_REPRODUCTION_BYTES = 256 * 1024;
const MAX_TEXT_LENGTH = 8192;
const MAX_RECORD_BYTES = 2 * MAX_TEXT_LENGTH * 6 + 2048;
const MAX_SUBMISSION_STATE_BYTES = 512 * 1024;
const TURN_NAME = /^turn-(\d{12})-[a-f0-9]{8}\.json$/;
const REPRODUCTION_NAME = /^turn-\d{12}-[a-f0-9]{8}\.reproduction\.json$/;
const REPRODUCTION_SOURCE = /^(?:sol(?:ution)?|brute|gen(?:erator)?)\.(?:cpp|cc|cxx|py|js)$/;
const SUBMISSION_NAME = /^submission-[a-f0-9]{64}\.json$/;
const SUBMISSION_ZIP_NAME = /^submission-[a-f0-9]{64}\.zip$/;
const TEMP_NAME = /^(?:(?:turn-\d{12}-[a-f0-9]{8}(?:\.reproduction)?|consent)\.json|submission-[a-f0-9]{64}\.(?:json|zip))\.tmp-[a-f0-9]{8}$/;
const MODES = new Set(['send', 'edit', 'regenerate', 'continue']);
const OUTCOMES = new Set(['success', 'failed', 'cancelled']);
const RATING_SOURCES = new Set(['official', 'estimated']);

function atomicWrite(file, value) {
  const temp = file + '.tmp-' + crypto.randomBytes(4).toString('hex');
  const fd = fs.openSync(temp, 'wx', 0o600);
  try {
    try {
      fs.writeFileSync(fd, Buffer.isBuffer(value) ? value : JSON.stringify(value), 'utf8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

function readRecord(file, missing = null, maxBytes = MAX_RECORD_BYTES) {
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > maxBytes) return null;
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    return value && typeof value === 'object' ? value : null;
  } catch (error) {
    if (error.code === 'ENOENT') return missing;
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}

function boundedInt(value, min, max) {
  if (!Number.isFinite(value) || value < min) return null;
  return Math.min(Math.round(value), max);
}

function telemetry(fields) {
  const durationMs = boundedInt(fields.durationMs, 0, 86_400_000);
  const firstResponseMs = boundedInt(fields.firstResponseMs, 0, durationMs ?? 86_400_000);
  const rating = typeof fields.problemRating === 'string' && /^\d{3,4}$/.test(fields.problemRating)
    ? Number(fields.problemRating) : fields.problemRating;
  const problemRating = Number.isFinite(rating) && rating <= 3500 ? boundedInt(rating, 800, 3500) : null;
  return {
    mode: MODES.has(fields.mode) ? fields.mode : 'unknown',
    outcome: fields.outcome,
    failureCount: Math.max(fields.outcome === 'failed' ? 1 : 0, boundedInt(fields.failureCount, 0, 100) ?? 0),
    failedToolCalls: boundedInt(fields.failedToolCalls, 0, 100) ?? 0,
    durationMs,
    firstResponseMs,
    problemRating,
    problemRatingSource: problemRating != null && RATING_SOURCES.has(fields.problemRatingSource)
      ? fields.problemRatingSource : 'unknown',
    hasRichAnswer: fields.hasRichAnswer === true
  };
}

function modelTelemetry(fields) {
  return {
    ...Object.fromEntries(MODEL_COUNTER_FIELDS.map((key) => [key, boundedInt(fields[key], 0, MAX_MODEL_COUNT)])),
    modelFailureCategory: isFailureCategory(fields.modelFailureCategory) ? fields.modelFailureCategory : null,
    failureCategory: fields.outcome === 'failed' && isFailureCategory(fields.failureCategory) ? fields.failureCategory : null
  };
}

function localText(value) {
  const text = typeof value === 'string' ? value : '';
  return { text: text.slice(0, MAX_TEXT_LENGTH), length: Math.min(text.length, MAX_TEXT_LENGTH) };
}

const LENGTH_BUCKETS = [
  [0, '0'], [99, '1-99'], [499, '100-499'], [999, '500-999'],
  [1999, '1000-1999'], [3999, '2000-3999'], [7999, '4000-7999'], [MAX_TEXT_LENGTH, '8000+']
];

function lengthBucket(length) {
  const size = boundedInt(length, 0, MAX_TEXT_LENGTH) ?? 0;
  return LENGTH_BUCKETS.find(([max]) => size <= max)[1];
}

function anonymize(record) {
  const data = telemetry(record);
  // Build the export from a fixed set of typed fields, never from a copy of the local row.
  return {
    mode: data.mode,
    outcome: data.outcome,
    failureCount: data.failureCount,
    failedToolCalls: data.failedToolCalls,
    durationMs: data.durationMs == null ? null : Math.round(data.durationMs / 100) * 100,
    firstResponseMs: data.firstResponseMs == null ? null : Math.round(data.firstResponseMs / 100) * 100,
    problemRating: data.problemRating == null ? null : Math.round(data.problemRating / 100) * 100,
    problemRatingSource: data.problemRatingSource,
    hasAnswer: data.hasRichAnswer || (boundedInt(record.answerLength, 0, MAX_TEXT_LENGTH) ?? 0) > 0,
    hasRichAnswer: data.hasRichAnswer,
    questionLengthBucket: lengthBucket(record.questionLength),
    answerLengthBucket: lengthBucket(record.answerLength),
    ...modelTelemetry(record)
  };
}

function validTurnFiles(files) {
  return Array.isArray(files) && files.length <= MAX_TURNS && new Set(files).size === files.length &&
    files.every((file) => typeof file === 'string' && TURN_NAME.test(file));
}

function readSubmission(file) {
  const empty = { sharedFiles: [], pending: null };
  const state = readRecord(file, empty, MAX_SUBMISSION_STATE_BYTES);
  if (!state || !validTurnFiles(state.sharedFiles)) throw new Error('Invalid research submission state');
  if (state.pending !== null) {
    const pending = state.pending;
    if (!pending || !isCampaign(pending.campaign) || !isSubmissionId(pending.submissionId) ||
      typeof pending.zipHash !== 'string' || !/^[a-f0-9]{64}$/.test(pending.zipHash) ||
      !validTurnFiles(pending.files) || !pending.files.length) {
      throw new Error('Invalid pending research submission');
    }
  }
  return state;
}

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function submissionZipFile(stateFile) {
  return stateFile.slice(0, -'.json'.length) + '.zip';
}

function readSubmissionZip(file, expectedHash) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.size === 0 || stat.size > MAX_RESEARCH_ZIP_BYTES) {
    throw new Error('Invalid pending research ZIP');
  }
  const zip = fs.readFileSync(file);
  if (zip.length !== stat.size || sha256(zip) !== expectedHash) throw new Error('Invalid pending research ZIP');
  return zip;
}

function reproductionName(turnName) {
  return turnName.slice(0, -'.json'.length) + '.reproduction.json';
}

function reproductionSources(files) {
  if (!files || typeof files !== 'object') return [];
  // Keep the solution first when the artifacts compete for the byte budget.
  return Object.entries(files)
    .filter(([name, source]) => REPRODUCTION_SOURCE.test(name) && typeof source === 'string' && source.trim())
    .sort(([a], [b]) => Number(b.startsWith('sol')) - Number(a.startsWith('sol')));
}

const REPRODUCTION_CONTENT = { problem: 'problem.json', statement: 'statement.txt', samples: 'samples.json' };
const PROBLEM_FIELDS = [
  'platform', 'contest', 'problemId', 'title', 'url', 'rating', 'language', 'verification', 'artifactSource'
];

function reproductionRecord(value) {
  if (!value || typeof value !== 'object') return null;
  const problem = value.problem && typeof value.problem === 'object' && !Array.isArray(value.problem) ? value.problem : {};
  const statement = typeof value.statement === 'string' ? value.statement : '';
  const samples = Array.isArray(value.samples) ? value.samples : [];
  const content = { problem, statement, samples };
  const record = { problem: {}, statement: '', samples: [], files: {}, omitted: [] };
  // Reserve space for every possible omission name so all retained artifacts can remain whole.
  const fits = () => Buffer.byteLength(JSON.stringify(record), 'utf8') <= MAX_REPRODUCTION_BYTES - 1024;
  for (const [key, filename] of Object.entries(REPRODUCTION_CONTENT)) {
    const empty = record[key];
    record[key] = content[key];
    if (!fits()) {
      record[key] = empty;
      record.omitted.push(filename);
    }
  }
  for (const [name, source] of reproductionSources(value.files)) {
    record.files[name] = source;
    if (!fits()) {
      delete record.files[name];
      record.omitted.push(name);
    }
  }
  const hasContent = Object.keys(record.problem).length || record.statement.trim() || record.samples.length ||
    Object.keys(record.files).length;
  return hasContent ? record : null;
}

function sanitizeText(sanitize, value, kind) {
  if (typeof value !== 'string' || !value) return '';
  const text = sanitize(value, kind);
  if (typeof text !== 'string') throw new TypeError('Invalid research text from sanitizer');
  return text;
}

function sanitizeReproduction(value, sanitize) {
  if (!value || !value.problem || typeof value.statement !== 'string' || !Array.isArray(value.samples) || !value.files) {
    return undefined;
  }
  const problem = {};
  for (const key of PROBLEM_FIELDS) {
    if (!Object.hasOwn(value.problem, key)) continue;
    const raw = value.problem[key];
    if (raw === null || Number.isFinite(raw)) problem[key] = raw;
    else if (typeof raw === 'string') problem[key] = sanitizeText(sanitize, raw, 'material');
  }
  const samples = value.samples.filter((sample) => sample && typeof sample.input === 'string').map((sample) => ({
    input: sanitizeText(sanitize, sample.input, 'material'),
    output: typeof sample.output === 'string' ? sanitizeText(sanitize, sample.output, 'material') : null
  }));
  const files = Object.fromEntries(reproductionSources(value.files).map(([name, source]) => [
    name, sanitizeText(sanitize, source, 'source')
  ]));
  const omitted = Array.isArray(value.omitted) ? value.omitted.filter((name) => typeof name === 'string' &&
    (Object.values(REPRODUCTION_CONTENT).includes(name) || REPRODUCTION_SOURCE.test(name))) : [];
  return { problem, statement: sanitizeText(sanitize, value.statement, 'material'), samples, files, omitted };
}

function createResearchStore(dataDir) {
  const dir = path.join(dataDir, 'research-data');
  const consentFile = path.join(dir, 'consent.json');
  const defaultConsent = { enabled: true, token: crypto.randomBytes(16).toString('hex') };

  function consentToken(value) {
    return value && value.enabled === true && typeof value.token === 'string' && /^[a-f0-9]{32}$/.test(value.token)
      ? value.token : null;
  }

  function begin() {
    return consentToken(readRecord(consentFile, defaultConsent));
  }

  function readDir() {
    try {
      return fs.readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw error;
    }
  }

  function turnFiles() {
    return readDir().filter((entry) => entry.isFile() && TURN_NAME.test(entry.name)).map((entry) => entry.name).sort();
  }

  function writeConsent(enabled, currentToken = null) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    atomicWrite(consentFile, { enabled, token: enabled ? currentToken ?? crypto.randomBytes(16).toString('hex') : null });
  }

  function status() {
    return { enabled: begin() != null, recordCount: Math.min(turnFiles().length, MAX_TURNS) };
  }

  function setEnabled(enabled) {
    if (typeof enabled !== 'boolean') throw new TypeError('enabled must be a boolean');
    const consent = readRecord(consentFile, defaultConsent);
    const currentToken = consentToken(consent);
    if (consent === defaultConsent || consent?.enabled !== enabled || (enabled && currentToken == null)) {
      writeConsent(enabled, currentToken);
    }
    return status();
  }

  function clear() {
    if (begin() != null) writeConsent(true); // Invalidate in-flight rounds before removing their predecessors.
    const names = readDir().map((entry) => entry.name);
    // Keep delivery markers until the corresponding raw files have been removed.
    const turns = names.filter((name) => TURN_NAME.test(name) || REPRODUCTION_NAME.test(name));
    const metadata = names.filter((name) => SUBMISSION_NAME.test(name) || TEMP_NAME.test(name));
    const packages = names.filter((name) => SUBMISSION_ZIP_NAME.test(name));
    for (const name of [...turns, ...metadata, ...packages]) {
      fs.rmSync(path.join(dir, name), { force: true });
    }
    return status();
  }

  function saveReproduction(name, value) {
    // A sidecar is optional. Failure to retain it must not undo the already saved statistics.
    try {
      const snapshot = reproductionRecord(value);
      if (snapshot) atomicWrite(path.join(dir, reproductionName(name)), snapshot);
    } catch { /* Keep the turn even if a snapshot could not be written. */ }
  }

  function pruneReproductions(retainedTurns) {
    try {
      const attached = new Set(retainedTurns.map(reproductionName));
      const sidecars = readDir().filter((entry) => entry.isFile() && REPRODUCTION_NAME.test(entry.name))
        .map((entry) => entry.name).sort();
      const keep = new Set(sidecars.filter((file) => attached.has(file)).slice(-MAX_REPRODUCTIONS));
      for (const file of sidecars) {
        if (!keep.has(file)) fs.rmSync(path.join(dir, file), { force: true });
      }
    } catch { /* Retry pruning on a subsequent write. */ }
  }

  function record(token, fields) {
    if (token == null || token !== begin() || !fields || !OUTCOMES.has(fields.outcome)) return false;
    const question = localText(fields.question);
    const answer = localText(fields.answer);
    const files = turnFiles();
    const last = files[files.length - 1];
    const sequence = last ? Number(TURN_NAME.exec(last)[1]) + 1 : 1;
    const name = `turn-${String(sequence).padStart(12, '0')}-${crypto.randomBytes(4).toString('hex')}.json`;
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    atomicWrite(path.join(dir, name), {
      ...telemetry(fields),
      ...modelTelemetry(fields),
      question: question.text,
      answer: answer.text,
      questionLength: question.length,
      answerLength: answer.length
    });
    const expired = files.slice(0, Math.max(0, files.length + 1 - MAX_TURNS));
    for (const older of expired) {
      fs.rmSync(path.join(dir, older), { force: true });
    }
    if (fields.reproduction) saveReproduction(name, fields.reproduction);
    if (fields.reproduction || expired.length) pruneReproductions([...files.slice(expired.length), name]);
    return true;
  }

  function projectedTurns(files) {
    const rows = [];
    for (const file of files) {
      const value = readTurn(file);
      if (!value) continue;
      const turn = anonymize(value);
      rows.push({ file, turn, record: value, sortKey: JSON.stringify(turn) });
    }
    // Sort projected rows without using local file order or timestamps.
    return rows.sort((a, b) => a.sortKey < b.sortKey ? -1 : a.sortKey > b.sortKey ? 1 : 0);
  }

  function readTurn(file) {
    const value = readRecord(path.join(dir, file));
    return value && OUTCOMES.has(value.outcome) ? value : null;
  }

  function submissionFile(targetKey) {
    if (typeof targetKey !== 'string' || !targetKey) throw new TypeError('Invalid research submission target');
    return path.join(dir, `submission-${sha256(targetKey)}.json`);
  }

  function unsharedFiles(files, state) {
    const shared = new Set(state.sharedFiles);
    return files.filter((file) => !shared.has(file));
  }

  function submissionDetails(targetKey) {
    const state = readSubmission(submissionFile(targetKey));
    if (state.pending) return { recordCount: state.pending.files.length, pending: true };
    const files = unsharedFiles(turnFiles().slice(-MAX_TURNS), state);
    return { recordCount: files.filter(readTurn).length, pending: false };
  }

  function makePackage(campaign, submissionId, rows, sanitize) {
    if (typeof sanitize !== 'function') throw new TypeError('Research package requires a text sanitizer');
    const materials = [];
    for (const [turnIndex, { file, record }] of rows.entries()) {
      const question = sanitizeText(sanitize, record.question, 'qa');
      const answer = sanitizeText(sanitize, record.answer, 'qa');
      const raw = readRecord(path.join(dir, reproductionName(file)), null, MAX_REPRODUCTION_BYTES);
      const reproduction = sanitizeReproduction(raw, sanitize);
      if (question || answer || reproduction) {
        materials.push({ turnIndex, question, answer, ...(reproduction ? { reproduction } : {}) });
      }
    }
    const zip = buildResearchPackage({ campaign, submissionId, turns: rows.map(({ turn }) => turn), materials });
    if (!Buffer.isBuffer(zip) || zip.length === 0 || zip.length > MAX_RESEARCH_ZIP_BYTES) {
      throw new Error('Invalid research ZIP size');
    }
    return zip;
  }

  function preparePackage(targetKey, campaign, sanitize) {
    if (!isCampaign(campaign)) throw new TypeError('Invalid research campaign');
    const file = submissionFile(targetKey);
    const state = readSubmission(file);
    const zipFile = submissionZipFile(file);
    if (state.pending) {
      const { submissionId, files, zipHash } = state.pending;
      if (state.pending.campaign !== campaign) throw new Error('Research submission campaign changed');
      return { submissionId, recordCount: files.length, zip: readSubmissionZip(zipFile, zipHash) };
    }

    const files = turnFiles().slice(-MAX_TURNS);
    const rows = projectedTurns(unsharedFiles(files, state));
    if (!rows.length) return null;
    const submissionId = crypto.randomUUID();
    const zip = makePackage(campaign, submissionId, rows, sanitize);
    const current = new Set(files);
    // Publish the ZIP before its metadata, so a committed batch can always be retried.
    atomicWrite(zipFile, zip);
    atomicWrite(file, {
      sharedFiles: state.sharedFiles.filter((name) => current.has(name)),
      pending: { campaign, submissionId, files: rows.map((row) => row.file), zipHash: sha256(zip) }
    });
    return { submissionId, recordCount: rows.length, zip };
  }

  function completeSubmission(targetKey, submissionId) {
    const file = submissionFile(targetKey);
    const state = readSubmission(file);
    if (!state.pending || state.pending.submissionId !== submissionId) return false;
    const shared = new Set([...state.sharedFiles, ...state.pending.files]);
    const sharedFiles = turnFiles().slice(-MAX_TURNS).filter((name) => shared.has(name));
    if (sharedFiles.length) atomicWrite(file, { sharedFiles, pending: null });
    else fs.rmSync(file, { force: true });
    try { fs.rmSync(submissionZipFile(file), { force: true }); } catch { /* The delivery marker is already committed. */ }
    return true;
  }

  function exportZip(sanitize) {
    const rows = projectedTurns(turnFiles().slice(-MAX_TURNS));
    return makePackage('local-export', crypto.randomUUID(), rows, sanitize);
  }

  return {
    status, setEnabled, clear, begin, record, exportZip, submissionDetails, preparePackage, completeSubmission
  };
}

module.exports = { createResearchStore };
