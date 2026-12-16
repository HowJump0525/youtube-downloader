'use strict';

const fs = require('fs');
const http = require('http');
const path = require('path');
const { spawn } = require('child_process');
const {
  BIN_DIR, YTDLP, YTDLP_HAS_PLUGIN, POT_SERVER_HOME,
  APP_VERSION, bundledNodeExe
} = require('./paths');
const { loadConfig } = require('./config');
const { getAutoProxy } = require('./network');
const { childEnv, runCapture, runYtdlp } = require('./runner');

let envCache = { at: 0, data: null };
let envInFlight = null;
let SUPPORTS_JS_RUNTIME = null;
let POT_AVAILABLE = null;

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

function invalidateEnvCache() {
  envCache.at = 0;
}

function jsRuntimeArgs() {
  if (SUPPORTS_JS_RUNTIME === false) return [];
  const candidates = [bundledNodeExe(), process.execPath];
  for (const exe of candidates) {
    if (!exe || !/node(\.exe)?$/i.test(exe)) continue;
    try { if (!fs.existsSync(exe)) continue; } catch (e) { continue; }
    return ['--js-runtimes', 'node:' + exe];
  }
  return [];
}

function potScriptReady() {
  if (!YTDLP_HAS_PLUGIN || !POT_SERVER_HOME) return false;
  try {
    return fs.existsSync(path.join(POT_SERVER_HOME, 'build', 'generate_once.js'));
  } catch (e) {
    return false;
  }
}

async function potAlive() {
  const c = loadConfig();
  if (!c.potProviderUrl) return false;
  return new Promise(resolve => {
    let settled = false;
    const done = v => { if (!settled) { settled = true; resolve(v); } };
    let u;
    try { u = new URL('/ping', c.potProviderUrl); } catch (e) { return done(false); }
    const req = http.request({
      hostname: u.hostname,
      port: u.port || 80,
      path: u.pathname,
      method: 'GET',
      timeout: 1500
    }, res => {
      let body = '';
      res.on('data', d => { body += d; });
      res.on('end', () => done(res.statusCode === 200 || /pong|ok/i.test(body)));
    });
    req.on('timeout', () => { try { req.destroy(); } catch (e) {} done(false); });
    req.on('error', () => done(false));
    req.end();
  });
}

function isPotAvailableCached() {
  return !!POT_AVAILABLE;
}

function potArgs() {
  const c = loadConfig();
  if (!YTDLP_HAS_PLUGIN) return [];

  if (potScriptReady()) {
    return ['--extractor-args', `youtubepot-bgutilscript:server_home=${POT_SERVER_HOME}`];
  }

  if (!c.potProviderUrl) return [];
  const base = c.potProviderUrl.replace(/\/+$/, '');
  return ['--extractor-args', `youtubepot-bgutilhttp:base_url=${base}`];
}

async function potArgList() {
  if (!YTDLP_HAS_PLUGIN) return [];
  if (potScriptReady()) return potArgs();
  if (await potAlive()) return potArgs();
  return [];
}

async function ensurePotService() {
  if (potScriptReady()) return true;
  if (await potAlive()) return true;
  const main = POT_SERVER_HOME ? path.join(POT_SERVER_HOME, 'build', 'main.js') : '';
  try {
    if (!main || !fs.existsSync(main)) return false;
  } catch (e) {
    return false;
  }
  const nodeExe = bundledNodeExe() || process.execPath;
  try {
    const p = spawn(nodeExe, [main, '--port', '4416'], {
      cwd: POT_SERVER_HOME,
      env: childEnv(),
      detached: true,
      stdio: 'ignore',
      windowsHide: true
    });
    p.on('error', () => {});
    p.unref();
  } catch (e) {
    return false;
  }
  for (let i = 0; i < 16; i++) {
    await sleep(500);
    if (await potAlive()) return true;
  }
  return false;
}

function warmupPotScript() {
  try {
    const gen = POT_SERVER_HOME ? path.join(POT_SERVER_HOME, 'build', 'generate_once.js') : '';
    if (gen && fs.existsSync(gen)) {
      const p = spawn(bundledNodeExe() || process.execPath, [gen, '--version'], {
        cwd: POT_SERVER_HOME,
        env: childEnv(),
        windowsHide: true,
        stdio: 'ignore'
      });
      p.on('error', () => {});
      p.unref();
    }
  } catch (e) {}
}

function clientArgs() {
  const c = loadConfig();
  const list = String(c.playerClient || '').trim();
  if (!list) return [];
  return ['--extractor-args', `youtube:player_client=${list}`];
}

async function computeEnv() {
  const c = loadConfig();
  const tasks = [
    runYtdlp(['--version'], 20000),
    runCapture(path.join(BIN_DIR, 'ffmpeg.exe'), ['-version'], 20000),
    potAlive()
  ];
  if (SUPPORTS_JS_RUNTIME === null) {
    tasks.push(runYtdlp(['--help'], 30000));
  }

  const results = await Promise.all(tasks);
  const ytv = results[0];
  const ffv = results[1];
  const pot = results[2];
  if (SUPPORTS_JS_RUNTIME === null && results[3]) {
    SUPPORTS_JS_RUNTIME = /--js-runtimes/.test((results[3].stdout || '') + (results[3].stderr || ''));
  }

  const ytVersion = (ytv.stdout || '').trim().split(/\r?\n/)[0] || '';
  const ffLine = (ffv.stdout || '').split(/\r?\n/)[0] || '';
  const ffM = ffLine.match(/ffmpeg version (\S+)/);
  POT_AVAILABLE = pot;
  const scriptReady = potScriptReady();

  return {
    appVersion: APP_VERSION,
    ytdlp: {
      ok: !!ytVersion,
      version: ytVersion,
      ageDays: (() => {
        const m = ytVersion.match(/^(\d{4})\.(\d{1,2})\.(\d{1,2})/);
        if (!m) return null;
        const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
        return Math.max(0, Math.floor((Date.now() - d.getTime()) / 86400000));
      })(),
      path: YTDLP,
      plugin: YTDLP_HAS_PLUGIN,
      jsRuntime: SUPPORTS_JS_RUNTIME ? ('node ' + process.version) : ''
    },
    pot: {
      ok: scriptReady || pot,
      mode: scriptReady ? 'script' : (pot ? 'http' : ''),
      url: c.potProviderUrl,
      hint: scriptReady
        ? '防 403 已就绪（本地生成令牌，不受代理影响）'
        : (pot ? '防 403 已就绪（本地服务，需保证代理放行 127.0.0.1）'
          : '未启用：YouTube 高清格式可能返回 403')
    },
    ffmpeg: {
      ok: !!ffM,
      version: ffM ? ffM[1] : '',
      path: path.join(BIN_DIR, 'ffmpeg.exe')
    },
    downloadDir: c.downloadDir,
    proxy: c.proxy,
    autoProxy: getAutoProxy(),
    node: process.version,
    platform: process.platform
  };
}

async function getEnv(force) {
  if (!force && envCache.data && Date.now() - envCache.at < 60000) {
    return envCache.data;
  }
  if (!force && envInFlight) return envInFlight;
  const p = computeEnv().then(data => {
    envCache = { at: Date.now(), data };
    return data;
  });
  envInFlight = p;
  try {
    return await p;
  } finally {
    if (envInFlight === p) envInFlight = null;
  }
}

module.exports = {
  sleep,
  invalidateEnvCache,
  jsRuntimeArgs,
  potScriptReady,
  potAlive,
  isPotAvailableCached,
  potArgs,
  potArgList,
  ensurePotService,
  warmupPotScript,
  clientArgs,
  getEnv
};
