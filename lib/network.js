'use strict';

const http = require('http');
const https = require('https');
const tls = require('tls');
const net = require('net');
const { loadConfig } = require('./config');

const COMMON_PROXY_PORTS = [
  7890, 7897, 7898, 10809, 10808, 1080, 1081, 2080, 2081,
  8080, 8888, 1087, 20171, 33210, 4780, 7078, 9910, 10090, 10091, 10080, 2334
];

let AUTO_PROXY = '';

function getAutoProxy() {
  return AUTO_PROXY;
}

function setAutoProxy(p) {
  AUTO_PROXY = p || '';
}

function portOpen(port, host = '127.0.0.1') {
  return new Promise(resolve => {
    const sock = new net.Socket();
    let settled = false;
    const finish = v => {
      if (!settled) {
        settled = true;
        try { sock.destroy(); } catch (e) {}
        resolve(v);
      }
    };
    sock.setTimeout(600);
    sock.on('connect', () => finish(true));
    sock.on('timeout', () => finish(false));
    sock.on('error', () => finish(false));
    sock.connect(port, host);
  });
}

function tcpReachable(host, port, timeoutMs = 3000) {
  return new Promise(resolve => {
    const sock = new net.Socket();
    let settled = false;
    const finish = v => {
      if (!settled) {
        settled = true;
        try { sock.destroy(); } catch (e) {}
        resolve(v);
      }
    };
    sock.setTimeout(timeoutMs);
    sock.on('connect', () => finish(true));
    sock.on('timeout', () => finish(false));
    sock.on('error', () => finish(false));
    sock.connect(port, host);
  });
}

/**
 * 发真实 CONNECT 握手判断 HTTP 代理是否真能穿到目标站点。
 */
function proxyTunnelOk(proxyUrl, host, port, timeoutMs = 4000) {
  return new Promise(resolve => {
    let u;
    try { u = new URL(proxyUrl); } catch (e) { return resolve(false); }
    let settled = false;
    const finish = v => { if (!settled) { settled = true; resolve(v); } };
    let req;
    try {
      req = http.request({
        host: u.hostname,
        port: Number(u.port) || 80,
        method: 'CONNECT',
        path: `${host}:${port}`,
        timeout: timeoutMs
      });
    } catch (e) {
      return finish(false);
    }
    req.on('connect', (res, socket) => {
      try { socket.destroy(); } catch (e) {}
      finish(res.statusCode === 200);
    });
    req.on('timeout', () => { try { req.destroy(); } catch (e) {} finish(false); });
    req.on('error', () => finish(false));
    req.end();
  });
}

/**
 * 扫描常见代理端口，并可选并行验证能否 CONNECT 到 YouTube。
 */
async function probeProxies({ verify = false } = {}) {
  const found = [];
  await Promise.all(COMMON_PROXY_PORTS.map(async p => {
    if (await portOpen(p)) found.push(p);
  }));
  found.sort((a, b) => a - b);

  const items = found.map(p => ({
    port: p,
    http: `http://127.0.0.1:${p}`,
    socks5: `socks5://127.0.0.1:${p}`
  }));

  if (!verify || !items.length) return items;

  await Promise.all(items.map(async item => {
    item.reachable = await proxyTunnelOk(item.http, 'www.youtube.com', 443, 3500);
  }));
  items.sort((a, b) => Number(!!b.reachable) - Number(!!a.reachable) || a.port - b.port);
  return items;
}

/**
 * 决定当前任务代理：用户显式配置 > 直连可行 > 并行本机代理探测 > 不可达。
 */
async function resolveProxy() {
  const c = loadConfig();

  if (c.proxy) {
    AUTO_PROXY = '';
    return { proxy: c.proxy, auto: false, direct: false };
  }

  if (await tcpReachable('www.youtube.com', 443, 3000)) {
    AUTO_PROXY = '';
    return { proxy: '', auto: false, direct: true };
  }

  const cands = await probeProxies({ verify: true });
  const hit = cands.find(x => x.reachable);
  if (hit) {
    AUTO_PROXY = hit.http;
    console.log(`[网络] 直连不可用，已自动改用本机代理 ${hit.http}`);
    return { proxy: hit.http, auto: true, candidates: cands.map(x => x.port) };
  }

  AUTO_PROXY = '';
  return { proxy: '', auto: false, unreachable: true, candidates: cands.map(x => x.port) };
}

/**
 * 极简 HTTPS GET，支持 HTTP 代理（CONNECT 隧道 + TLS 握手）。
 */
function httpGetText(url, { proxy = '', timeoutMs = 8000 } = {}) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(url); } catch (e) { return reject(new Error('无效地址')); }
    const isHttps = u.protocol === 'https:';
    const port = Number(u.port) || (isHttps ? 443 : 80);
    let settled = false;
    let reqRef = null;
    let hardTimer = null;

    const done = (fn, v) => {
      if (settled) return;
      settled = true;
      clearTimeout(hardTimer);
      try { if (reqRef) reqRef.destroy(); } catch (e) {}
      fn(v);
    };

    hardTimer = setTimeout(() => done(reject, new Error('请求超时')), timeoutMs + 1500);

    const headers = {
      'User-Agent': 'YouTubeDownloader-GUI/2.0',
      'Accept': '*/*',
      'Connection': 'close'
    };

    const onResponse = res => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', d => {
        body += d;
        if (body.length > 8e6) done(reject, new Error('响应过大'));
      });
      res.on('end', () => done(resolve, { status: res.statusCode, body }));
    };

    let pu = null;
    try { pu = proxy ? new URL(proxy) : null; } catch (e) { pu = null; }
    const useProxy = !!(pu && /^https?:$/.test(pu.protocol));

    if (!isHttps) {
      reqRef = http.request({
        host: u.hostname, port, path: u.pathname + u.search,
        method: 'GET', headers, agent: false
      }, onResponse);
      reqRef.setTimeout(timeoutMs, () => { try { reqRef.destroy(new Error('请求超时')); } catch (e) {} });
      reqRef.on('error', e => done(reject, e));
      return reqRef.end();
    }

    let agent = false;
    if (useProxy) {
      agent = new https.Agent({ keepAlive: false, maxSockets: 1 });
      agent.createConnection = (opts, cb) => {
        let called = false;
        const finish = (err, sock) => {
          if (called) return;
          called = true;
          cb(err, sock);
        };
        const pheaders = { Host: `${u.hostname}:${port}` };
        if (pu.username) {
          pheaders['Proxy-Authorization'] = 'Basic ' + Buffer.from(
            decodeURIComponent(pu.username) + ':' + decodeURIComponent(pu.password || '')
          ).toString('base64');
        }
        const preq = http.request({
          host: pu.hostname,
          port: Number(pu.port) || 80,
          method: 'CONNECT',
          path: `${u.hostname}:${port}`,
          headers: pheaders,
          agent: false
        });
        preq.setTimeout(timeoutMs, () => { try { preq.destroy(new Error('代理连接超时')); } catch (e) {} });
        preq.on('connect', (res, socket) => {
          if (res.statusCode !== 200) {
            try { socket.destroy(); } catch (e) {}
            return finish(new Error('代理连接失败（HTTP ' + res.statusCode + '）'));
          }
          const t = tls.connect({ socket, servername: u.hostname }, () => finish(null, t));
          t.on('error', err => finish(err));
        });
        preq.on('error', err => finish(err));
        preq.end();
      };
    }

    reqRef = https.request({
      host: u.hostname, port, path: u.pathname + u.search,
      method: 'GET', headers, agent
    }, onResponse);
    reqRef.setTimeout(timeoutMs, () => { try { reqRef.destroy(new Error('请求超时')); } catch (e) {} });
    reqRef.on('error', e => done(reject, e));
    reqRef.end();
  });
}

module.exports = {
  getAutoProxy,
  setAutoProxy,
  portOpen,
  tcpReachable,
  proxyTunnelOk,
  probeProxies,
  resolveProxy,
  httpGetText
};
