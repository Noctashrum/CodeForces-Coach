'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { isCampaign, validateSubmission } = require('./research-submission');

const SCHEMA_VERSION = 1;
const MAX_TURNS = 500;
const MAX_TEXT_LENGTH = 8192;
const MAX_RECORD_BYTES = 2 * MAX_TEXT_LENGTH * 6 + 2048;
const MAX_SUBMISSION_STATE_BYTES = 512 * 1024;
const TURN_NAME = /^turn-(\d{12})-[a-f0-9]{8}\.json$/;
const SUBMISSION_NAME = /^submission-[a-f0-9]{64}\.json$/;
const TEMP_NAME = /^(?:turn-\d{12}-[a-f0-9]{8}|submission-[a-f0-9]{64}|consent)\.json\.tmp-[a-f0-9]{8}$/;
const MODES = new Set(['send', 'edit', 'regenerate', 'continue']);
const OUTCOMES = new Set(['success', 'failed', 'cancelled']);
const RATING_SOURCES = new Set(['official', 'estimated']);

function atomicWrite(file, value) {
  const temp = file + '.tmp-' + crypto.randomBytes(4).toString('hex');
  const fd = fs.openSync(temp, 'wx', 0o600);
  try {
    try {
      fs.writeFileSync(fd, JSON.stringify(value), 'utf8');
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
    answerLengthBucket: lengthBucket(record.answerLength)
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
    const payload = validateSubmission(pending?.payload);
    if (!payload || !validTurnFiles(pending.files) || payload.turns.length !== pending.files.length) {
      throw new Error('Invalid pending research submission');
    }
    return { sharedFiles: state.sharedFiles, pending: { files: pending.files, payload } };
  }
  return { sharedFiles: state.sharedFiles, pending: null };
}

function latencySummary(turns, field) {
  const values = turns.map((turn) => turn[field]).filter((value) => value != null).sort((a, b) => a - b);
  return {
    count: values.length,
    p50: values[Math.ceil(values.length * 0.5) - 1] ?? null,
    p95: values[Math.ceil(values.length * 0.95) - 1] ?? null
  };
}

function summarize(turns) {
  const counts = {
    schemaVersion: SCHEMA_VERSION,
    recordCount: turns.length,
    successCount: 0,
    failedCount: 0,
    cancelledCount: 0,
    failureCount: 0,
    failedToolCalls: 0,
    answeredCount: 0,
    richAnswerCount: 0
  };
  for (const turn of turns) {
    counts[turn.outcome + 'Count']++;
    counts.failureCount += turn.failureCount;
    counts.failedToolCalls += turn.failedToolCalls;
    counts.answeredCount += Number(turn.hasAnswer);
    counts.richAnswerCount += Number(turn.hasRichAnswer);
  }
  return {
    ...counts,
    durationMs: latencySummary(turns, 'durationMs'),
    firstResponseMs: latencySummary(turns, 'firstResponseMs')
  };
}

const README = `CF Coach 用户研究数据包（格式版本 ${SCHEMA_VERSION}）

summary.json 包含本压缩包的记录数、各结果的次数、失败次数、工具失败次数、
含回答的记录数及延迟分位数。p50 和 p95 按最近秩法从有测量值的记录计算。
turns.json 每行对象代表一次教练请求，记录按统计字段排序。

mode：send 首次发送，edit 编辑并重发，regenerate 重新生成，continue 继续回答。
outcome：success 已完成，failed 失败，cancelled 用户取消。
failureCount：本次请求的失败次数。failedToolCalls：本次请求中失败的工具调用次数。
durationMs：请求至结束的毫秒数。firstResponseMs：请求至首个回答内容的毫秒数。
延迟四舍五入到 100 毫秒，无法测量时为 null。
problemRating：题目难度分，四舍五入到 100 分，缺失时为 null。
problemRatingSource：official 官方，estimated 估算，unknown 来源未知或缺失。
hasAnswer：有回答正文或富文本回答。hasRichAnswer：有富文本回答。
questionLengthBucket 和 answerLengthBucket：按 UTF-16 代码单元统计的问答长度区间。

此包由用户主动生成，最多取本机最近 500 条已留存记录。
问题、回答、代码、账号、题号、会话标识、时间戳和错误原文均留在压缩包之外。
`;

function crc32(bytes) {
  let checksum = 0xffffffff;
  for (const byte of bytes) {
    checksum ^= byte;
    for (let bit = 0; bit < 8; bit++) checksum = (checksum >>> 1) ^ (checksum & 1 ? 0xedb88320 : 0);
  }
  return (checksum ^ 0xffffffff) >>> 0;
}

function makeZip(entries) {
  const files = [];
  const directory = [];
  let offset = 0;
  const dosDate = 33; // 1980-01-01, identical for all exports.

  for (const [file, content] of entries) {
    const name = Buffer.from(file, 'ascii');
    const data = Buffer.from(content, 'utf8');
    const compressed = zlib.deflateRawSync(data);
    const checksum = crc32(data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    files.push(local, name, compressed);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    local.copy(central, 6, 4, 28); // Version needed, method, date, CRC, sizes and name length.
    central.writeUInt32LE(offset, 42);
    directory.push(central, name);
    offset += local.length + name.length + compressed.length;
  }

  const centralDirectory = Buffer.concat(directory);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralDirectory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...files, centralDirectory, end]);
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
    const turns = names.filter((name) => TURN_NAME.test(name));
    const metadata = names.filter((name) => SUBMISSION_NAME.test(name) || TEMP_NAME.test(name));
    for (const name of [...turns, ...metadata]) {
      fs.rmSync(path.join(dir, name), { force: true });
    }
    return status();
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
      question: question.text,
      answer: answer.text,
      questionLength: question.length,
      answerLength: answer.length
    });
    for (const older of files.slice(0, Math.max(0, files.length + 1 - MAX_TURNS))) {
      fs.rmSync(path.join(dir, older), { force: true });
    }
    return true;
  }

  function projectedTurns(files) {
    const rows = [];
    for (const file of files) {
      const value = readRecord(path.join(dir, file));
      if (!value || !OUTCOMES.has(value.outcome)) continue;
      const turn = anonymize(value);
      rows.push({ file, turn, sortKey: JSON.stringify(turn) });
    }
    // Sort projected rows without using local file order or timestamps.
    return rows.sort((a, b) => a.sortKey < b.sortKey ? -1 : a.sortKey > b.sortKey ? 1 : 0);
  }

  function submissionFile(targetKey) {
    if (typeof targetKey !== 'string' || !targetKey) throw new TypeError('Invalid research submission target');
    const digest = crypto.createHash('sha256').update(targetKey).digest('hex');
    return path.join(dir, `submission-${digest}.json`);
  }

  function unsharedFiles(files, state) {
    const shared = new Set(state.sharedFiles);
    return files.filter((file) => !shared.has(file));
  }

  function submissionCount(targetKey) {
    const state = readSubmission(submissionFile(targetKey));
    if (state.pending) return state.pending.payload.turns.length;
    const files = unsharedFiles(turnFiles().slice(-MAX_TURNS), state);
    return projectedTurns(files).length;
  }

  function prepareSubmission(targetKey, campaign) {
    if (!isCampaign(campaign)) throw new TypeError('Invalid research campaign');
    const file = submissionFile(targetKey);
    const state = readSubmission(file);
    if (state.pending) {
      if (state.pending.payload.campaign !== campaign) throw new Error('Research submission campaign changed');
      return state.pending.payload;
    }

    const files = turnFiles().slice(-MAX_TURNS);
    const rows = projectedTurns(unsharedFiles(files, state));
    if (!rows.length) return null;
    const payload = validateSubmission({
      schemaVersion: SCHEMA_VERSION,
      campaign,
      submissionId: crypto.randomUUID(),
      turns: rows.map(({ turn }) => turn)
    });
    if (!payload) throw new Error('Invalid research submission projection');
    const current = new Set(files);
    atomicWrite(file, {
      sharedFiles: state.sharedFiles.filter((name) => current.has(name)),
      pending: { files: rows.map((row) => row.file), payload }
    });
    return payload;
  }

  function completeSubmission(targetKey, submissionId) {
    const file = submissionFile(targetKey);
    const state = readSubmission(file);
    if (!state.pending || state.pending.payload.submissionId !== submissionId) return false;
    const shared = new Set([...state.sharedFiles, ...state.pending.files]);
    const sharedFiles = turnFiles().slice(-MAX_TURNS).filter((name) => shared.has(name));
    if (sharedFiles.length) atomicWrite(file, { sharedFiles, pending: null });
    else fs.rmSync(file, { force: true });
    return true;
  }

  function exportZip() {
    const turns = projectedTurns(turnFiles().slice(-MAX_TURNS)).map(({ turn }) => turn);
    return makeZip([
      ['README.txt', README],
      ['summary.json', JSON.stringify(summarize(turns), null, 2) + '\n'],
      ['turns.json', JSON.stringify({ schemaVersion: SCHEMA_VERSION, turns }, null, 2) + '\n']
    ]);
  }

  return { status, setEnabled, clear, begin, record, exportZip, submissionCount, prepareSubmission, completeSubmission };
}

module.exports = { createResearchStore };
