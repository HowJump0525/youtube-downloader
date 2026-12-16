'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const BIN_DIR = path.join(ROOT, 'bin');
const PUBLIC_DIR = path.join(ROOT, 'public');
const DATA_DIR = process.env.YTDL_DATA_DIR ? path.resolve(process.env.YTDL_DATA_DIR) : path.join(ROOT, 'data');
const CONFIG_PATH = process.env.YTDL_CONFIG_PATH ? path.resolve(process.env.YTDL_CONFIG_PATH) : path.join(ROOT, 'config.json');
const HISTORY_PATH = path.join(DATA_DIR, 'tasks.json');
const PORT = Number(process.env.PORT || 8808);

const APP_VERSION = (() => {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    return pkg.version || '2.0.0';
  } catch (e) {
    return '2.0.0';
  }
})();

/**
 * 选择 yt-dlp 的调用方式：随包独立 Python > venv > 独立 exe。
 * 独立 exe 不加载 yt_dlp_plugins，拿不到 PO Token，会导致 403 或仅 360p。
 */
const PY_EXE = path.join(ROOT, 'runtime', 'python', 'python.exe');

const PY_HAS_YTDLP = (() => {
  try {
    return fs.existsSync(PY_EXE) && fs.existsSync(path.join(
      ROOT, 'runtime', 'python', 'Lib', 'site-packages', 'yt_dlp', '__init__.py'
    ));
  } catch (e) {
    return false;
  }
})();

const YTDLP_CANDIDATES = [
  process.env.YTDLP_PATH,
  path.join(ROOT, 'runtime', 'venv', 'Scripts', 'yt-dlp.exe'),
  path.join(BIN_DIR, 'yt-dlp.exe')
].filter(Boolean);

function resolveYtdlp() {
  for (const p of YTDLP_CANDIDATES) {
    try { if (fs.existsSync(p)) return p; } catch (e) {}
  }
  return path.join(BIN_DIR, 'yt-dlp.exe');
}

const YTDLP = PY_HAS_YTDLP ? PY_EXE : resolveYtdlp();
const YTDLP_PREFIX = PY_HAS_YTDLP ? ['-m', 'yt_dlp'] : [];

const YTDLP_HAS_PLUGIN = (() => {
  if (PY_HAS_YTDLP) {
    try {
      return fs.existsSync(path.join(
        ROOT, 'runtime', 'python', 'Lib', 'site-packages', 'yt_dlp_plugins'
      ));
    } catch (e) {}
  }
  return /venv/i.test(YTDLP);
})();

const NODE_DIR = (() => {
  const bundled = path.join(ROOT, 'runtime', 'node');
  try {
    if (fs.existsSync(path.join(bundled, 'node.exe'))) return bundled;
  } catch (e) {}
  return '';
})();

function bundledNodeExe() {
  if (!NODE_DIR) return '';
  const p = path.join(NODE_DIR, 'node.exe');
  try { return fs.existsSync(p) ? p : ''; } catch (e) { return ''; }
}

const POT_SERVER_HOME = [
  path.join(ROOT, 'runtime', 'pot-server'),
  path.join(ROOT, 'pot-server')
].find(p => { try { return fs.existsSync(p); } catch (e) { return false; } }) || '';

function pipPython() {
  if (PY_HAS_YTDLP) return PY_EXE;
  const venvPy = path.join(ROOT, 'runtime', 'venv', 'Scripts', 'python.exe');
  try { if (fs.existsSync(venvPy)) return venvPy; } catch (e) {}
  return '';
}

module.exports = {
  ROOT,
  BIN_DIR,
  PUBLIC_DIR,
  DATA_DIR,
  CONFIG_PATH,
  HISTORY_PATH,
  PORT,
  APP_VERSION,
  PY_EXE,
  PY_HAS_YTDLP,
  YTDLP,
  YTDLP_PREFIX,
  YTDLP_HAS_PLUGIN,
  NODE_DIR,
  POT_SERVER_HOME,
  bundledNodeExe,
  pipPython
};
