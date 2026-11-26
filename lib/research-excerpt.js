'use strict';

const MAX_EXCERPT_LENGTH = 1200;
const HIDDEN = '[已隐藏]';
const CODE_HIDDEN = '[代码已省略]';

function scrubResearchMaterial(value, sensitiveValues = [], preserveSource = false) {
  if (typeof value !== 'string') return '';
  let text = value;
  for (const value of sensitiveValues) {
    if (typeof value === 'string' && value.length >= 3) {
      const escaped = value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      if (preserveSource && value.length < 8) {
        text = text.replace(new RegExp('(["\'])' + escaped + '\\1', 'gi'), '$1' + HIDDEN + '$1');
      } else {
        text = text.replace(new RegExp(escaped, 'gi'), HIDDEN);
      }
    }
  }
  text = text
    .replace(/\b[\w.%+-]+@[\w.-]+\.[a-z]{2,}\b/gi, HIDDEN)
    .replace(/(?:\b[A-Z]:[\\/]|\\\\[^\s\\]+\\|\/(?:Users|home|tmp|var|mnt)\/)[^\s<>"'`]+/gi, HIDDEN)
    .replace(/\b(?:sk-[a-z0-9_-]{12,}|gh[pousr]_[a-z0-9_]{12,}|github_pat_[a-z0-9_]{12,}|AIza[a-z0-9_-]{20,})\b/gi, HIDDEN)
    .replace(/\bBearer[ \t]+[a-z0-9._~+/-]+=*/gi, 'Bearer ' + HIDDEN);
  // Programs may use ordinary variables called token, handle, or password. Keep those expressions runnable.
  const labelled = preserveSource
    ? /(\b(?:api[ _-]?key|authorization|cookie|password|access[ _-]?token|secret)\s*[:=]\s*)(["'])(?!\[已隐藏\])[a-z0-9._~+/-]{12,}\2/gi
    : /((?:api[ _-]?key|authorization|cookie|password|token|账号|用户名|学号|姓名|QQ|微信|邮箱|手机号|handle)\s*[:：=]\s*)(["']?)(?!\[已隐藏\])[^\s"'，。；,;\]]+\2/gi;
  return text.replace(labelled, '$1$2' + HIDDEN + '$2');
}

function cleanResearchExcerpt(value, sensitiveValues = [], maxLength = MAX_EXCERPT_LENGTH) {
  if (typeof value !== 'string') return '';
  let text = value.replace(/\r\n?/g, '\n')
    .replace(/(^|\n)[ \t]*(?:```+|~~~+)[^\n]*\n[\s\S]*?(?:\n[ \t]*(?:```+|~~~+)[^\n]*(?=\n|$)|$)/g, '$1' + CODE_HIDDEN)
    .replace(/<(?:script|style|pre|code)\b[^>]*>[\s\S]*?<\/(?:script|style|pre|code)\s*>/gi, CODE_HIDDEN)
    .replace(/<!--[^]*?(?:-->|$)|<\/?[a-z][^<>\n]*>/gi, '')
    .replace(/^\s*(?:#\s*include|using namespace\b|import\s+\S+|from\s+\S+\s+import\b|(?:int|void|auto)\s+main\s*\().*$/gm, CODE_HIDDEN)
    .replace(/\b(?:https?:\/\/|www\.)[^\s<>\])]+/gi, HIDDEN);
  text = scrubResearchMaterial(text, sensitiveValues)
    .replace(/(?<![\w.])(?:\d{1,3}\.){3}\d{1,3}(?![\w.])/g, HIDDEN)
    .replace(/(?<!\d)\+?\d(?:[ -]?\d){6,}(?!\d)/g, HIDDEN)
    .replace(/[^\S\n\t ]|[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, '')
    .trim();
  if (text.length <= maxLength) return text;
  // 先留省略号位，再用码点边界避免把代理对拆开。
  return text.slice(0, maxLength - 1).replace(/[\ud800-\udbff]$/, '').trimEnd() + '…';
}

module.exports = { MAX_EXCERPT_LENGTH, cleanResearchExcerpt, scrubResearchMaterial };
