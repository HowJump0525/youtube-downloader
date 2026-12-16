'use strict';
/**
 * YouTube 下载器 - 本地服务端 (v2.0)
 * 零第三方 npm 依赖，模块拆分在 lib/ 下，仅监听 127.0.0.1。
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const { PUBLIC_DIR, PORT, APP_VERSION } = require('./lib/paths');
const { loadConfig, saveConfig, ensureDirs, validateConfigPatch } = require('./lib/config');
const { probeProxies } = require('./lib/network');
const { childEnv, runYtdlp } = require('./lib/runner');
const {
  jsRuntimeArgs, potArgList, ensurePotService, warmupPotScript, getEnv, invalidateEnvCache
} = require('./lib/env');
const { checkYtdlpUpdate, performYtdlpUpdate } = require('./lib/updater');
const { probeVideo, probePlaylist, invalidateProbeCache } = require('./lib/probe');
const { openFolder, openFile, pickDirectory } = require('./lib/os');
const {
  loadHistory, addSseClient, removeSseClient, publicTask,
  createTask, cancelTask, retryTask, removeTask, clearFinishedTasks,
  listTasks, getTask, shutdownTasks
} = require('./lib/tasks');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8'
};

function json(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Content-Length': Buffer.byteLength(body)
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', d => {
      data += d;
      if (data.length > 2e6) {
        reject(Object.assign(new Error('请求体过大'), { statusCode: 413 }));
        req.destroy();
      }
    });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

async function readJsonBody(req) {
  const raw = await readBody(req);
  if (!raw || !raw.trim()) return {};
  try {
    return JSON.parse(raw);
  } catch (e) {
    throw Object.assign(new Error('请求体不是有效的 JSON'), { statusCode: 400 });
  }
}

function isSafeChildPath(baseDir, candidate) {
  const rel = path.relative(baseDir, candidate);
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
}

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://127.0.0.1');
  const p = u.pathname;

  try {
    // ---- 静态资源
    if (req.method === 'GET' && !p.startsWith('/api/')) {
      let decodedPath;
      try {
        decodedPath = decodeURIComponent(p);
      } catch (e) {
        res.writeHead(400);
        return res.end('bad path');
      }
      const rel = decodedPath === '/' ? 'index.html' : decodedPath.replace(/^([\\/])+/, '');
      const file = path.resolve(PUBLIC_DIR, rel);
      if (!isSafeChildPath(PUBLIC_DIR, file)) {
        res.writeHead(403);
        return res.end('forbidden');
      }
      if (fs.existsSync(file) && fs.statSync(file).isFile()) {
        const ext = path.extname(file).toLowerCase();
        res.writeHead(200, {
          'Content-Type': MIME[ext] || 'application/octet-stream',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff'
        });
        return fs.createReadStream(file).pipe(res);
      }
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('404');
    }

    // ---- 健康检查
    if (req.method === 'GET' && p === '/api/health') {
      return json(res, 200, { ok: true, version: APP_VERSION });
    }

    // ---- SSE
    if (req.method === 'GET' && p === '/api/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        'Connection': 'keep-alive',
        'X-Accel-Buffering': 'no'
      });
      res.write(': connected\n\n');
      addSseClient(res);
      const hb = setInterval(() => {
        try { res.write(': ping\n\n'); } catch (e) { clearInterval(hb); removeSseClient(res); }
      }, 20000);
      req.on('close', () => { clearInterval(hb); removeSseClient(res); });
      return;
    }

    // ---- 环境
    if (req.method === 'GET' && p === '/api/env') {
      return json(res, 200, await getEnv(u.searchParams.get('force') === '1'));
    }

    // ---- 检查 yt-dlp 更新
    if (req.method === 'GET' && p === '/api/check-update') {
      return json(res, 200, await checkYtdlpUpdate(u.searchParams.get('force') === '1'));
    }

    // ---- 配置
    if (req.method === 'GET' && p === '/api/config') {
      return json(res, 200, loadConfig());
    }
    if (req.method === 'POST' && p === '/api/config') {
      const body = await readJsonBody(req);
      const check = validateConfigPatch(body);
      if (!check.ok) {
        return json(res, 400, { ok: false, error: check.errors.join('；'), errors: check.errors });
      }
      const c = loadConfig();
      Object.assign(c, check.patch);
      ensureDirs();
      saveConfig();
      invalidateEnvCache();
      invalidateProbeCache();
      return json(res, 200, { ok: true, config: c });
    }

    // ---- 代理探测（并行 CONNECT 验证可达性）
    if (req.method === 'GET' && p === '/api/probe-proxy') {
      const verify = u.searchParams.get('verify') !== '0';
      return json(res, 200, { candidates: await probeProxies({ verify }) });
    }

    // ---- 测试网络 / 代理是否可用（显式传入空串时代表测试直连，不被配置代理污染）
    if (req.method === 'POST' && p === '/api/test-network') {
      const body = await readJsonBody(req);
      const proxy = String(body.proxy || '').trim();
      const args = [
        '--simulate', '--no-warnings', '--no-playlist', '--socket-timeout', '12',
        '--print', '%(title)s'
      ];
      args.push(...jsRuntimeArgs());
      args.push(...await potArgList());
      if (proxy) args.unshift('--proxy', proxy);
      const c = loadConfig();
      if (c.userAgent) args.push('--user-agent', c.userAgent);
      args.push('https://www.youtube.com/watch?v=aqz-KE-bpKQ');

      const testEnv = childEnv({ proxyOverride: proxy });
      const r = await runYtdlp(args, 45000, testEnv);
      if (r.code === 0 && r.stdout.trim()) {
        return json(res, 200, {
          ok: true,
          message: proxy ? '代理连接正常，可以访问 YouTube' : '直连正常，可以访问 YouTube',
          sample: r.stdout.trim().split(/\r?\n/)[0]
        });
      }
      const err = (r.stderr || '').split(/\r?\n/).find(l => /ERROR/i.test(l)) || '无法访问 YouTube';
      return json(res, 200, { ok: false, message: err.replace(/^ERROR:\s*/i, '') });
    }

    // ---- 解析单条视频
    if (req.method === 'POST' && p === '/api/probe') {
      const body = await readJsonBody(req);
      const target = String(body.url || '').trim();
      if (!/^https?:\/\//i.test(target)) return json(res, 400, { error: '请输入以 http(s):// 开头的链接' });
      try {
        return json(res, 200, await probeVideo(target, { force: !!body.force }));
      } catch (e) {
        const msg = e.message || String(e);
        const { friendlyError } = require('./lib/errors');
        return json(res, 200, { error: msg, hint: friendlyError(msg) });
      }
    }

    // ---- 轻量解析播放列表
    if (req.method === 'POST' && p === '/api/probe-playlist') {
      const body = await readJsonBody(req);
      const target = String(body.url || '').trim();
      if (!/^https?:\/\//i.test(target)) return json(res, 400, { error: '请输入以 http(s):// 开头的链接' });
      try {
        return json(res, 200, await probePlaylist(target));
      } catch (e) {
        return json(res, 200, { error: e.message || String(e) });
      }
    }

    // ---- 创建下载任务
    if (req.method === 'POST' && p === '/api/download') {
      const body = await readJsonBody(req);
      const items = Array.isArray(body.items) ? body.items : [body];
      const created = [];
      const c = loadConfig();
      for (const it of items) {
        if (!it || !/^https?:\/\//i.test(String(it.url || ''))) continue;
        const t = createTask({
          url: String(it.url),
          title: it.title || String(it.url),
          uploader: it.uploader || '',
          thumbnail: it.thumbnail || '',
          qualityLabel: it.qualityLabel || '',
          kind: it.kind || 'video',
          formatSelector: it.formatSelector || 'bv*+ba/b',
          wantThumbnail: typeof it.wantThumbnail === 'boolean' ? it.wantThumbnail : null
        });
        created.push(publicTask(t));
      }
      if (!created.length) {
        return json(res, 400, { ok: false, error: '没有有效的下载链接' });
      }
      return json(res, 200, { ok: true, count: created.length, tasks: created, downloadDir: c.downloadDir });
    }

    // ---- 任务列表 / 详情 / 操作
    if (req.method === 'GET' && p === '/api/tasks') {
      return json(res, 200, { tasks: listTasks() });
    }
    if (req.method === 'GET' && p === '/api/task') {
      const id = u.searchParams.get('id');
      const t = getTask(id);
      if (!t) return json(res, 404, { error: '任务不存在' });
      return json(res, 200, Object.assign(publicTask(t), { logs: t.logs.slice(-250) }));
    }
    if (req.method === 'POST' && p === '/api/cancel') {
      const body = await readJsonBody(req);
      const t = cancelTask(body.id);
      if (!t) return json(res, 404, { error: '任务不存在' });
      return json(res, 200, { ok: true });
    }
    if (req.method === 'POST' && p === '/api/retry') {
      const body = await readJsonBody(req);
      const t = retryTask(body.id);
      if (!t) return json(res, 404, { error: '任务不存在' });
      return json(res, 200, publicTask(t));
    }
    if (req.method === 'POST' && p === '/api/remove') {
      const body = await readJsonBody(req);
      const r = removeTask(body.id);
      if (!r.ok) return json(res, 400, r);
      return json(res, 200, { ok: true });
    }
    if (req.method === 'POST' && p === '/api/clear-finished') {
      clearFinishedTasks();
      return json(res, 200, { ok: true });
    }

    // ---- 打开文件夹 / 文件
    if (req.method === 'POST' && p === '/api/reveal') {
      const body = await readJsonBody(req);
      const c = loadConfig();
      let target = c.downloadDir;
      const t = body.id ? getTask(body.id) : null;
      let selectFile = '';
      if (t && body.which === 'thumb' && t.thumbnailPath && fs.existsSync(t.thumbnailPath)) {
        selectFile = path.normalize(t.thumbnailPath);
        target = path.dirname(selectFile);
      } else if (t && t.filepath && fs.existsSync(t.filepath)) {
        selectFile = path.normalize(t.filepath);
        target = path.dirname(selectFile);
      } else {
        if (body.dir && fs.existsSync(body.dir)) target = body.dir;
        try { fs.mkdirSync(target, { recursive: true }); } catch (e) {}
      }
      return json(res, 200, openFolder(target, selectFile));
    }

    if (req.method === 'POST' && p === '/api/open-file') {
      const body = await readJsonBody(req);
      const t = body.id ? getTask(body.id) : null;
      const which = body.which || 'video';
      const target = t ? (which === 'thumb' ? t.thumbnailPath : t.filepath) : '';
      if (!target || !fs.existsSync(target)) {
        return json(res, 404, { ok: false, error: '文件不存在' });
      }
      const r = openFile(target);
      return json(res, 200, Object.assign({ file: target }, r));
    }

    // ---- 更新 yt-dlp
    if (req.method === 'POST' && p === '/api/update-ytdlp') {
      const body = await readJsonBody(req);
      return json(res, 200, await performYtdlpUpdate(body.target));
    }

    // ---- 选择目录
    if (req.method === 'POST' && p === '/api/pick-dir') {
      const r = await pickDirectory(loadConfig().downloadDir);
      if (r.ok) {
        const c = loadConfig();
        c.downloadDir = r.dir;
        saveConfig();
        invalidateEnvCache();
      }
      return json(res, 200, r);
    }

    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('404');
  } catch (e) {
    const code = e && e.statusCode ? e.statusCode : 500;
    try { json(res, code, { ok: false, error: (e && e.message) || String(e) }); } catch (err) {}
  }
});

const FALLBACK_PORTS = process.env.PORT
  ? [PORT]
  : [PORT, 18808, 18809, 28808, 38808, 0];
let portIdx = 0;

function listenNextPort() {
  const targetPort = FALLBACK_PORTS[portIdx];
  server.listen(targetPort, '127.0.0.1');
}

server.on('error', e => {
  if (e && e.code === 'EACCES' && portIdx + 1 < FALLBACK_PORTS.length) {
    const failedPort = FALLBACK_PORTS[portIdx];
    portIdx++;
    console.warn(`[!] 端口 ${failedPort} 被系统保留或无权绑定（EACCES），尝试备用端口 ${FALLBACK_PORTS[portIdx] || '随机'}…`);
    return listenNextPort();
  }
  if (e && e.code === 'EADDRINUSE') {
    const usedPort = FALLBACK_PORTS[portIdx] || PORT;
    console.error(`\n[!] 端口 ${usedPort} 已被占用。可能是本程序已在运行。`);
    console.error(`    请打开浏览器访问 http://127.0.0.1:${usedPort}/`);
    console.error(`    或设置环境变量 PORT 换一个端口启动。\n`);
  } else {
    console.error('[!] 服务启动失败：', e && e.message);
  }
  process.exit(1);
});

ensureDirs();
loadHistory();

server.on('listening', async () => {
  const actualPort = server.address().port;
  await ensurePotService().catch(() => false);
  warmupPotScript();

  const env = await getEnv(true);
  const line = '─'.repeat(56);
  console.log(`\n${line}`);
  console.log(`  YouTube 下载器 v${APP_VERSION}  已启动`);
  console.log(line);
  console.log(`  地址      http://127.0.0.1:${actualPort}/`);
  console.log(`  yt-dlp    ${env.ytdlp.ok ? env.ytdlp.version : '未找到（缺少 bin/yt-dlp.exe）'}`);
  console.log(`  ffmpeg    ${env.ffmpeg.ok ? env.ffmpeg.version : '未找到（缺少 bin/ffmpeg.exe）'}`);
  console.log(`  防 403    ${env.pot.ok
    ? (env.pot.mode === 'script' ? '已就绪（本地生成令牌，不受代理影响）' : '已就绪（本地服务）')
    : '未就绪！YouTube 可能只给 360p'}`);
  console.log(`  代理      ${env.proxy || '未设置（国内网络需配置代理才能访问 YouTube）'}`);
  console.log(`  保存到    ${env.downloadDir}`);
  console.log(`${line}\n`);
  console.log('  按 Ctrl+C 可停止服务。\n');

  if (!process.argv.includes('--no-open')) {
    try {
      spawn('cmd', ['/c', 'start', '', `http://127.0.0.1:${actualPort}/`], {
        detached: true, windowsHide: true, stdio: 'ignore'
      }).unref();
    } catch (e) {}
  }
});

listenNextPort();

function handleExit() {
  console.log('\n正在停止服务…');
  shutdownTasks();
  process.exit(0);
}

process.on('SIGINT', handleExit);
process.on('SIGTERM', handleExit);
