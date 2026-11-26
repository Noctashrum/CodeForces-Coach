'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { SUBMISSION_PATH, MAX_SUBMISSION_BYTES, isCampaign, isToken, validateSubmission } = require('./research-submission');

const CAMPAIGN_FILE = 'cfcoach-research-campaign.json';
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

function readDestination(root, env = process.env) {
  const fromEnv = {
    collectorUrl: env.CFCOACH_RESEARCH_COLLECTOR_URL,
    campaign: env.CFCOACH_RESEARCH_CAMPAIGN,
    campaignToken: env.CFCOACH_RESEARCH_CAMPAIGN_TOKEN
  };
  let config = fromEnv;
  if (Object.values(fromEnv).every((value) => value === undefined)) {
    try {
      config = JSON.parse(fs.readFileSync(path.join(root, CAMPAIGN_FILE), 'utf8').replace(/^\uFEFF/, ''));
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  }
  if (!config || typeof config.collectorUrl !== 'string' || !isCampaign(config.campaign) || !isToken(config.campaignToken)) {
    throw new Error('Invalid research campaign settings');
  }
  const base = new URL(config.collectorUrl);
  const secure = base.protocol === 'https:' || (base.protocol === 'http:' && LOCAL_HOSTS.has(base.hostname));
  if (!secure || base.username || base.password || base.pathname !== '/' || base.search || base.hash) {
    throw new Error('Research collector must be an HTTPS origin');
  }
  return {
    recipient: base.origin,
    url: new URL(SUBMISSION_PATH, base).href,
    campaign: config.campaign,
    campaignToken: config.campaignToken
  };
}

class ResearchUploadError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function readReceipt(response) {
  let bytes = 0;
  const parts = [];
  for await (const part of response.body || []) {
    bytes += part.byteLength;
    if (bytes > 4096) throw new Error('Research receipt is too large');
    parts.push(part);
  }
  return JSON.parse(Buffer.concat(parts).toString('utf8'));
}

function createResearchUpload(store, destination) {
  const target = destination && JSON.stringify([destination.url, destination.campaign]);
  let inFlight = false;

  function status() {
    return {
      available: !!destination,
      recordCount: target ? store.submissionCount(target) : 0,
      recipient: destination?.recipient ?? null,
      campaign: destination?.campaign ?? null
    };
  }

  async function submit(recordCount) {
    if (!destination) throw new ResearchUploadError(503, '尚未配置研究数据接收服务');
    if (inFlight) throw new ResearchUploadError(409, '已有研究数据正在提交');
    if (store.submissionCount(target) !== recordCount) {
      throw new ResearchUploadError(409, '待提交记录已变化，请确认新的范围后提交');
    }
    const pending = store.prepareSubmission(target, destination.campaign);
    if (!pending || pending.turns.length !== recordCount) {
      throw new ResearchUploadError(409, '待提交记录已变化，请确认新的范围后提交');
    }
    const snapshot = validateSubmission(pending);
    if (!snapshot || snapshot.campaign !== destination.campaign) {
      throw new ResearchUploadError(500, '本机待提交记录无法校验');
    }
    const body = JSON.stringify(snapshot);
    if (Buffer.byteLength(body) > MAX_SUBMISSION_BYTES) {
      throw new ResearchUploadError(413, '待提交研究数据超出接收限制');
    }
    inFlight = true;
    try {
      let result;
      try {
        const response = await fetch(destination.url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: 'Bearer ' + destination.campaignToken
          },
          body,
          redirect: 'error',
          signal: AbortSignal.timeout(12000)
        });
        if (response.status !== 200 && response.status !== 201) {
          if (response.body) await response.body.cancel();
          throw new Error('Research collector rejected the submission');
        }
        result = await readReceipt(response);
        if (!result || result.receipt !== snapshot.submissionId || result.recordCount !== snapshot.turns.length) {
          throw new Error('Invalid research receipt');
        }
      } catch {
        throw new ResearchUploadError(502, '未收到有效的提交回执，可重试同一批记录');
      }
      store.completeSubmission(target, result.receipt);
      return { receipt: result.receipt, recordCount: result.recordCount, remainingCount: status().recordCount };
    } finally {
      inFlight = false;
    }
  }

  return { status, submit };
}

module.exports = { createResearchUpload, readDestination, ResearchUploadError };
