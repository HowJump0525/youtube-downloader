'use strict';

const { pipPython } = require('./paths');
const { loadConfig } = require('./config');
const { getAutoProxy, resolveProxy, httpGetText } = require('./network');
const { childEnv, envWithoutProxy, runCapture, runYtdlp } = require('./runner');
const { invalidateEnvCache } = require('./env');

const PYPI_JSON = 'https://pypi.org/pypi/yt-dlp/json';
const PYPI_INDEX = 'https://pypi.org/simple';
const MIRROR_INDEX = 'https://mirrors.aliyun.com/pypi/simple/';
const UPDATE_PYPI_TIMEOUT = 8000;

let updateCheckCache = { at: 0, data: null };
let updateCheckInFlight = null;
let updateInFlight = null;

function isStableVersion(v) {
  return /^\d{4}\.\d{1,2}\.\d{1,2}$/.test(String(v || ''));
}

function cmpVersion(a, b) {
  if (!isStableVersion(a) || !isStableVersion(b)) return 0;
  const A = a.split('.').map(Number);
  const B = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    if (A[i] !== B[i]) return A[i] < B[i] ? -1 : 1;
  }
  return 0;
}

function versionAgeDays(v) {
  const m = String(v || '').match(/^(\d{4})\.(\d{1,2})\.(\d{1,2})/);
  if (!m) return null;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return Math.max(0, Math.floor((Date.now() - d.getTime()) / 86400000));
}

async function fetchLatestFromPypi(proxy) {
  const r = await httpGetText(PYPI_JSON, { proxy, timeoutMs: UPDATE_PYPI_TIMEOUT });
  if (r.status !== 200) throw new Error('HTTP ' + r.status);
  let j;
  try { j = JSON.parse(r.body); } catch (e) { throw new Error('返回内容不是有效 JSON'); }
  let latest = '';
  for (const [v, files] of Object.entries(j.releases || {})) {
    if (!isStableVersion(v)) continue;
    if (!Array.isArray(files) || !files.length) continue;
    if (files.every(f => f && f.yanked)) continue;
    if (!latest || cmpVersion(v, latest) > 0) latest = v;
  }
  if (!latest && isStableVersion(j.info && j.info.version)) latest = j.info.version;
  if (!latest) throw new Error('没有找到稳定版');
  return { latest, source: 'pypi', sourceName: '官方 PyPI' };
}

async function fetchLatestFromMirror() {
  const r = await httpGetText(MIRROR_INDEX + 'yt-dlp/', { timeoutMs: UPDATE_PYPI_TIMEOUT });
  if (r.status !== 200) throw new Error('HTTP ' + r.status);
  const re = /yt_dlp-(\d{4}\.\d{1,2}\.\d{1,2})-py3-none-any\.whl/g;
  let m;
  let latest = '';
  while ((m = re.exec(r.body))) {
    if (!latest || cmpVersion(m[1], latest) > 0) latest = m[1];
  }
  if (!latest) throw new Error('镜像上没有稳定版');
  return { latest, source: 'mirror', sourceName: '阿里云镜像' };
}

async function currentYtdlpVersion() {
  try {
    const r = await runYtdlp(['--version'], 20000);
    return (r.stdout || '').trim().split(/\r?\n/)[0] || '';
  } catch (e) {
    return '';
  }
}

async function doCheckYtdlpUpdate() {
  const current = await currentYtdlpVersion();
  const ageDays = versionAgeDays(current);
  const errors = [];
  let proxy = loadConfig().proxy || getAutoProxy() || '';

  const pack = (info, note) => ({
    ok: true,
    current,
    ageDays,
    latest: info.latest,
    latestAgeDays: versionAgeDays(info.latest),
    hasUpdate: cmpVersion(info.latest, current) > 0,
    source: info.source,
    sourceName: info.sourceName + (note || ''),
    viaProxy: !!proxy && info.source === 'pypi',
    warning: info.source === 'mirror' ? '国内镜像同步可能滞后，结果仅供参考' : ''
  });

  const [pypiRes, mirrorRes] = await Promise.allSettled([
    fetchLatestFromPypi(proxy),
    fetchLatestFromMirror()
  ]);

  if (pypiRes.status === 'fulfilled') return pack(pypiRes.value, '');
  errors.push('官方源：' + ((pypiRes.reason && pypiRes.reason.message) || pypiRes.reason));

  if (!proxy) {
    try {
      const r = await resolveProxy();
      if (r.proxy) {
        proxy = r.proxy;
        try {
          return pack(await fetchLatestFromPypi(proxy), '（自动代理）');
        } catch (e) {
          errors.push('官方源（自动代理）：' + (e.message || e));
        }
      }
    } catch (e) {}
  }

  if (mirrorRes.status === 'fulfilled') return pack(mirrorRes.value, '');
  errors.push('镜像：' + ((mirrorRes.reason && mirrorRes.reason.message) || mirrorRes.reason));

  return {
    ok: false,
    current,
    ageDays,
    latest: '',
    hasUpdate: false,
    error: errors.join('；') || '无法连接更新服务器'
  };
}

async function checkYtdlpUpdate(force) {
  if (!force && updateCheckCache.data && Date.now() - updateCheckCache.at < 120000) {
    return updateCheckCache.data;
  }
  if (updateCheckInFlight) return updateCheckInFlight;
  updateCheckInFlight = (async () => {
    const data = await doCheckYtdlpUpdate();
    updateCheckCache = { at: Date.now(), data };
    return data;
  })();
  try {
    return await updateCheckInFlight;
  } finally {
    updateCheckInFlight = null;
  }
}

async function pipInstallYtdlp(target, { useProxy, useOfficial }) {
  const py = pipPython();
  if (!py) {
    return {
      code: -3,
      stdout: '',
      stderr: '没有可用的 pip 版 Python',
      sourceName: '无'
    };
  }
  const args = [
    '-m', 'pip', 'install', '--upgrade',
    '--disable-pip-version-check', '--no-input',
    target ? `yt-dlp==${target}` : 'yt-dlp',
    'bgutil-ytdlp-pot-provider',
    '-i', useOfficial ? PYPI_INDEX : MIRROR_INDEX
  ];
  const env = useProxy ? childEnv() : envWithoutProxy();
  const r = await runCapture(py, args, 420000, env);
  return Object.assign(r, {
    sourceName: (useOfficial ? '官方 PyPI' : '阿里云镜像') + (useProxy ? '（经代理）' : '')
  });
}

async function runPipUpdate(target) {
  const before = await currentYtdlpVersion();
  const attempts = [];
  const proxy = loadConfig().proxy || getAutoProxy() || '';

  attempts.push(await pipInstallYtdlp(target, { useProxy: !!proxy, useOfficial: true }));

  const first = attempts[0];
  const firstOk = first.code === 0 && !/ERROR:|Could not find a version|No matching distribution/i.test(
    (first.stdout || '') + (first.stderr || '')
  );

  if (!firstOk) {
    attempts.push(await pipInstallYtdlp(target, { useProxy: false, useOfficial: false }));
  }

  invalidateEnvCache();
  updateCheckCache = { at: 0, data: null };
  const after = await currentYtdlpVersion();

  const anyOk = attempts.some(a =>
    a.code === 0 && !/ERROR:|Could not find a version|No matching distribution/i
      .test((a.stdout || '') + (a.stderr || ''))
  );
  const updated = !!after && after !== before;

  const output = attempts.map(a => {
    const body = ((a.stdout || '') + (a.stderr || '')).split(/\r?\n/).filter(Boolean);
    const tail = body.slice(-12).join('\n');
    return `── ${a.sourceName} ──\n` + (tail || (a.timeout ? '超时' : `退出码 ${a.code}`));
  }).join('\n');

  return {
    ok: !!after && (updated || anyOk),
    updated,
    previous: before,
    version: after || before,
    latest: target || '',
    source: attempts[attempts.length - 1].sourceName,
    output
  };
}

async function performYtdlpUpdate(rawTarget) {
  if (updateInFlight) return updateInFlight;
  updateInFlight = (async () => {
    let target = String(rawTarget || '').trim();
    if (target && !isStableVersion(target)) target = '';

    const info = await checkYtdlpUpdate();
    if (info.ok && info.hasUpdate) target = info.latest;

    if (pipPython()) {
      const r = await runPipUpdate(target);
      return Object.assign({}, r, {
        latest: info.ok ? info.latest : (target || ''),
        checkError: info.ok ? '' : info.error
      });
    }

    const before = await currentYtdlpVersion();
    const r = await runYtdlp(['-U'], 180000);
    invalidateEnvCache();
    updateCheckCache = { at: 0, data: null };
    const after = await currentYtdlpVersion();
    const lines = ((r.stdout || '') + (r.stderr || '')).split(/\r?\n/).filter(Boolean);
    return {
      ok: r.code === 0 && !!after,
      updated: !!after && after !== before,
      previous: before,
      version: after || before,
      latest: info.ok ? info.latest : '',
      source: 'yt-dlp -U',
      output: lines.slice(-14).join('\n') || '已是最新版本',
      checkError: info.ok ? '' : info.error
    };
  })();

  try {
    return await updateInFlight;
  } finally {
    updateInFlight = null;
  }
}

module.exports = {
  isStableVersion,
  cmpVersion,
  versionAgeDays,
  currentYtdlpVersion,
  checkYtdlpUpdate,
  performYtdlpUpdate
};
