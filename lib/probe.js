'use strict';

const { BIN_DIR } = require('./paths');
const { loadConfig } = require('./config');
const { getAutoProxy, resolveProxy } = require('./network');
const { runYtdlp } = require('./runner');
const {
  sleep, jsRuntimeArgs, clientArgs, potArgList, ensurePotService, getEnv
} = require('./env');
const { isFatalError, isBotCheck } = require('./errors');
const { buildFormatList, assessQuality } = require('./formats');

const probing = new Map();
const probeCache = new Map();
const PROBE_CACHE_TTL = 5 * 60 * 1000;
const PROBE_CACHE_MAX = 30;

function invalidateProbeCache() {
  probeCache.clear();
}

function setProbeCache(url, data) {
  if (probeCache.size >= PROBE_CACHE_MAX) {
    const oldest = probeCache.keys().next().value;
    if (oldest) probeCache.delete(oldest);
  }
  probeCache.set(url, { at: Date.now(), data });
}

function getProbeCache(url) {
  const entry = probeCache.get(url);
  if (!entry) return null;
  if (Date.now() - entry.at > PROBE_CACHE_TTL) {
    probeCache.delete(url);
    return null;
  }
  return entry.data;
}

async function probeOnce(rawUrl, opts) {
  const c = loadConfig();
  const args = [
    '-J', '--no-warnings', '--no-playlist',
    '--ffmpeg-location', BIN_DIR,
    '--socket-timeout', '10',
    '--retries', '2'
  ];
  args.push(...jsRuntimeArgs());

  if (opts.clientOverride) {
    args.push('--extractor-args', 'youtube:player_client=' + opts.clientOverride);
  } else if (!opts.noClientArgs) {
    args.push(...clientArgs());
  }

  if (opts.withPot !== false) args.push(...await potArgList());

  const px = (opts.proxy !== undefined) ? opts.proxy : (c.proxy || getAutoProxy());
  if (px) args.push('--proxy', px);
  if (c.userAgent) args.push('--user-agent', c.userAgent);
  if (c.cookiesFromBrowser) args.push('--cookies-from-browser', c.cookiesFromBrowser);
  args.push(rawUrl);

  const r = await runYtdlp(args, opts.timeout || 90000);

  if (r.timeout) {
    const e = new Error('解析超时：连不上 YouTube。多半是没配代理、或代理软件没在运行。');
    e.fatal = true;
    throw e;
  }
  if (r.code !== 0 || !r.stdout.trim()) {
    const msg = (r.stderr || '').split(/\r?\n/).filter(l => /^ERROR/i.test(l)).join(' ');
    const clean = msg ? msg.replace(/^ERROR:\s*/i, '') : '';
    const e = new Error(clean || '解析失败，请检查链接是否正确、网络是否可达。');
    e.fatal = isFatalError(clean || (r.stderr || ''));
    throw e;
  }

  let info;
  try {
    info = JSON.parse(r.stdout);
  } catch (e) {
    throw new Error('解析返回内容异常，无法读取视频信息。');
  }

  if (info._type === 'playlist' || Array.isArray(info.entries)) {
    const first = (info.entries || []).filter(Boolean)[0];
    if (!first) throw new Error('这是播放列表，但其中没有可下载的视频。');
    info = first;
    info._isPlaylistItem = true;
  }

  const { groups, audioOnly } = buildFormatList(info);
  return { info, groups, audioOnly };
}

async function runProbeVideo(rawUrl) {
  await getEnv();
  await ensurePotService().catch(() => {});

  const net = await resolveProxy();
  if (net.unreachable) {
    const extra = (net.candidates && net.candidates.length)
      ? `检测到本机这些端口在监听：${net.candidates.join(', ')}，但都穿不出去。`
      : '本机没有检测到正在运行的代理软件。';
    const err = new Error('网络无法访问 YouTube：直连被阻断，也没有可用的本机代理。\n'
      + '请先启动代理软件（Clash / v2rayN 等）并确认节点连通，\n'
      + '再到「设置 → 网络与风控」点「自动探测」选一个填入。\n' + extra);
    err.fatal = true;
    throw err;
  }

  const cfgClient = String(loadConfig().playerClient || '').trim();
  const strategies = [];
  if (cfgClient) {
    strategies.push({ note: '按设置里的客户端组合（' + cfgClient + '）', timeout: 90000 });
  }
  strategies.push({ note: '交给 yt-dlp 自选客户端', noClientArgs: true, timeout: 60000 });

  const BUDGET_MS = 150000;
  const t0 = Date.now();

  let best = null;
  let firstErr = null;
  let tried = 0;

  for (let round = 0; round < 2; round++) {
    let sawBotCheck = false;

    for (const st of strategies) {
      if (Date.now() - t0 > BUDGET_MS) {
        console.log('[解析] 已超出时间预算，停止重试');
        break;
      }
      tried++;
      let got;
      try {
        got = await probeOnce(rawUrl, Object.assign({ withPot: true, proxy: net.proxy }, st));
      } catch (e) {
        if (!firstErr) firstErr = e;
        if (isBotCheck(e.message)) sawBotCheck = true;
        console.log(`[解析] 「${st.note}」失败：${e.message}`);
        if (e.fatal) {
          console.log('[解析] 属网络/内容类错误，停止重试');
          break;
        }
        continue;
      }
      const q = assessQuality(got.info, got.groups);
      console.log(`[解析] 「${st.note}」→ ${q.maxH}p / ${q.videoCount} 个视频格式`
        + `${q.degraded ? '（降级）' : ''}`);

      if (!best) {
        best = { got, q, note: st.note };
      } else {
        const better =
          (best.q.degraded && !q.degraded) ||
          (best.q.degraded === q.degraded && q.maxH > best.q.maxH) ||
          (best.q.degraded === q.degraded && q.maxH === best.q.maxH &&
           q.videoCount > best.q.videoCount);
        if (better) best = { got, q, note: st.note };
      }
      if (!q.degraded) break;
    }

    if (best) break;
    if (!sawBotCheck) break;
    if (round === 0 && (BUDGET_MS - (Date.now() - t0)) > 40000) {
      console.log('[解析] 全部命中机器人验证（间歇性风控），等 20 秒后再试一轮');
      await sleep(20000);
    } else {
      break;
    }
  }

  if (!best) throw (firstErr || new Error('解析失败，请检查链接是否正确、网络是否可达。'));

  const { info, groups, audioOnly } = best.got;
  const degraded = best.q.degraded;
  const thumb = info.thumbnail
    || (info.thumbnails && info.thumbnails.length ? info.thumbnails[info.thumbnails.length - 1].url : '');

  const result = {
    id: info.id,
    title: info.title,
    uploader: info.uploader || info.channel || '',
    duration: info.duration || 0,
    thumbnail: thumb,
    uploadDate: info.upload_date || '',
    viewCount: info.view_count || 0,
    description: (info.description || '').slice(0, 500),
    webpage_url: info.webpage_url || rawUrl,
    isLive: !!(info.is_live),
    hasPlaylistParam: /[?&]list=/.test(rawUrl),
    groups,
    audioOnly: audioOnly.slice(0, 30),
    bestHeight: groups.length ? Math.max(...groups.map(g => g.height)) : 0,
    degraded,
    degradedReason: degraded
      ? 'YouTube 只返回了受限格式列表（一条 360p 合并流），说明防 403 的令牌没生效。'
      : '',
    attempts: tried,
    attemptNote: best.note
  };

  if (!degraded) setProbeCache(rawUrl, result);
  return result;
}

async function probeVideo(rawUrl, { force = false } = {}) {
  if (!force) {
    const cached = getProbeCache(rawUrl);
    if (cached) return Object.assign({}, cached, { fromCache: true });
  } else {
    probeCache.delete(rawUrl);
  }

  if (!force && probing.has(rawUrl)) return probing.get(rawUrl);

  const prom = runProbeVideo(rawUrl).finally(() => {
    if (probing.get(rawUrl) === prom) probing.delete(rawUrl);
  });
  probing.set(rawUrl, prom);
  return prom;
}

/**
 * 轻量解析播放列表条目（--flat-playlist -J），不会卡住全量格式拉取。
 */
async function probePlaylist(rawUrl) {
  await getEnv();
  const net = await resolveProxy();
  if (net.unreachable) {
    throw new Error('网络无法访问 YouTube：直连被阻断，也没有可用的本机代理。');
  }
  const c = loadConfig();
  const args = [
    '--flat-playlist', '-J', '--no-warnings',
    '--playlist-end', '100',
    '--socket-timeout', '15',
    '--retries', '2'
  ];
  args.push(...jsRuntimeArgs());
  const px = net.proxy || c.proxy || getAutoProxy();
  if (px) args.push('--proxy', px);
  if (c.userAgent) args.push('--user-agent', c.userAgent);
  if (c.cookiesFromBrowser) args.push('--cookies-from-browser', c.cookiesFromBrowser);
  args.push(rawUrl);

  const r = await runYtdlp(args, 60000);
  if (r.timeout) throw new Error('播放列表解析超时');
  if (r.code !== 0 || !r.stdout.trim()) {
    const msg = (r.stderr || '').split(/\r?\n/).find(l => /^ERROR/i.test(l)) || '';
    throw new Error(msg.replace(/^ERROR:\s*/i, '') || '无法解析播放列表');
  }

  let info;
  try {
    info = JSON.parse(r.stdout);
  } catch (e) {
    throw new Error('播放列表返回数据异常');
  }

  const rawEntries = Array.isArray(info.entries) ? info.entries.filter(Boolean) : [];
  if (!rawEntries.length) throw new Error('播放列表中没有可用视频');

  const entries = rawEntries.map(e => {
    const vid = e.id || '';
    const entryUrl = e.webpage_url || (e.url && /^https?:\/\//i.test(e.url) ? e.url : (vid ? `https://www.youtube.com/watch?v=${vid}` : ''));
    const thumbs = Array.isArray(e.thumbnails) ? e.thumbnails : [];
    const thumb = e.thumbnail || (thumbs.length ? thumbs[thumbs.length - 1].url : '');
    return {
      id: vid,
      title: e.title || vid || entryUrl,
      url: entryUrl,
      duration: e.duration || 0,
      uploader: e.uploader || e.channel || info.uploader || '',
      thumbnail: thumb
    };
  }).filter(e => e.url);

  return {
    id: info.id || '',
    title: info.title || '播放列表',
    uploader: info.uploader || info.channel || '',
    count: entries.length,
    entries
  };
}

module.exports = {
  probeVideo,
  probePlaylist,
  invalidateProbeCache
};
