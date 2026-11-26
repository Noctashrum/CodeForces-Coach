'use strict';

const zlib = require('node:zlib');
const { TextDecoder } = require('node:util');
const { validateSubmission, SUBMISSION_VERSION, MODEL_COUNTER_FIELDS } = require('./research-submission');
const { FAILURE_CATEGORIES } = require('./research-diagnostics');

const PACKAGE_VERSION = 3;
const MAX_RESEARCH_ZIP_BYTES = 64 * 1024 * 1024;
const MAX_UNCOMPRESSED_BYTES = 96 * 1024 * 1024;
const MAX_ENTRY_BYTES = 1024 * 1024;
const MAX_ENTRIES = 4096;
const MAX_QA_LENGTH = 8192;
const SOURCE_NAME = /^(?:sol(?:ution)?|brute|gen(?:erator)?)\.(?:cpp|cc|cxx|py|js)$/;
const CORE_NAMES = new Set(['README.txt', 'manifest.json', 'turns.json', 'summary.json']);
const MATERIAL_NAMES = new Set(['question.txt', 'answer.txt', 'problem.json', 'statement.txt', 'samples.json']);
const PROBLEM_FIELDS = new Set([
  'platform', 'contest', 'problemId', 'title', 'url', 'rating', 'language', 'verification', 'artifactSource'
]);
const DECODER = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const README = `CF Coach 研究包 V${PACKAGE_VERSION}

manifest.json 标识活动与回执。turns.json 包含逐轮数据，summary.json 汇总结果与 p50/p95 响应耗时。
materials/000 对应 turns.json 中从 0 开始的第 0 条记录，其他目录以此类推。
每轮按可用情况保留脱敏问答、题面、样例、题目信息、题解、暴力解和生成器。
题面、样例和程序用于复现。解压后可用 samples.json 的 input 运行程序，并对照 output。
C++ 使用 g++ 的 C++23 模式，Python 或 JavaScript 使用 Python 3 或 Node.js。
若受本机留存上限影响，problem.json 中的 omitted 列出该轮未保留的文件。

failureCount 记录整轮最终失败（0 或 1）。failedToolCalls 统计失败的工具调用。
modelAttempts 是实际模型请求数，modelApiRetries 是接口重发次数，modelRecoveryRetries 是教练补救性重发次数。
modelFailedAttempts 包含最终恢复前的失败。modelFailureCategory 标注最近一次模型请求失败，failureCategory 标注整轮失败。
耗时以毫秒表示，按 100 毫秒取整。旧记录中未测量的项目为 null，汇总的 knownRounds 表示测量覆盖数。
`;

function invalid() { throw new Error('Invalid research package'); }

function roundFile(name) {
  const match = /^materials\/(\d{3})\/([a-z.]+)$/.exec(name);
  return match && (MATERIAL_NAMES.has(match[2]) || SOURCE_NAME.test(match[2])) ? match : null;
}

const CRC_TABLE = Array.from({ length: 256 }, (_, value) => {
  for (let i = 0; i < 8; i++) value = (value >>> 1) ^ (value & 1 ? 0xedb88320 : 0);
  return value >>> 0;
});

function crc32(data) {
  let crc = 0xffffffff;
  for (const byte of data) crc = (crc >>> 8) ^ CRC_TABLE[(crc ^ byte) & 255];
  return (crc ^ 0xffffffff) >>> 0;
}

function writeZip(entries) {
  if (entries.length > MAX_ENTRIES) invalid();
  const files = [];
  const directory = [];
  let offset = 0;
  let expanded = 0;
  for (const [file, text] of entries) {
    if (!CORE_NAMES.has(file) && !roundFile(file)) invalid();
    const name = Buffer.from(file, 'ascii');
    const data = Buffer.from(text, 'utf8');
    expanded += data.length;
    if (data.length > MAX_ENTRY_BYTES || expanded > MAX_UNCOMPRESSED_BYTES) invalid();
    const compressed = zlib.deflateRawSync(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(33, 12);
    local.writeUInt32LE(crc32(data), 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    local.copy(central, 6, 4, 28);
    central.writeUInt32LE(offset, 42);
    files.push(local, name, compressed);
    directory.push(central, name);
    offset += local.length + name.length + compressed.length;
  }
  const central = Buffer.concat(directory);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(offset, 16);
  if (offset + central.length + end.length > MAX_RESEARCH_ZIP_BYTES) invalid();
  return Buffer.concat([...files, central, end]);
}

// Read only the archive layout our client emits. ZIP paths never become filesystem paths.
function readZip(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 22 || buffer.length > MAX_RESEARCH_ZIP_BYTES) invalid();
  const end = buffer.length - 22;
  const count = buffer.readUInt16LE(end + 10);
  const start = buffer.readUInt32LE(end + 16);
  if (buffer.readUInt32LE(end) !== 0x06054b50 || buffer.readUInt32LE(end + 4) !== 0 ||
      buffer.readUInt16LE(end + 8) !== count || buffer.readUInt16LE(end + 20) !== 0 ||
      count > MAX_ENTRIES || start + buffer.readUInt32LE(end + 12) !== end) invalid();
  const entries = new Map();
  let centralOffset = start;
  let localOffset = 0;
  let expanded = 0;
  for (let i = 0; i < count; i++) {
    if (centralOffset + 46 > end || localOffset + 30 > start) invalid();
    const central = buffer.subarray(centralOffset, centralOffset + 46);
    const local = buffer.subarray(localOffset, localOffset + 30);
    const nameLen = central.readUInt16LE(28);
    const length = central.readUInt32LE(24);
    const nameOffset = centralOffset + 46;
    const dataOffset = localOffset + 30 + nameLen;
    const dataEnd = dataOffset + central.readUInt32LE(20);
    expanded += length;
    if (central.readUInt32LE(0) !== 0x02014b50 || local.readUInt32LE(0) !== 0x04034b50 ||
        central.readUInt32LE(42) !== localOffset || !local.subarray(4, 28).equals(central.subarray(6, 30)) ||
        local.readUInt16LE(6) !== 0 || local.readUInt16LE(8) !== 8 || local.readUInt16LE(28) !== 0 ||
        central.subarray(30, 42).some(Boolean) || nameOffset + nameLen > end || dataEnd > start ||
        length > MAX_ENTRY_BYTES || expanded > MAX_UNCOMPRESSED_BYTES) invalid();
    const nameBytes = buffer.subarray(nameOffset, nameOffset + nameLen);
    const name = nameBytes.toString('latin1');
    if (!nameBytes.equals(buffer.subarray(localOffset + 30, dataOffset)) || entries.has(name) ||
        (!CORE_NAMES.has(name) && !roundFile(name))) invalid();
    const data = zlib.inflateRawSync(buffer.subarray(dataOffset, dataEnd), { maxOutputLength: Math.max(1, length) });
    if (data.length !== length || crc32(data) !== local.readUInt32LE(14)) invalid();
    entries.set(name, DECODER.decode(data));
    localOffset = dataEnd;
    centralOffset = nameOffset + nameLen;
  }
  if (localOffset !== start || centralOffset !== end) invalid();
  return entries;
}

function summaryOf(turns, materials) {
  const summary = { schemaVersion: PACKAGE_VERSION, recordCount: turns.length, materialCount: materials.length,
    successCount: 0, failedCount: 0, cancelledCount: 0, failureCount: 0, failedToolCalls: 0, answeredCount: 0, richAnswerCount: 0 };
  for (const turn of turns) {
    summary[turn.outcome + 'Count']++;
    summary.failureCount += turn.failureCount;
    summary.failedToolCalls += turn.failedToolCalls;
    summary.answeredCount += Number(turn.hasAnswer);
    summary.richAnswerCount += Number(turn.hasRichAnswer);
  }
  for (const key of ['durationMs', 'firstResponseMs']) {
    const values = turns.map((turn) => turn[key]).filter((value) => value !== null).sort((a, b) => a - b);
    summary[key] = { count: values.length, p50: values[Math.ceil(values.length * 0.5) - 1] ?? null,
      p95: values[Math.ceil(values.length * 0.95) - 1] ?? null };
  }
  for (const key of MODEL_COUNTER_FIELDS) {
    const values = turns.map((turn) => turn[key]).filter((value) => value !== null);
    summary[key] = { knownRounds: values.length, total: values.length ? values.reduce((sum, n) => sum + n, 0) : null };
  }
  for (const key of ['failureCategory', 'modelFailureCategory']) {
    const counts = Object.fromEntries(FAILURE_CATEGORIES.map((category) => [category, 0]));
    let knownRounds = 0;
    for (const turn of turns) {
      if (turn[key] !== null) { counts[turn[key]]++; knownRounds++; }
    }
    summary[key] = { knownRounds, counts };
  }
  return summary;
}

function validateTurns(campaign, submissionId, turns) {
  const validated = validateSubmission({ schemaVersion: SUBMISSION_VERSION, campaign, submissionId, turns });
  if (!validated) invalid();
  return validated.turns;
}

function problemOf(problem, omitted) {
  const value = {};
  for (const [key, item] of Object.entries(problem || {})) {
    if (PROBLEM_FIELDS.has(key) && (item === null || typeof item === 'string' || Number.isFinite(item))) value[key] = item;
  }
  if (Array.isArray(omitted) && omitted.length) {
    value.omitted = omitted.filter((name) => typeof name === 'string' && (MATERIAL_NAMES.has(name) || SOURCE_NAME.test(name)));
  }
  return value;
}

function buildResearchPackage({ campaign, submissionId, turns, materials }) {
  turns = validateTurns(campaign, submissionId, turns);
  const json = (value) => JSON.stringify(value, null, 2) + '\n';
  const entries = [
    ['README.txt', README],
    ['manifest.json', json({ schemaVersion: PACKAGE_VERSION, campaign, submissionId })],
    ['turns.json', json({ schemaVersion: PACKAGE_VERSION, turns })],
    ['summary.json', json(summaryOf(turns, materials))]
  ];
  for (const { turnIndex, question, answer, reproduction } of materials) {
    if (!Number.isInteger(turnIndex) || turnIndex < 0 || turnIndex >= turns.length) invalid();
    const prefix = 'materials/' + String(turnIndex).padStart(3, '0') + '/';
    if (question) entries.push([prefix + 'question.txt', question]);
    if (answer) entries.push([prefix + 'answer.txt', answer]);
    if (reproduction) {
      entries.push([prefix + 'problem.json', json(problemOf(reproduction.problem, reproduction.omitted))]);
      if (reproduction.statement) entries.push([prefix + 'statement.txt', reproduction.statement]);
      if (reproduction.samples.length) entries.push([prefix + 'samples.json', json(reproduction.samples)]);
      for (const [name, source] of Object.entries(reproduction.files)) entries.push([prefix + name, source]);
    }
  }
  return writeZip(entries);
}

function readResearchPackage(buffer) {
  const entries = readZip(buffer);
  const manifest = JSON.parse(entries.get('manifest.json'));
  const turnFile = JSON.parse(entries.get('turns.json'));
  if (manifest?.schemaVersion !== PACKAGE_VERSION || Object.keys(manifest).length !== 3 ||
      turnFile?.schemaVersion !== PACKAGE_VERSION || Object.keys(turnFile).length !== 2 || entries.get('README.txt') !== README) invalid();
  const { campaign, submissionId } = manifest;
  const turns = validateTurns(campaign, submissionId, turnFile.turns);
  const byTurn = new Map();
  for (const [path, content] of entries) {
    if (CORE_NAMES.has(path)) continue;
    const [, index, file] = roundFile(path);
    const turnIndex = Number(index);
    if (turnIndex >= turns.length) invalid();
    if (!byTurn.has(turnIndex)) byTurn.set(turnIndex, { turnIndex });
    const material = byTurn.get(turnIndex);
    if (file === 'question.txt' || file === 'answer.txt') {
      if (content.length > MAX_QA_LENGTH) invalid();
      material[file.slice(0, -4)] = content;
      continue;
    }
    const repro = material.reproduction ??= { problem: {}, statement: '', samples: [], files: {}, omitted: [] };
    if (file === 'problem.json') {
      const problem = JSON.parse(content);
      if (!problem || Array.isArray(problem) || JSON.stringify(problemOf(problem, problem.omitted)) !== JSON.stringify(problem)) invalid();
      const { omitted, ...info } = problem;
      repro.problem = info;
      repro.omitted = omitted || [];
    } else if (file === 'statement.txt') repro.statement = content;
    else if (file === 'samples.json') {
      const samples = JSON.parse(content);
      if (!Array.isArray(samples) || !samples.every((sample) => sample && Object.keys(sample).length === 2 &&
        typeof sample.input === 'string' && (sample.output === null || typeof sample.output === 'string'))) invalid();
      repro.samples = samples;
    } else repro.files[file] = content;
  }
  const materials = [...byTurn.values()].sort((a, b) => a.turnIndex - b.turnIndex);
  if (JSON.stringify(JSON.parse(entries.get('summary.json'))) !== JSON.stringify(summaryOf(turns, materials))) invalid();
  return { campaign, submissionId, turns, materials };
}

module.exports = { PACKAGE_VERSION, MAX_RESEARCH_ZIP_BYTES, buildResearchPackage, readResearchPackage };
