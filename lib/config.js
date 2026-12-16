'use strict';

const fs = require('fs');
const path = require('path');
const { ROOT, BIN_DIR, PUBLIC_DIR, DATA_DIR, CONFIG_PATH } = require('./paths');

const DEFAULT_CONFIG = {
  downloadDir: path.join(ROOT, 'downloads'),
  proxy: '',
  preferHighQuality: false,   // false = 优先 H.264（兼容性最好）
  mergeContainer: 'mp4',      // mp4 | mkv
  embedMetadata: true,
  writeThumbnail: false,
  embedThumbnail: false,
  writeSubtitles: false,
  subtitleLangs: 'zh-Hans,zh-CN,zh,en',
  cookiesFromBrowser: '',
  concurrency: 2,
  filenameTemplate: '%(title).120B [%(id)s].%(ext)s',
  allowPlaylist: false,
  rateLimit: '',
  potProviderUrl: 'http://127.0.0.1:4416',
  userAgent: '',
  // 默认留空＝交给 yt-dlp 自选（见 docs/技术决策.md 1.1）
  playerClient: ''
};

const ALLOWED_CONTAINERS = new Set(['mp4', 'mkv']);
const ALLOWED_BROWSERS = new Set(['', 'chrome', 'edge', 'firefox', 'brave', 'opera', 'vivaldi']);
const ALLOWED_KEYS = Object.keys(DEFAULT_CONFIG);

const LEGACY_CLIENT_LISTS = [
  ['mweb', 'tv', 'web_safari']
];

let CONFIG = null;

function clientListKey(v) {
  return String(v || '')
    .split(',')
    .map(s => s.trim().toLowerCase())
    .filter(Boolean)
    .sort()
    .join(',');
}

function migrateConfig(c) {
  const key = clientListKey(c.playerClient);
  if (key) {
    const legacy = LEGACY_CLIENT_LISTS.some(list => clientListKey(list.join(',')) === key);
    if (legacy) {
      console.log('[配置] 检测到已知会导致 403 的客户端组合 "' + c.playerClient + '"，已重置为「交给 yt-dlp 自选」');
      c.playerClient = '';
    }
  }
  if (!ALLOWED_CONTAINERS.has(c.mergeContainer)) c.mergeContainer = 'mp4';
  if (!ALLOWED_BROWSERS.has(String(c.cookiesFromBrowser || '').toLowerCase())) {
    c.cookiesFromBrowser = '';
  } else {
    c.cookiesFromBrowser = String(c.cookiesFromBrowser || '').toLowerCase();
  }
  c.concurrency = Math.max(1, Math.min(6, Math.round(Number(c.concurrency) || 2)));
  return c;
}

function isValidUrl(val, allowedProtocols) {
  try {
    const u = new URL(val);
    return allowedProtocols.includes(u.protocol);
  } catch (e) {
    return false;
  }
}

/**
 * 校验并清洗前端提交的配置补丁。
 */
function validateConfigPatch(body) {
  const errors = [];
  const patch = {};
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, errors: ['配置格式无效'], patch: {} };
  }

  for (const k of ALLOWED_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(body, k)) continue;
    const v = body[k];
    switch (k) {
      case 'downloadDir': {
        const s = String(v || '').trim();
        if (!s) errors.push('下载目录不能为空');
        else patch[k] = path.isAbsolute(s) ? path.normalize(s) : path.resolve(ROOT, s);
        break;
      }
      case 'proxy': {
        const s = String(v || '').trim();
        if (s && !isValidUrl(s, ['http:', 'https:', 'socks4:', 'socks5:', 'socks5h:'])) {
          errors.push('代理地址格式无效（支持 http://、https://、socks5://）');
        } else {
          patch[k] = s;
        }
        break;
      }
      case 'potProviderUrl': {
        const s = String(v || '').trim();
        if (s && !isValidUrl(s, ['http:', 'https:'])) {
          errors.push('PO Token 服务地址格式无效');
        } else {
          patch[k] = s;
        }
        break;
      }
      case 'mergeContainer': {
        const s = String(v || '').trim().toLowerCase();
        if (!ALLOWED_CONTAINERS.has(s)) errors.push('封装格式仅支持 mp4 或 mkv');
        else patch[k] = s;
        break;
      }
      case 'cookiesFromBrowser': {
        const s = String(v || '').trim().toLowerCase();
        if (!ALLOWED_BROWSERS.has(s)) errors.push('不支持的浏览器类型');
        else patch[k] = s;
        break;
      }
      case 'concurrency': {
        const n = Number(v);
        if (!Number.isFinite(n)) errors.push('并发数必须是数字');
        else patch[k] = Math.max(1, Math.min(6, Math.round(n)));
        break;
      }
      case 'rateLimit': {
        const s = String(v || '').trim();
        if (s && !/^\d+(?:\.\d+)?[KMGT]?$/i.test(s)) {
          errors.push('限速格式无效（例如 5M、800K，留空为不限速）');
        } else {
          patch[k] = s;
        }
        break;
      }
      case 'filenameTemplate': {
        const s = String(v || '').trim();
        if (!s) errors.push('文件名模板不能为空');
        else patch[k] = s;
        break;
      }
      case 'preferHighQuality':
      case 'embedMetadata':
      case 'writeThumbnail':
      case 'embedThumbnail':
      case 'writeSubtitles':
      case 'allowPlaylist':
        patch[k] = !!v;
        break;
      case 'subtitleLangs':
      case 'userAgent':
      case 'playerClient':
        patch[k] = String(v || '').trim();
        break;
      default:
        patch[k] = v;
    }
  }

  return { ok: errors.length === 0, errors, patch };
}

function loadConfig() {
  if (CONFIG) return CONFIG;
  let existed = false;
  try {
    existed = fs.existsSync(CONFIG_PATH);
    const raw = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    CONFIG = migrateConfig(Object.assign({}, DEFAULT_CONFIG, raw));
  } catch (e) {
    CONFIG = Object.assign({}, DEFAULT_CONFIG);
    if (!existed) saveConfig();
  }
  return CONFIG;
}

function saveConfig() {
  if (!CONFIG) loadConfig();
  const payload = JSON.stringify(CONFIG, null, 2);
  const tmpPath = CONFIG_PATH + '.tmp';
  try {
    fs.writeFileSync(tmpPath, payload, 'utf8');
    fs.renameSync(tmpPath, CONFIG_PATH);
    return true;
  } catch (e) {
    try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch (e2) {}
    try {
      fs.writeFileSync(CONFIG_PATH, payload, 'utf8');
      return true;
    } catch (e3) {
      return false;
    }
  }
}

function ensureDirs() {
  const c = loadConfig();
  for (const d of [BIN_DIR, PUBLIC_DIR, DATA_DIR, c.downloadDir]) {
    try { fs.mkdirSync(d, { recursive: true }); } catch (e) {}
  }
}

module.exports = {
  DEFAULT_CONFIG,
  ALLOWED_KEYS,
  loadConfig,
  saveConfig,
  ensureDirs,
  migrateConfig,
  validateConfigPatch
};
