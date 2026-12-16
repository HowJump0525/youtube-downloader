'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { ROOT, BIN_DIR, DATA_DIR, HISTORY_PATH, YTDLP, YTDLP_PREFIX } = require('./paths');
const { loadConfig } = require('./config');
const { getAutoProxy, resolveProxy } = require('./network');
const { childEnv } = require('./runner');
const { jsRuntimeArgs, clientArgs, potScriptReady, isPotAvailableCached, potArgs } = require('./env');
const { isBotCheck, friendlyError } = require('./errors');

const MEDIA_EXT = new Set([
  '.mp4', '.mkv', '.webm', '.mov', '.avi', '.flv', '.ts',
  '.mp3', '.m4a', '.opus', '.flac', '.wav', '.aac', '.ogg'
]);
const IMAGE_EXT = new Set(['.jpg', '.jpeg', '.png', '.webp']);
const INTERMEDIATE_RE = /\.f[0-9A-Za-z_+\-]+\.[A-Za-z0-9]+$/;
const MAX_HISTORY = 150;

const tasks = new Map();
const taskOrder = [];
const queue = [];
const sseClients = new Set();
let running = 0;
let saveTimer = null;

function extractVideoId(url) {
  const s = String(url || '');
  const m = s.match(/(?:[?&]v=|youtu\.be\/|\/(?:shorts|live|embed)\/)([A-Za-z0-9_-]{11})/);
  return m ? m[1] : '';
}

function addSseClient(res) {
  sseClients.add(res);
}

function removeSseClient(res) {
  sseClients.delete(res);
}

function broadcast(type, payload) {
  const msg = `data: ${JSON.stringify({ type, payload })}\n\n`;
  for (const res of sseClients) {
    try {
      res.write(msg);
    } catch (e) {
      sseClients.delete(res);
    }
  }
}

function publicTask(t) {
  return {
    id: t.id,
    url: t.url,
    title: t.title,
    uploader: t.uploader,
    thumbnail: t.thumbnail,
    qualityLabel: t.qualityLabel,
    kind: t.kind,
    formatSelector: t.formatSelector,
    wantThumbnail: t.wantThumbnail,
    thumbnailPath: t.thumbnailPath,
    status: t.status,
    stage: t.stage,
    percent: t.percent,
    speed: t.speed,
    eta: t.eta,
    downloaded: t.downloaded,
    total: t.total,
    filepath: t.filepath,
    error: t.error,
    errorHint: t.errorHint || '',
    botRetries: t.botRetries || 0,
    forbiddenRetries: t.forbiddenRetries || 0,
    createdAt: t.createdAt,
    finishedAt: t.finishedAt,
    logTail: t.logs.slice(-40)
  };
}

function serializeTask(t) {
  return {
    id: t.id,
    url: t.url,
    title: t.title,
    uploader: t.uploader,
    thumbnail: t.thumbnail,
    qualityLabel: t.qualityLabel,
    kind: t.kind,
    formatSelector: t.formatSelector,
    wantThumbnail: t.wantThumbnail,
    thumbnailPath: t.thumbnailPath,
    status: t.status,
    stage: t.stage,
    percent: t.percent,
    downloaded: t.downloaded,
    total: t.total,
    filepath: t.filepath,
    error: t.error,
    errorHint: t.errorHint || '',
    createdAt: t.createdAt,
    finishedAt: t.finishedAt,
    logs: t.logs.slice(-60)
  };
}

function saveHistorySync() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const sliceIds = taskOrder.slice(-MAX_HISTORY);
    const items = sliceIds.map(id => tasks.get(id)).filter(Boolean).map(serializeTask);
    const tmp = HISTORY_PATH + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ tasks: items }, null, 2), 'utf8');
    fs.renameSync(tmp, HISTORY_PATH);
  } catch (e) {}
}

function scheduleSave() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    saveHistorySync();
  }, 500);
}

function loadHistory() {
  try {
    if (!fs.existsSync(HISTORY_PATH)) return;
    const raw = JSON.parse(fs.readFileSync(HISTORY_PATH, 'utf8'));
    const items = Array.isArray(raw && raw.tasks) ? raw.tasks : [];
    for (const item of items.slice(-MAX_HISTORY)) {
      if (!item || !item.id || tasks.has(item.id)) continue;
      const unfinished = item.status === 'running' || item.status === 'queued';
      const t = {
        id: String(item.id),
        url: String(item.url || ''),
        title: String(item.title || item.url || ''),
        uploader: String(item.uploader || ''),
        thumbnail: String(item.thumbnail || ''),
        qualityLabel: String(item.qualityLabel || ''),
        kind: item.kind || 'video',
        formatSelector: item.formatSelector || 'bv*+ba/b',
        wantThumbnail: typeof item.wantThumbnail === 'boolean' ? item.wantThumbnail : null,
        thumbnailPath: String(item.thumbnailPath || ''),
        status: unfinished ? 'canceled' : (item.status || 'done'),
        stage: unfinished ? '服务已重启，可点击重试' : String(item.stage || ''),
        percent: Number(item.percent) || 0,
        speed: null,
        eta: null,
        downloaded: Number(item.downloaded) || 0,
        total: Number(item.total) || 0,
        filepath: String(item.filepath || ''),
        error: String(item.error || ''),
        errorHint: String(item.errorHint || ''),
        botRetries: 0,
        forbiddenRetries: 0,
        retries: 0,
        createdAt: Number(item.createdAt) || Date.now(),
        finishedAt: Number(item.finishedAt) || Date.now(),
        proc: null,
        _retryTimer: null,
        _streamIndex: 0,
        canceled: unfinished,
        logs: Array.isArray(item.logs) ? item.logs.slice(-60) : []
      };
      tasks.set(t.id, t);
      taskOrder.push(t.id);
    }
  } catch (e) {}
}

function pushTask(t, force) {
  const now = Date.now();
  if (!force && t._lastPush && now - t._lastPush < 350) return;
  t._lastPush = now;
  broadcast('task-update', publicTask(t));
}

function createTask(opts) {
  const id = crypto.randomBytes(6).toString('hex');
  const t = {
    id,
    url: opts.url,
    title: opts.title || opts.url,
    uploader: opts.uploader || '',
    thumbnail: opts.thumbnail || '',
    qualityLabel: opts.qualityLabel || '',
    kind: opts.kind || 'video',
    formatSelector: opts.formatSelector || 'bv*+ba/b',
    wantThumbnail: typeof opts.wantThumbnail === 'boolean' ? opts.wantThumbnail : null,
    thumbnailPath: '',
    status: 'queued',
    stage: '排队中',
    percent: 0,
    speed: null,
    eta: null,
    downloaded: 0,
    total: 0,
    filepath: '',
    error: '',
    errorHint: '',
    botRetries: 0,
    forbiddenRetries: 0,
    retries: 0,
    createdAt: Date.now(),
    finishedAt: 0,
    proc: null,
    _retryTimer: null,
    _streamIndex: 0,
    canceled: false,
    logs: []
  };
  tasks.set(id, t);
  taskOrder.push(id);
  broadcast('task-add', publicTask(t));
  queue.push(t);
  scheduleSave();
  pump();
  return t;
}

function pump() {
  const c = loadConfig();
  const max = Math.max(1, Math.min(6, Number(c.concurrency) || 2));
  while (running < max && queue.length) {
    const t = queue.shift();
    if (!t || t.canceled || t.status === 'running') continue;
    startTask(t);
  }
}

function parseSize(str) {
  if (!str) return 0;
  const m = String(str).match(/([\d.]+)\s*([KMGT]?)i?B/i);
  if (!m) return 0;
  const n = parseFloat(m[1]);
  const unit = (m[2] || '').toUpperCase();
  const mult = { '': 1, K: 1024, M: 1024 ** 2, G: 1024 ** 3, T: 1024 ** 4 }[unit] || 1;
  return Math.round(n * mult);
}

function handleLine(t, line) {
  if (!line) return;
  const clean = line.replace(/\x1b\[[0-9;]*m/g, '');
  if (clean.trim()) {
    t.logs.push(clean);
    if (t.logs.length > 400) t.logs.splice(0, t.logs.length - 400);
  }

  // 精确捕获 --print after_move:FILEPATH:%(filepath)s
  if (clean.startsWith('FILEPATH:')) {
    const fp = clean.slice('FILEPATH:'.length).trim();
    if (fp) t.filepath = fp;
    return;
  }

  // 1) 结构化进度模板
  if (clean.startsWith('DL:')) {
    const parts = clean.slice(3).split('|');
    const status = parts[0];
    const dl = parseFloat(parts[1]);
    const tot = parseFloat(parts[2]);
    const totEst = parseFloat(parts[3]);
    const spd = parseFloat(parts[4]);
    const eta = parseFloat(parts[5]);
    const total = Number.isFinite(tot) && tot > 0
      ? tot
      : (Number.isFinite(totEst) && totEst > 0 ? totEst : 0);
    if (Number.isFinite(dl) && dl >= 0) t.downloaded = dl;
    if (total > 0) t.total = total;
    if (total > 0 && Number.isFinite(dl)) t.percent = Math.min(99.9, (dl / total) * 100);
    if (Number.isFinite(spd) && spd > 0) t.speed = spd;
    if (Number.isFinite(eta) && eta >= 0) t.eta = eta;
    if (status === 'finished') t.percent = Math.max(t.percent, 99.9);

    if (t._streamIndex >= 2) {
      t.stage = '下载音轨流 (2/2)';
    } else if (t._streamIndex === 1 && String(t.formatSelector || '').includes('AUDIO') && t.kind === 'video') {
      t.stage = '下载视频流 (1/2)';
    } else {
      t.stage = '下载中';
    }
    pushTask(t);
    return;
  }

  // 2) 标准进度行（回退）
  const m = clean.match(/\[download\]\s+([\d.]+)%\s+of\s+~?\s*([\d.]+\s*[KMGT]?i?B)(?:\s+at\s+([\d.]+\s*[KMGT]?i?B\/s|Unknown B\/s))?(?:\s+ETA\s+([\d:]+|Unknown))?/i);
  if (m) {
    t.percent = Math.min(99.9, parseFloat(m[1]));
    t.total = parseSize(m[2]);
    if (m[3] && !/unknown/i.test(m[3])) t.speed = parseSize(m[3]);
    if (m[4] && m[4] !== 'Unknown') {
      const seg = m[4].split(':').map(Number);
      t.eta = seg.length === 3 ? seg[0] * 3600 + seg[1] * 60 + seg[2] : seg[0] * 60 + (seg[1] || 0);
    }
    t.stage = t._streamIndex >= 2 ? '下载音轨流 (2/2)' : '下载中';
    pushTask(t);
    return;
  }

  // 3) 已存在跳过
  if (/has already been downloaded/i.test(clean)) {
    const mm = clean.match(/^\[download\]\s+(.+)\s+has already been downloaded/i);
    if (mm) t.filepath = mm[1];
    t.percent = 100;
    t.stage = '已存在，跳过';
    pushTask(t);
    return;
  }

  // 4) 合并 / 转码 / 后处理阶段
  if (/^\[(Merger|VideoConvertor|ExtractAudio|Fixup[^]]*|EmbedThumbnail|Metadata|SubtitlesConvertor)\]/.test(clean)) {
    t.stage = '合并 / 后处理中…';
    t.speed = null;
    t.eta = null;
    t.percent = Math.max(t.percent, 99);
    const mm = clean.match(/into "(.+)"\s*$/);
    if (mm) t.filepath = mm[1];
    pushTask(t, true);
    return;
  }

  // 5) 目标文件切换（识别分流阶段）
  if (clean.startsWith('[download] Destination:')) {
    const dest = clean.replace('[download] Destination:', '').trim();
    t._streamIndex = (t._streamIndex || 0) + 1;
    t.filepath = dest;
    if (t._streamIndex >= 2) {
      t.stage = '准备下载音轨流 (2/2)';
      pushTask(t, true);
    }
    return;
  }

  // 6) 原始错误（保持干净原文，人话提示由 friendlyError() 提供）
  if (/^ERROR:/.test(clean)) {
    t.error = clean.replace(/^ERROR:\s*/, '');
  }
}

/**
 * 找出本次任务刚产生的成品文件。
 * 优先校验 t.filepath；其次按视频 ID 匹配；最后按时间兜底并排除被其他任务占用的文件。
 */
function findProducedFile(t) {
  if (t.filepath && !INTERMEDIATE_RE.test(t.filepath) && !/\.part$/i.test(t.filepath)) {
    try {
      const st = fs.statSync(t.filepath);
      if (st.isFile() && MEDIA_EXT.has(path.extname(t.filepath).toLowerCase())) {
        return path.normalize(t.filepath);
      }
    } catch (e) {}
  }

  const c = loadConfig();
  let names;
  try { names = fs.readdirSync(c.downloadDir); } catch (e) { return null; }

  const ownedPaths = new Set();
  for (const other of tasks.values()) {
    if (other.id !== t.id && other.filepath) {
      ownedPaths.add(path.normalize(other.filepath).toLowerCase());
    }
  }

  const vid = extractVideoId(t.url);
  const candidates = [];
  for (const name of names) {
    const full = path.normalize(path.join(c.downloadDir, name));
    if (ownedPaths.has(full.toLowerCase())) continue;
    let st;
    try { st = fs.statSync(full); } catch (e) { continue; }
    if (!st.isFile()) continue;
    if (st.mtimeMs < t.createdAt - 120000) continue;
    const ext = path.extname(name).toLowerCase();
    if (!MEDIA_EXT.has(ext)) continue;
    if (INTERMEDIATE_RE.test(name)) continue;
    if (/\.part$/i.test(name)) continue;
    const idMatch = !!(vid && name.includes(`[${vid}]`));
    candidates.push({ full, mtime: st.mtimeMs, idMatch });
  }

  if (!candidates.length) return null;
  candidates.sort((a, b) => Number(b.idMatch) - Number(a.idMatch) || b.mtime - a.mtime);
  return candidates[0].full;
}

function findProducedThumbnail(t) {
  const c = loadConfig();
  let names;
  try { names = fs.readdirSync(c.downloadDir); } catch (e) { return ''; }

  const cand = [];
  for (const name of names) {
    const full = path.join(c.downloadDir, name);
    let st;
    try { st = fs.statSync(full); } catch (e) { continue; }
    if (!st.isFile()) continue;
    if (st.mtimeMs < t.createdAt - 120000) continue;
    if (!IMAGE_EXT.has(path.extname(name).toLowerCase())) continue;
    cand.push({ full, name, mtime: st.mtimeMs });
  }
  if (!cand.length) return '';

  if (t.filepath) {
    const base = path.basename(t.filepath, path.extname(t.filepath));
    const hit = cand.find(x => path.basename(x.name, path.extname(x.name)) === base);
    if (hit) return hit.full;
  }

  const vid = extractVideoId(t.url);
  if (vid) {
    const hitById = cand.find(x => x.name.includes(`[${vid}]`));
    if (hitById) return hitById.full;
  }

  cand.sort((a, b) => b.mtime - a.mtime);
  return cand[0].full;
}

function buildArgs(t) {
  const c = loadConfig();
  const args = [
    '--newline',
    '--no-colors',
    '--progress',
    '--progress-template',
    'download:DL:%(progress.status)s|%(progress.downloaded_bytes)s|%(progress.total_bytes)s|%(progress.total_bytes_estimate)s|%(progress.speed)s|%(progress.eta)s',
    '--ffmpeg-location', BIN_DIR,
    '--paths', c.downloadDir,
    '--output', c.filenameTemplate,
    '--retries', '10',
    '--fragment-retries', '10',
    '--socket-timeout', '20',
    '--no-mtime',
    '--windows-filenames',
    '--no-simulate'
  ];

  args.push(...jsRuntimeArgs());

  if (t.noClientArgs) {
    // 403 重试显式不声明客户端
  } else if (t.clientOverride) {
    args.push('--extractor-args', 'youtube:player_client=' + t.clientOverride);
  } else {
    args.push(...clientArgs());
  }

  if (potScriptReady() || isPotAvailableCached()) args.push(...potArgs());
  if (!c.allowPlaylist) args.push('--no-playlist');

  const useProxy = c.proxy || getAutoProxy();
  if (useProxy) args.push('--proxy', useProxy);
  if (c.userAgent) args.push('--user-agent', c.userAgent);
  if (c.rateLimit) args.push('--limit-rate', c.rateLimit);

  const cookieBrowser = (t.cookieOverride !== undefined) ? t.cookieOverride : c.cookiesFromBrowser;
  if (cookieBrowser) args.push('--cookies-from-browser', cookieBrowser);
  if (c.embedMetadata) args.push('--embed-metadata');

  const wantThumb = (t.wantThumbnail === null || t.wantThumbnail === undefined)
    ? !!c.writeThumbnail
    : !!t.wantThumbnail;
  if (wantThumb) {
    args.push('--write-thumbnail', '--convert-thumbnails', 'jpg');
  }
  if (c.embedThumbnail) {
    if (!wantThumb) args.push('--write-thumbnail', '--convert-thumbnails', 'jpg');
    args.push('--embed-thumbnail');
  }
  if (c.writeSubtitles) {
    args.push(
      '--write-subs', '--write-auto-subs',
      '--sub-langs', c.subtitleLangs || 'zh-Hans,zh-CN,zh,en',
      '--convert-subs', 'srt'
    );
  }

  const sel = String(t.formatSelector || 'bv*+ba/b');
  const heightMatch = sel.match(/HEIGHT:(\d+)/);
  if (heightMatch) {
    const H = heightMatch[1];
    const wantAudio = sel.includes('AUDIO');
    const prefH264 = !c.preferHighQuality;
    const sortParts = [`res:${H}`];
    if (prefH264) sortParts.push('vcodec:h264');
    // 原声优先（lang 必须在 acodec/br 之前，视频用 bv 不用 bv*，详见技术决策 3.3）
    sortParts.push('lang', 'acodec:aac', 'br');

    if (wantAudio) {
      args.push('-f', `bv[height<=${H}]+ba[language_preference>0]/bv[height<=${H}]+ba/b[height<=${H}]`);
    } else {
      args.push('-f', `bv[height<=${H}]/b[height<=${H}]`);
    }
    args.push('-S', sortParts.join(','));
    if (wantAudio) args.push('--merge-output-format', c.mergeContainer === 'mkv' ? 'mkv' : 'mp4');
  } else if (sel === 'AUDIO-MP3' || sel === 'AUDIO-NATIVE') {
    args.push('-f', 'ba[language_preference>0]/ba/b');
    if (sel === 'AUDIO-MP3') args.push('-x', '--audio-format', 'mp3', '--audio-quality', '0');
  } else {
    if (!/^[0-9A-Za-z_\-\+\.\[\]=<>:,\/ ]+$/.test(sel)) {
      args.push('-f', 'bv*+ba/b');
    } else {
      args.push('-f', sel);
      if (sel.includes('+')) args.push('--merge-output-format', c.mergeContainer === 'mkv' ? 'mkv' : 'mp4');
    }
  }

  args.push('--print', 'after_move:FILEPATH:%(filepath)s');
  args.push(t.url);
  return args;
}

function scheduleRetry(t, waitMs, stageText, logLine) {
  t.logs.push(logLine);
  broadcast('task-log', { id: t.id, line: logLine });
  t.status = 'queued';
  t.stage = stageText;
  t.error = '';
  t.errorHint = '';
  t.speed = null;
  t.eta = null;
  pushTask(t, true);
  scheduleSave();

  t._retryTimer = setTimeout(() => {
    t._retryTimer = null;
    if (t.canceled) return;
    queue.unshift(t);
    pump();
  }, waitMs);
  pump();
}

async function startTask(t) {
  running++;
  t.status = 'running';
  t.stage = '启动中';
  t.error = '';
  t.errorHint = '';
  t._streamIndex = 0;
  pushTask(t, true);

  const cfg0 = loadConfig();
  if (!cfg0.proxy && !getAutoProxy()) {
    t.stage = '检查网络';
    pushTask(t, true);
    const net = await resolveProxy().catch(() => null);
    if (net && net.unreachable) {
      running--;
      t.status = 'error';
      t.stage = '失败';
      t.error = '网络无法访问 YouTube：直连被阻断，也没找到可用的本机代理。';
      t.errorHint = friendlyError(t.error) || '请先启动代理软件并确认节点连通，再到「设置 → 网络与风控」点「自动探测」。';
      t.finishedAt = Date.now();
      pushTask(t, true);
      broadcast('task-done', publicTask(t));
      scheduleSave();
      pump();
      return;
    }
  }

  if (t.canceled) {
    running--;
    t.status = 'canceled';
    t.stage = '已取消';
    t.finishedAt = Date.now();
    pushTask(t, true);
    scheduleSave();
    pump();
    return;
  }

  const args = buildArgs(t);
  const cmdLine = '> yt-dlp ' + args.map(a => (/\s/.test(a) ? `"${a}"` : a)).join(' ');
  t.logs.push(cmdLine);
  broadcast('task-log', { id: t.id, line: cmdLine });

  let child;
  try {
    child = spawn(YTDLP, [...YTDLP_PREFIX, ...args], {
      cwd: ROOT,
      windowsHide: true,
      env: childEnv()
    });
  } catch (e) {
    running--;
    t.status = 'error';
    t.stage = '失败';
    t.error = '无法启动 yt-dlp：' + (e && e.message);
    t.finishedAt = Date.now();
    pushTask(t, true);
    scheduleSave();
    pump();
    return;
  }
  t.proc = child;

  let buf = '';
  const onData = d => {
    buf += d.toString('utf8');
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).replace(/\r$/, '');
      buf = buf.slice(i + 1);
      handleLine(t, line);
    }
  };
  child.stdout.on('data', onData);
  child.stderr.on('data', onData);

  child.on('error', e => {
    t.error = String(e && e.message || e);
  });

  child.on('close', code => {
    if (buf.trim()) handleLine(t, buf.trim());
    running--;
    t.proc = null;
    t.speed = null;
    t.eta = null;
    t.finishedAt = Date.now();
    const produced = findProducedFile(t);

    if (t.canceled) {
      t.status = 'canceled';
      t.stage = '已取消';
    } else if (code === 0) {
      t.status = 'done';
      t.stage = '已完成';
      t.percent = 100;
      if (produced) t.filepath = produced;
    } else if (produced) {
      t.status = 'done';
      t.stage = '已完成（收尾时有过警告，不影响播放）';
      t.percent = 100;
      t.filepath = produced;
      t.error = '';
    } else {
      t.status = 'error';
      t.stage = '失败';
      if (!t.error) {
        const errLine = t.logs.slice().reverse().find(l => /^ERROR:/.test(l));
        t.error = errLine ? errLine.replace(/^ERROR:\s*/, '') : `yt-dlp 退出码 ${code}`;
      }

      if (isBotCheck(t.error) && (t.botRetries || 0) < 2) {
        t.botRetries = (t.botRetries || 0) + 1;
        const waitMs = t.botRetries === 1 ? 30000 : 75000;
        t.clientOverride = t.botRetries === 1 ? 'default' : 'tv_embedded,web_embedded';
        const secs = Math.round(waitMs / 1000);
        return scheduleRetry(
          t, waitMs,
          `等待自动重试（YouTube 风控，约 ${secs} 秒）`,
          `[重试] 命中 YouTube 机器人验证，已换客户端，${secs} 秒后自动重试（第 ${t.botRetries} 次）`
        );
      }

      const errTail = t.logs.filter(l => !l.startsWith('> yt-dlp')).slice(-8).join(' ');
      const forbidden = /\b403\b|forbidden|unable to download video data/i
        .test((t.error || '') + ' ' + errTail);
      if (forbidden && (t.forbiddenRetries || 0) < 2) {
        t.forbiddenRetries = (t.forbiddenRetries || 0) + 1;
        const n = t.forbiddenRetries;
        t.noClientArgs = true;
        t.clientOverride = '';
        const waitMs = n === 1 ? 2000 : 8000;
        return scheduleRetry(
          t, waitMs,
          n === 1 ? '等待重试（已换用 yt-dlp 自选客户端）' : '等待重试（网络抖动兜底）',
          n === 1
            ? '[重试] 取流被拒（403）：改用 yt-dlp 自选客户端，2 秒后重试…'
            : '[重试] 仍然 403：等待 8 秒后重跑最后一次…'
        );
      }

      const potFlaky = /generate_once|bgutil|youtubepot|Failed to check script version/i
        .test((t.error || '') + ' ' + errTail);
      if (potFlaky && (t.retries || 0) < 2) {
        t.retries = (t.retries || 0) + 1;
        return scheduleRetry(
          t, 1500,
          '等待自动重试（防 403 组件抖动）',
          `[重试] 防 403 组件启动超时（属抖动），自动重跑第 ${t.retries} 次…`
        );
      }

      const hint = friendlyError(t.error);
      if (hint) t.errorHint = hint;
    }

    if (t.status === 'done') {
      const thumb = findProducedThumbnail(t);
      if (thumb) {
        t.thumbnailPath = thumb;
        t.logs.push('[封面] ' + thumb);
      }
    }

    pushTask(t, true);
    broadcast('task-done', publicTask(t));
    scheduleSave();
    pump();
  });
}

function cancelTask(id) {
  const t = tasks.get(id);
  if (!t) return null;
  t.canceled = true;
  if (t._retryTimer) {
    clearTimeout(t._retryTimer);
    t._retryTimer = null;
  }
  if (t.proc) {
    try { t.proc.kill(); } catch (e) {}
  } else {
    const qi = queue.indexOf(t);
    if (qi >= 0) queue.splice(qi, 1);
    t.status = 'canceled';
    t.stage = '已取消';
    t.speed = null;
    t.eta = null;
    t.finishedAt = Date.now();
    pushTask(t, true);
    scheduleSave();
  }
  return t;
}

function retryTask(id) {
  const old = tasks.get(id);
  if (!old) return null;
  return createTask({
    url: old.url,
    title: old.title,
    uploader: old.uploader,
    thumbnail: old.thumbnail,
    qualityLabel: old.qualityLabel,
    kind: old.kind,
    formatSelector: old.formatSelector,
    wantThumbnail: old.wantThumbnail
  });
}

function removeTask(id) {
  const t = tasks.get(id);
  if (t && t.proc) return { ok: false, error: '任务进行中，请先取消' };
  if (t && t._retryTimer) {
    clearTimeout(t._retryTimer);
    t._retryTimer = null;
  }
  const qi = t ? queue.indexOf(t) : -1;
  if (qi >= 0) queue.splice(qi, 1);
  tasks.delete(id);
  const i = taskOrder.indexOf(id);
  if (i >= 0) taskOrder.splice(i, 1);
  broadcast('task-remove', { id });
  scheduleSave();
  return { ok: true };
}

function clearFinishedTasks() {
  for (const id of taskOrder.slice()) {
    const t = tasks.get(id);
    if (t && (t.status === 'done' || t.status === 'canceled' || t.status === 'error')) {
      tasks.delete(id);
      const idx = taskOrder.indexOf(id);
      if (idx >= 0) taskOrder.splice(idx, 1);
      broadcast('task-remove', { id });
    }
  }
  scheduleSave();
}

function listTasks() {
  return taskOrder.map(id => tasks.get(id)).filter(Boolean).map(publicTask);
}

function getTask(id) {
  return tasks.get(id) || null;
}

function shutdownTasks() {
  for (const t of tasks.values()) {
    if (t._retryTimer) {
      clearTimeout(t._retryTimer);
      t._retryTimer = null;
    }
    if (t.proc) {
      try { t.proc.kill(); } catch (e) {}
    }
  }
  saveHistorySync();
}

module.exports = {
  loadHistory,
  addSseClient,
  removeSseClient,
  broadcast,
  publicTask,
  createTask,
  cancelTask,
  retryTask,
  removeTask,
  clearFinishedTasks,
  listTasks,
  getTask,
  shutdownTasks,
  buildArgs,
  handleLine,
  findProducedFile,
  extractVideoId
};
