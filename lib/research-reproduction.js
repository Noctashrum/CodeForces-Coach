'use strict';

const workspace = require('./workspace');
const statementLib = require('./statement');

const SOURCE_NAME = /^(?:sol(?:ution)?|brute|gen(?:erator)?)\.(?:cpp|cc|cxx|py|js)$/;
const ATCODER_TASK = /https:\/\/atcoder\.jp\/contests\/([a-z0-9_-]+)\/tasks\/([a-z0-9_-]+)/i;
const MAX_SOURCE_BYTES = 256 * 1024;

function localizedHeadings(text) {
  const titles = { 入力例: 'Sample Input', 出力例: 'Sample Output', 入力: 'Input', 出力: 'Output', 制約: 'Constraints', 解説: 'Note' };
  return text.replace(/\r\n?/g, '\n')
    .replace(/^([ \t]*#{0,6}[ \t]*)(入力例|出力例|入力|出力|制約|解説)([ \t\d０-９:：]*)$/gm,
      (_, prefix, title, suffix) => prefix + titles[title] + suffix.replace(/[０-９]/g, (digit) => digit.normalize('NFKC')));
}

function captureReproduction(conv, question) {
  const meta = conv.problemMeta || {};
  const cf = conv.cfProblem;
  const savedStatement = typeof conv.statementText === 'string' ? conv.statementText.trim() : '';
  const pasted = typeof question === 'string' ? question.trim() : '';
  const link = ATCODER_TASK.exec(savedStatement) || ATCODER_TASK.exec(pasted);
  const mechanicalText = localizedHeadings(pasted);
  const det = !savedStatement && pasted.includes('\n') ? statementLib.looksStandard(mechanicalText, []) : null;
  const hasStructuredText = det && (det.hasInput || det.hasOutput || det.mechanicalSamples.length);
  const hasAtCoderPaste = det && link && pasted.length > link[0].length + 20;
  const statement = savedStatement || (hasStructuredText || hasAtCoderPaste ? pasted : '');
  const knownSamples = Array.isArray(conv.cfProblemSamples) ? conv.cfProblemSamples : [];
  const samples = (knownSamples.length ? knownSamples : statementLib.extractSamples(localizedHeadings(statement)))
    .filter((sample) => sample && typeof sample.input === 'string')
    .map((sample) => ({ input: sample.input, output: typeof sample.output === 'string' ? sample.output : null }));

  const key = workspace.keyFor(conv);
  const workspaceMeta = workspace.loadMeta(key) || {};
  const cached = workspace.listCache(key).filter((file) => SOURCE_NAME.test(file.name));
  const useVerifiedCache = workspaceMeta.verification?.status === 'ok' && cached.length > 0;
  const candidates = useVerifiedCache ? cached : workspace.listFiles(key);
  const readSource = useVerifiedCache ? workspace.readCache : workspace.readFile;
  const files = {};
  for (const { name, size } of candidates) {
    if (SOURCE_NAME.test(name) && size <= MAX_SOURCE_BYTES) files[name] = readSource(key, name);
  }
  if (!cf && !link && !statement && !samples.length && !Object.keys(files).length) return null;

  const problem = {
    platform: cf ? 'codeforces' : link ? 'atcoder' : 'manual',
    contest: cf?.contestId ?? link?.[1] ?? null,
    problemId: cf?.index ?? link?.[2] ?? null,
    title: cf?.title || meta.title || (link?.[2] ?? null),
    url: cf?.contestId && cf?.index
      ? 'https://codeforces.com/contest/' + encodeURIComponent(cf.contestId) + '/problem/' + encodeURIComponent(cf.index)
      : link?.[0] ?? null,
    rating: meta.rating ?? null,
    language: conv.lang || null,
    verification: workspaceMeta.verification?.status || null,
    artifactSource: Object.keys(files).length ? (useVerifiedCache ? 'verified-cache' : 'workspace') : null
  };
  return { problem, statement, samples, files };
}

module.exports = { captureReproduction };
