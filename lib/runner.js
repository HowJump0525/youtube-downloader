'use strict';

const { spawn } = require('child_process');
const { ROOT, YTDLP, YTDLP_PREFIX, NODE_DIR } = require('./paths');
const { loadConfig } = require('./config');
const { getAutoProxy } = require('./network');

const PROXY_ENV_KEYS = [
  'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY',
  'http_proxy', 'https_proxy', 'all_proxy'
];

/**
 * 构造子进程环境。
 * 关键规则见 docs/技术决策.md 1.6 & 2.2：
 *  - 清掉宿主注入的 NODE_OPTIONS / NODE_PATH；
 *  - 把随包 node 前置到 PATH；
 *  - 代理变量与 NO_PROXY 同步生效（PO Token 生成脚本只认环境变量）。
 */
function childEnv(opts) {
  const c = loadConfig();
  const env = Object.assign({}, process.env, {
    PYTHONIOENCODING: 'utf-8',
    PYTHONUTF8: '1'
  });

  const hasOverride = opts && Object.prototype.hasOwnProperty.call(opts, 'proxyOverride');
  const proxy = hasOverride ? String(opts.proxyOverride || '') : (c.proxy || getAutoProxy());

  if (!proxy) {
    for (const k of PROXY_ENV_KEYS) delete env[k];
    delete env.NO_PROXY;
    delete env.no_proxy;
  } else {
    env.HTTP_PROXY = proxy;
    env.HTTPS_PROXY = proxy;
    env.ALL_PROXY = proxy;
    env.NO_PROXY = '127.0.0.1,localhost,::1';
    env.no_proxy = env.NO_PROXY;
  }

  for (const k of ['NODE_OPTIONS', 'NODE_PATH']) {
    delete env[k];
  }

  if (NODE_DIR) {
    const sep = process.platform === 'win32' ? ';' : ':';
    const cur = env.PATH || env.Path || '';
    const parts = cur.split(sep).filter(Boolean);
    const already = parts.some(p => p.toLowerCase() === NODE_DIR.toLowerCase());
    if (!already) env.PATH = NODE_DIR + sep + cur;
  }
  return env;
}

function envWithoutProxy() {
  return childEnv({ proxyOverride: '' });
}

function runCapture(cmd, args, timeoutMs, envOverride) {
  return new Promise((resolve) => {
    let out = '';
    let err = '';
    let done = false;
    const child = spawn(cmd, args, {
      cwd: ROOT,
      windowsHide: true,
      env: envOverride || childEnv()
    });
    const timer = setTimeout(() => {
      if (!done) {
        done = true;
        try { child.kill(); } catch (e) {}
        resolve({ code: -1, stdout: out, stderr: err, timeout: true });
      }
    }, timeoutMs || 60000);
    child.stdout.on('data', d => { out += d.toString('utf8'); });
    child.stderr.on('data', d => { err += d.toString('utf8'); });
    child.on('error', e => {
      if (!done) {
        done = true;
        clearTimeout(timer);
        resolve({ code: -2, stdout: out, stderr: String(e && e.message || e) });
      }
    });
    child.on('close', code => {
      if (!done) {
        done = true;
        clearTimeout(timer);
        resolve({ code, stdout: out, stderr: err });
      }
    });
  });
}

function runYtdlp(args, timeoutMs, envOverride) {
  return runCapture(YTDLP, [...YTDLP_PREFIX, ...args], timeoutMs, envOverride);
}

module.exports = {
  childEnv,
  envWithoutProxy,
  runCapture,
  runYtdlp
};
