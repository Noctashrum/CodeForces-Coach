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
const { readResearchPackage, MAX_RESEARCH_ZIP_BYTES } = require('../lib/research-package');
const { cleanResearchExcerpt } = require('../lib/research-excerpt');

const EXPORT_PATH = '/v1/research/export.csv';
const PACKAGE_PATH = '/v1/research/package.zip';
const ZIP_LOCAL_HEADER = 0x04034b50;
const STORED_EXTENSION = '.submission';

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

function readBody(req, limit, reserve) {
  const declaredSize = Number(req.headers['content-length']);
  if (declaredSize > limit) {
    throw new RequestError(413, 'Submission too large');
  }

  return new Promise((resolve, reject) => {
    const hasDeclaredSize = Number.isSafeInteger(declaredSize) && declaredSize >= 0;
    if (hasDeclaredSize) reserve(declaredSize);
    const buffer = hasDeclaredSize ? Buffer.allocUnsafe(declaredSize) : null;
    const chunks = [];
    let length = 0;
    let stopped = false;
    req.on('data', (chunk) => {
      if (stopped) return;
      try {
        const end = length + chunk.length;
        if (end > limit || (buffer && end > buffer.length)) throw new RequestError(413, 'Submission too large');
        if (buffer) chunk.copy(buffer, length);
        else {
          reserve(chunk.length * 2); // Chunks and their concatenated buffer can overlap in memory.
          chunks.push(chunk);
        }
        length = end;
      } catch (error) {
        stopped = true;
        req.pause();
        reject(error);
      }
    });
    req.once('end', () => {
      if (stopped) return;
      if (buffer && length !== buffer.length) reject(new RequestError(400, 'Incomplete request'));
      else resolve(buffer || Buffer.concat(chunks, length));
    });
    req.once('error', reject);
    req.once('aborted', () => reject(new RequestError(400, 'Incomplete request')));
  });
}

function isZip(bytes) {
  return bytes.length >= 4 && bytes.readUInt32LE(0) === ZIP_LOCAL_HEADER;
}

function decodeSubmission(bytes, zip) {
  try {
    if (zip) return isZip(bytes) ? readResearchPackage(bytes) : null;
    if (bytes.length <= MAX_SUBMISSION_BYTES) return validateSubmission(JSON.parse(bytes.toString('utf8')));
  } catch { /* Keep collector errors free of uploaded content. */ }
  return null;
}

async function syncDirectory(dir) {
  if (process.platform === 'win32') return;
  const handle = await fs.open(dir, 'r');
  try { await handle.sync(); }
  finally { await handle.close(); }
}

async function replayStatus(file, payload) {
  let handle;
  try { handle = await fs.open(file, 'r'); }
  catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  try {
    const stat = await handle.stat();
    const mismatch = () => new RequestError(409, 'Submission ID already belongs to different data');
    if (!stat.isFile() || stat.size !== payload.length) throw mismatch();
    const chunk = Buffer.allocUnsafe(Math.min(payload.length, 64 * 1024));
    for (let offset = 0; offset < payload.length;) {
      const { bytesRead } = await handle.read(chunk, 0, Math.min(chunk.length, payload.length - offset), offset);
      if (!bytesRead || !chunk.subarray(0, bytesRead).equals(payload.subarray(offset, offset + bytesRead))) throw mismatch();
      offset += bytesRead;
    }
    return 200;
  } finally {
    await handle.close();
  }
}

async function persist(dir, id, payload) {
  const created = await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  if (created && process.platform !== 'win32') {
    for (let parent = path.dirname(dir); ; parent = path.dirname(parent)) {
      await syncDirectory(parent);
      if (parent === path.dirname(created) || parent === path.dirname(parent)) break;
    }
  }
  const published = path.join(dir, id + STORED_EXTENSION);
  // Old collectors wrote canonical JSON under .json. Check those IDs before publishing new receipts.
  for (const file of [path.join(dir, id + '.json'), published]) {
    const status = await replayStatus(file, payload);
    if (status) {
      await syncDirectory(dir);
      return status;
    }
  }
  const temp = path.join(dir, '.incoming-' + crypto.randomUUID());
  const handle = await fs.open(temp, 'wx', 0o600);
  try {
    try {
      await handle.writeFile(payload);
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
      status = await replayStatus(published, payload);
      if (!status) throw error;
    }
    await syncDirectory(dir);
    return status;
  } finally {
    await fs.rm(temp, { force: true });
  }
}

function csvExcerpt(value) {
  if (!value) return '';
  const leading = value.match(/^[\s\p{Cc}\p{Cf}]*/u)[0];
  const formula = /[\t\r\n]/.test(leading) || /^[=+\-@＝＋－＠]/u.test(value.slice(leading.length));
  return '"' + (formula ? "'" : '') + value.replace(/"/g, '""') + '"';
}

async function* csvRows(dir, campaign, privateValues) {
  yield ['submissionId', ...TURN_FIELDS, 'questionExcerpt', 'answerExcerpt'].join(',') + '\r\n';
  let entries;
  try {
    entries = await fs.opendir(dir);
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  for await (const entry of entries) {
    const extension = path.extname(entry.name);
    if (!entry.isFile() || !['.json', STORED_EXTENSION].includes(extension)) continue;
    const id = entry.name.slice(0, -extension.length);
    if (!isSubmissionId(id)) continue;

    const filename = path.join(dir, entry.name);
    const stat = await fs.stat(filename);
    if (stat.size > MAX_RESEARCH_ZIP_BYTES) throw new Error('Invalid stored research submission');
    const bytes = await fs.readFile(filename);
    const zip = extension === STORED_EXTENSION && isZip(bytes);
    const value = decodeSubmission(bytes, zip);
    if (!value || value.campaign !== campaign || value.submissionId !== id) {
      throw new Error('Invalid stored research submission');
    }
    const materials = new Map(zip
      ? value.materials.map((material) => [material.turnIndex, material])
      : value.example ? [[value.example.turnIndex, value.example]] : []);
    for (const [index, turn] of value.turns.entries()) {
      const example = materials.get(index);
      yield [
        value.submissionId,
        ...TURN_FIELDS.map((key) => turn[key] ?? ''),
        csvExcerpt(zip ? cleanResearchExcerpt(example?.question, privateValues) : example?.question),
        csvExcerpt(zip ? cleanResearchExcerpt(example?.answer, privateValues) : example?.answer)
      ].join(',') + '\r\n';
    }
  }
}

async function sendPackage(res, dir, campaign, receipt) {
  const notFound = () => new RequestError(404, 'Research package not found');
  let handle;
  try { handle = await fs.open(path.join(dir, receipt + STORED_EXTENSION), 'r'); }
  catch (error) {
    if (error.code === 'ENOENT') throw notFound();
    throw error;
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size < 4 || stat.size > MAX_RESEARCH_ZIP_BYTES) throw notFound();
    const header = Buffer.alloc(4);
    const { bytesRead } = await handle.read(header, 0, header.length, 0);
    if (bytesRead !== header.length || !isZip(header)) throw notFound();
    res.writeHead(200, {
      'Content-Type': 'application/zip',
      'Content-Disposition': 'attachment; filename="cfcoach-research-' + campaign + '-' + receipt + '.zip"',
      'Content-Length': stat.size,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff'
    });
    await pipeline(handle.createReadStream({ start: 0 }), res);
  } finally {
    await handle.close();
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
  const requestBufferBudget = 2 * MAX_RESEARCH_ZIP_BYTES;
  let allocatedRequestBytes = 0;

  return http.createServer({
    headersTimeout: 10000,
    requestTimeout: 30000,
    connectionsCheckingInterval: 1000,
    maxHeaderSize: 8192
  }, async (req, res) => {
    let reserved = 0;
    const reserve = (size) => {
      if (allocatedRequestBytes + size > requestBufferBudget) {
        throw new RequestError(503, 'Collector is busy, retry the same submission');
      }
      allocatedRequestBytes += size;
      reserved += size;
    };
    try {
      const url = new URL(req.url, 'http://localhost');
      if (req.method === 'POST' && url.pathname === SUBMISSION_PATH) {
        requireBearer(req, writeAuth);
        const type = (req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
        const encoding = (req.headers['content-encoding'] || 'identity').toLowerCase();
        const zip = type === 'application/zip';
        if ((!zip && type !== 'application/json') || encoding !== 'identity') {
          throw new RequestError(415, 'Expected a JSON or ZIP request');
        }
        const bytes = await readBody(req, zip ? MAX_RESEARCH_ZIP_BYTES : MAX_SUBMISSION_BYTES, reserve);
        const submission = decodeSubmission(bytes, zip);
        if (!submission || submission.campaign !== campaign) {
          throw new RequestError(400, 'Invalid research submission');
        }
        const payload = zip ? bytes : Buffer.from(JSON.stringify(submission), 'utf8');
        const status = await persist(campaignDir(campaign), submission.submissionId, payload);
        sendJson(res, status, { receipt: submission.submissionId, recordCount: submission.turns.length });
        return;
      }

      if (req.method === 'GET' && url.pathname === PACKAGE_PATH) {
        requireBearer(req, readAuth);
        const selected = url.searchParams.get('campaign');
        const receipt = url.searchParams.get('receipt');
        if (!isCampaign(selected) || !isSubmissionId(receipt)) {
          throw new RequestError(400, 'A valid campaign and receipt are required');
        }
        await sendPackage(res, campaignDir(selected), selected, receipt);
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
        await pipeline(Readable.from(csvRows(campaignDir(selected), selected, [campaignToken, adminToken])), res);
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
    } finally {
      allocatedRequestBytes -= reserved;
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
