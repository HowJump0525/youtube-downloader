'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');

// 使用独立临时目录，避免污染工作区 config.json 和 data/tasks.json
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'ytdl-test-'));
const TMP_DATA = path.join(TMP_ROOT, 'data');
const TMP_DL = path.join(TMP_ROOT, 'downloads');
const TMP_CFG = path.join(TMP_ROOT, 'config.json');
fs.mkdirSync(TMP_DATA, { recursive: true });
fs.mkdirSync(TMP_DL, { recursive: true });

process.env.YTDL_DATA_DIR = TMP_DATA;
process.env.YTDL_CONFIG_PATH = TMP_CFG;

const { validateConfigPatch, migrateConfig, loadConfig, saveConfig } = require('../lib/config');
const { isFatalError, isBotCheck, friendlyError } = require('../lib/errors');
const { buildFormatList, assessQuality } = require('../lib/formats');
const { buildArgs, handleLine, findProducedFile, extractVideoId } = require('../lib/tasks');

after(() => {
  try { fs.rmSync(TMP_ROOT, { recursive: true, force: true }); } catch (e) {}
});

describe('Config validation & migration', () => {
  it('validates and clamps config fields cleanly', () => {
    const res = validateConfigPatch({
      concurrency: 99,
      mergeContainer: 'MKV',
      cookiesFromBrowser: 'Chrome',
      proxy: 'http://127.0.0.1:7890',
      rateLimit: '5M',
      userAgent: 'CustomUA/1.0',
      preferHighQuality: 1
    });
    assert.equal(res.ok, true);
    assert.equal(res.patch.concurrency, 6);
    assert.equal(res.patch.mergeContainer, 'mkv');
    assert.equal(res.patch.cookiesFromBrowser, 'chrome');
    assert.equal(res.patch.proxy, 'http://127.0.0.1:7890');
    assert.equal(res.patch.rateLimit, '5M');
    assert.equal(res.patch.userAgent, 'CustomUA/1.0');
    assert.equal(res.patch.preferHighQuality, true);
  });

  it('rejects invalid proxy, container, and rateLimit', () => {
    const res = validateConfigPatch({
      proxy: 'ftp://invalid',
      mergeContainer: 'avi',
      rateLimit: 'abc'
    });
    assert.equal(res.ok, false);
    assert.equal(res.errors.length, 3);
  });

  it('migrates legacy 403-prone playerClient lists to empty', () => {
    const migrated = migrateConfig({ playerClient: 'tv, web_safari, mweb', concurrency: 2 });
    assert.equal(migrated.playerClient, '');
    const custom = migrateConfig({ playerClient: 'ios,android', concurrency: 2 });
    assert.equal(custom.playerClient, 'ios,android');
  });
});

describe('Error classification & friendly translation', () => {
  it('classifies bot check and fatal errors accurately', () => {
    assert.equal(isBotCheck("Sign in to confirm you're not a bot"), true);
    assert.equal(isFatalError('Unsupported URL: https://example.com'), true);
    assert.equal(isFatalError('Unable to download API page: [WinError 10061] 由于目标计算机积极拒绝，无法连接。'), true);
    assert.equal(isFatalError('bgutil generate_once script timed out'), false);
    assert.match(friendlyError('HTTP Error 403: Forbidden'), /403/);
    assert.match(friendlyError('Unable to download API page: [WinError 10061]'), /代理/);
    assert.equal(friendlyError('some unknown glitch'), '');
  });
});

describe('Format grouping & quality assessment', () => {
  it('groups video formats by height and detects degraded 360p fallback', () => {
    const degradedInfo = {
      formats: [
        { format_id: '18', ext: 'mp4', height: 360, width: 640, vcodec: 'avc1', acodec: 'mp4a', tbr: 427 },
        { format_id: 'sb0', ext: 'mhtml', format_note: 'storyboard' }
      ]
    };
    const { groups } = buildFormatList(degradedInfo);
    assert.equal(groups.length, 1);
    assert.equal(groups[0].height, 360);
    const q = assessQuality(degradedInfo, groups);
    assert.equal(q.degraded, true);

    const fullInfo = {
      formats: [
        { format_id: '137', ext: 'mp4', height: 1080, width: 1920, fps: 60, vcodec: 'avc1.64002a', acodec: 'none', tbr: 4000 },
        { format_id: '248', ext: 'webm', height: 1080, width: 1920, fps: 60, vcodec: 'vp9', acodec: 'none', tbr: 3200 },
        { format_id: '140', ext: 'm4a', vcodec: 'none', acodec: 'mp4a.40.2', abr: 128 }
      ]
    };
    const fullRes = buildFormatList(fullInfo);
    assert.equal(fullRes.groups[0].width, 1920);
    assert.equal(fullRes.audioOnly.length, 1);
    assert.equal(assessQuality(fullInfo, fullRes.groups).degraded, false);
  });
});

describe('yt-dlp argument building & line/file handling', () => {
  before(() => {
    const c = loadConfig();
    c.downloadDir = TMP_DL;
    c.userAgent = 'TestAgent/2.0';
    c.playerClient = '';
    c.preferHighQuality = false;
    saveConfig();
  });

  it('preserves original-audio-first sorting and bv selector invariants', () => {
    const args = buildArgs({
      url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      formatSelector: 'HEIGHT:1080AUDIO',
      wantThumbnail: true
    });
    const fIdx = args.indexOf('-f');
    const sIdx = args.indexOf('-S');
    assert.notEqual(fIdx, -1);
    assert.notEqual(sIdx, -1);
    assert.equal(args[fIdx + 1], 'bv[height<=1080]+ba[language_preference>0]/bv[height<=1080]+ba/b[height<=1080]');
    assert.match(args[sIdx + 1], /^res:1080,vcodec:h264,lang,acodec:aac,br$/);
    assert.ok(args.includes('--user-agent'));
    assert.ok(args.includes('TestAgent/2.0'));
    assert.ok(args.includes('--convert-thumbnails'));
  });

  it('parses FILEPATH, multi-stream progress, and clean ERROR lines', () => {
    const t = {
      id: 'abc123',
      url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      kind: 'video',
      formatSelector: 'HEIGHT:1080AUDIO',
      status: 'running',
      stage: '',
      percent: 0,
      speed: null,
      eta: null,
      downloaded: 0,
      total: 0,
      filepath: '',
      error: '',
      logs: [],
      _streamIndex: 0
    };
    handleLine(t, '[download] Destination: ' + path.join(TMP_DL, 'video.f137.mp4'));
    handleLine(t, 'DL:downloading|500|1000|1000|250|2');
    assert.equal(t.stage, '下载视频流 (1/2)');
    assert.equal(t.percent, 50);

    handleLine(t, '[download] Destination: ' + path.join(TMP_DL, 'video.f140.m4a'));
    handleLine(t, 'DL:downloading|200|400|400|100|2');
    assert.equal(t.stage, '下载音轨流 (2/2)');

    const finalOut = path.join(TMP_DL, 'Rick [dQw4w9WgXcQ].mp4');
    fs.writeFileSync(finalOut, 'dummy');
    handleLine(t, 'FILEPATH:' + finalOut);
    assert.equal(t.filepath, finalOut);
    assert.equal(findProducedFile(t), path.normalize(finalOut));
    assert.equal(extractVideoId(t.url), 'dQw4w9WgXcQ');

    handleLine(t, 'ERROR: HTTP Error 403: Forbidden');
    assert.equal(t.error, 'HTTP Error 403: Forbidden');
  });

  it('excludes intermediate .fXXX fragments in findProducedFile', () => {
    const frag = path.join(TMP_DL, 'Sample [aaaaaaaaaaa].f140-19.m4a');
    fs.writeFileSync(frag, 'partial');
    const produced = findProducedFile({
      id: 'other1',
      url: 'https://www.youtube.com/watch?v=aaaaaaaaaaa',
      filepath: '',
      createdAt: Date.now()
    });
    assert.notEqual(produced, path.normalize(frag));
  });
});

describe('HTTP Server integration', () => {
  let proc;
  let port;

  function reqJson(method, urlPath, body) {
    return new Promise((resolve, reject) => {
      const payload = body !== undefined ? JSON.stringify(body) : null;
      const req = http.request({
        host: '127.0.0.1',
        port,
        path: urlPath,
        method,
        headers: payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}
      }, res => {
        let raw = '';
        res.on('data', d => { raw += d; });
        res.on('end', () => {
          let json = null;
          try { json = JSON.parse(raw); } catch (e) { json = raw; }
          resolve({ status: res.statusCode, body: json });
        });
      });
      req.on('error', reject);
      if (payload) req.write(payload);
      req.end();
    });
  }

  before(async () => {
    port = 18808 + Math.floor(Math.random() * 1000);
    proc = spawn(process.execPath, [path.resolve(__dirname, '../server.js'), '--no-open'], {
      cwd: path.resolve(__dirname, '..'),
      env: Object.assign({}, process.env, {
        PORT: String(port),
        YTDL_DATA_DIR: TMP_DATA,
        YTDL_CONFIG_PATH: TMP_CFG
      }),
      stdio: ['ignore', 'pipe', 'pipe']
    });

    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      try {
        const r = await reqJson('GET', '/api/health');
        if (r.status === 200 && r.body && r.body.ok) return;
      } catch (e) {}
      await new Promise(r => setTimeout(r, 200));
    }
    throw new Error('Server failed to become healthy within 15s');
  });

  after(() => {
    if (proc) {
      try { proc.kill(); } catch (e) {}
    }
  });

  it('serves index.html and blocks path traversal', async () => {
    const home = await reqJson('GET', '/');
    assert.equal(home.status, 200);
    assert.match(String(home.body), /YouTube 下载器/);

    const travBackslash = await reqJson('GET', '/..%5cpackage.json');
    assert.equal(travBackslash.status, 403);

    const travEncoded = await reqJson('GET', '/%2e%2e/package.json');
    assert.ok(travEncoded.status === 403 || travEncoded.status === 404);

    const travPlain = await reqJson('GET', '/../package.json');
    assert.ok(travPlain.status === 403 || travPlain.status === 404);
  });

  it('validates config updates and handles download/cancel/remove flow', async () => {
    const badCfg = await reqJson('POST', '/api/config', { mergeContainer: 'invalid' });
    assert.equal(badCfg.status, 400);
    assert.equal(badCfg.body.ok, false);

    const goodCfg = await reqJson('POST', '/api/config', { downloadDir: TMP_DL, concurrency: 3 });
    assert.equal(goodCfg.status, 200);
    assert.equal(goodCfg.body.config.concurrency, 3);

    const badDl = await reqJson('POST', '/api/download', { url: 'not-a-url' });
    assert.equal(badDl.status, 400);

    const dl = await reqJson('POST', '/api/download', {
      url: 'https://www.youtube.com/watch?v=aqz-KE-bpKQ',
      title: 'Test Clip',
      qualityLabel: '1080p',
      formatSelector: 'HEIGHT:1080AUDIO',
      wantThumbnail: true
    });
    assert.equal(dl.status, 200);
    assert.equal(dl.body.ok, true);
    assert.equal(dl.body.count, 1);

    const taskId = dl.body.tasks[0].id;
    await reqJson('POST', '/api/cancel', { id: taskId });
    const detail = await reqJson('GET', '/api/task?id=' + taskId);
    assert.equal(detail.status, 200);
    assert.ok(Array.isArray(detail.body.logs));
  });
});
