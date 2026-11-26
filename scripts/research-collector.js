'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const http = require('node:http');
const path = require('node:path');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const {
  SUBMISSION_PATH, MAX_SUBMISSION_BYTES, TURN_FIELDS,
  isCampaign, isToken, isSubmissionId, validateSubmission
} = require('../lib/research-submission');

const EXPORT_PATH = '/v1/research/export.csv';

class RequestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function sendJson(res, status, body) {
  const bytes = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(bytes),
    'Cache-Control': 'no-store',
    ...(status >= 400 ? { Connection: 'close' } : {})
  });
  res.end(bytes);
}

function digest(token) {
  return crypto.createHash('sha256').update(token).digest();
}

function requireBearer(req, expected) {
  const match = /^Bearer (\S+)$/i.exec(req.headers.authorization || '');
  if (!match || !isToken(match[1]) || !crypto.timingSafeEqual(digest(match[1]), expected)) {
    throw new RequestError(401, 'Unauthorized');
  }
}

function readJson(req) {
  const type = req.headers['content-type'] || '';
  const encoding = req.headers['content-encoding'] || 'identity';
  if (!/^application\/json(?:\s*;|$)/i.test(type) || encoding !== 'identity') {
    throw new RequestError(415, 'Expected an uncompressed JSON request');
  }
  if (Number(req.headers['content-length']) > MAX_SUBMISSION_BYTES) {
    throw new RequestError(413, 'Submission too large');
  }

  return new Promise((resolve, reject) => {
    const chunks = [];
    let length = 0;
    req.on('data', (chunk) => {
      length += chunk.length;
      if (length > MAX_SUBMISSION_BYTES) {
        req.pause();
        reject(new RequestError(413, 'Submission too large'));
      } else {
        chunks.push(chunk);
      }
    });
    req.once('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new RequestError(400, 'Invalid JSON'));
      }
    });
    req.once('error', reject);
    req.once('aborted', () => reject(new RequestError(400, 'Incomplete request')));
  });
}

async function syncDirectory(dir) {
  if (process.platform === 'win32') return;
  const handle = await fs.open(dir, 'r');
  try { await handle.sync(); }
  finally { await handle.close(); }
}

async function persist(dir, submission) {
  const created = await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  if (created && process.platform !== 'win32') {
    for (let parent = path.dirname(dir); ; parent = path.dirname(parent)) {
      await syncDirectory(parent);
      if (parent === path.dirname(created) || parent === path.dirname(parent)) break;
    }
  }
  const published = path.join(dir, submission.submissionId + '.json');
  const temp = path.join(dir, '.incoming-' + crypto.randomUUID());
  const payload = JSON.stringify(submission);
  const handle = await fs.open(temp, 'wx', 0o600);
  try {
    try {
      await handle.writeFile(payload, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }

    let status = 201;
    try {
      // A hard link publishes the fully written file and fails if the ID already exists.
      await fs.link(temp, published);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      if (await fs.readFile(published, 'utf8') !== payload) {
        throw new RequestError(409, 'Submission ID already belongs to different data');
      }
      status = 200;
    }
    await syncDirectory(dir);
    return status;
  } finally {
    await fs.rm(temp, { force: true });
  }
}

async function* csvRows(dir, campaign) {
  yield ['submissionId', ...TURN_FIELDS].join(',') + '\r\n';
  let entries;
  try {
    entries = await fs.opendir(dir);
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  for await (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const id = entry.name.slice(0, -5);
    if (!isSubmissionId(id)) continue;

    const value = validateSubmission(JSON.parse(await fs.readFile(path.join(dir, entry.name), 'utf8')));
    if (!value || value.campaign !== campaign || value.submissionId !== id) {
      throw new Error('Invalid stored research submission');
    }
    for (const turn of value.turns) {
      yield [value.submissionId, ...TURN_FIELDS.map((key) => turn[key])].join(',') + '\r\n';
    }
  }
}

function createCollector({ dataDir, campaign, campaignToken, adminToken }) {
  if (typeof dataDir !== 'string' || !dataDir.trim()) throw new Error('A collector data directory is required');
  if (!isCampaign(campaign)) throw new Error('Invalid research campaign');
  if (!isToken(campaignToken) || !isToken(adminToken) || campaignToken === adminToken) {
    throw new Error('Configure distinct campaign and admin bearer tokens');
  }
  const root = path.resolve(dataDir);
  const campaignDir = (slug) => path.join(root, 'campaign-' + slug);
  const writeAuth = digest(campaignToken);
  const readAuth = digest(adminToken);

  return http.createServer({
    headersTimeout: 10000,
    requestTimeout: 30000,
    maxHeaderSize: 8192
  }, async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      if (req.method === 'POST' && url.pathname === SUBMISSION_PATH) {
        requireBearer(req, writeAuth);
        const submission = validateSubmission(await readJson(req));
        if (!submission || submission.campaign !== campaign) {
          throw new RequestError(400, 'Invalid research submission');
        }
        const status = await persist(campaignDir(campaign), submission);
        sendJson(res, status, { receipt: submission.submissionId, recordCount: submission.turns.length });
        return;
      }

      if (req.method === 'GET' && url.pathname === EXPORT_PATH) {
        requireBearer(req, readAuth);
        const selected = url.searchParams.get('campaign');
        if (!isCampaign(selected)) throw new RequestError(400, 'A valid campaign is required');
        res.writeHead(200, {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': 'attachment; filename="cfcoach-research-' + selected + '.csv"',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff'
        });
        await pipeline(Readable.from(csvRows(campaignDir(selected), selected)), res);
        return;
      }
      throw new RequestError(404, 'Not found');
    } catch (error) {
      if (res.headersSent) res.destroy();
      else if (!res.destroyed) {
        if (error instanceof RequestError && error.status === 401) res.setHeader('WWW-Authenticate', 'Bearer');
        sendJson(res, error instanceof RequestError ? error.status : 500, {
          error: error instanceof RequestError ? error.message : 'Collector request failed'
        });
      }
    }
  });
}

function main(env) {
  const port = Number(env.CFCOACH_RESEARCH_PORT ?? 3211);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid collector port');
  const host = env.CFCOACH_RESEARCH_HOST || '127.0.0.1';
  const server = createCollector({
    dataDir: env.CFCOACH_RESEARCH_DATA_DIR || path.join(__dirname, '..', 'data', 'research-collector'),
    campaign: env.CFCOACH_RESEARCH_CAMPAIGN,
    campaignToken: env.CFCOACH_RESEARCH_CAMPAIGN_TOKEN,
    adminToken: env.CFCOACH_RESEARCH_ADMIN_TOKEN
  });
  server.on('error', (error) => {
    console.error('无法启动研究数据接收服务', error.code || '');
    process.exitCode = 1;
  });
  server.listen(port, host, () => console.log('研究数据接收服务 ' + host + ':' + port));
}

if (require.main === module) {
  try { main(process.env); }
  catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

module.exports = { createCollector };
