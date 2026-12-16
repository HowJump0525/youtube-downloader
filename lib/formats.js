'use strict';

const { loadConfig } = require('./config');

function pickNum(...vals) {
  for (const v of vals) {
    if (typeof v === 'number' && Number.isFinite(v)) return v;
  }
  return null;
}

function slimFormat(f) {
  return {
    format_id: f.format_id,
    ext: f.ext,
    height: f.height || null,
    width: f.width || null,
    fps: f.fps || null,
    vcodec: f.vcodec && f.vcodec !== 'none' ? f.vcodec : null,
    acodec: f.acodec && f.acodec !== 'none' ? f.acodec : null,
    tbr: pickNum(f.tbr),
    vbr: pickNum(f.vbr),
    abr: pickNum(f.abr),
    asr: f.asr || null,
    audio_channels: f.audio_channels || null,
    filesize: pickNum(f.filesize, f.filesize_approx),
    filesize_exact: !!f.filesize,
    format_note: f.format_note || '',
    dynamic_range: f.dynamic_range || null,
    language: f.language || null,
    protocol: f.protocol || '',
    container: f.container || null
  };
}

function codecShort(v) {
  if (!v) return '';
  const s = String(v).toLowerCase();
  if (s.startsWith('avc') || s.startsWith('h264')) return 'H.264';
  if (s.startsWith('vp9') || s.startsWith('vp09')) return 'VP9';
  if (s.startsWith('av01') || s.startsWith('av1')) return 'AV1';
  if (s.startsWith('hev') || s.startsWith('h265')) return 'HEVC';
  if (s.startsWith('vp8')) return 'VP8';
  return String(v).split('.')[0].toUpperCase();
}

function codecRank(vcodec, preferHigh) {
  const c = codecShort(vcodec);
  if (preferHigh) {
    const order = { AV1: 0, VP9: 1, 'H.264': 2, HEVC: 3 };
    return order[c] !== undefined ? order[c] : 9;
  }
  const order = { 'H.264': 0, HEVC: 1, VP9: 2, AV1: 3 };
  return order[c] !== undefined ? order[c] : 9;
}

function buildFormatList(info) {
  const c = loadConfig();
  const raw = (info.formats || []).filter(
    f => f.ext !== 'mhtml' && !String(f.format_note || '').toLowerCase().includes('storyboard')
  );
  const all = raw.map(slimFormat);

  const progressive = all.filter(f => f.vcodec && f.acodec);
  const videoOnly = all.filter(f => f.vcodec && !f.acodec);
  const audioOnly = all.filter(f => !f.vcodec && f.acodec);

  const byHeight = new Map();
  const groupVideo = (arr) => {
    for (const f of arr) {
      const key = f.height || 0;
      if (!byHeight.has(key)) byHeight.set(key, []);
      byHeight.get(key).push(f);
    }
  };
  groupVideo(videoOnly);
  groupVideo(progressive);

  const groups = [];
  for (const [height, list] of byHeight.entries()) {
    list.sort((a, b) => {
      const r = codecRank(a.vcodec, c.preferHighQuality) - codecRank(b.vcodec, c.preferHighQuality);
      if (r !== 0) return r;
      return (b.tbr || 0) - (a.tbr || 0);
    });
    const hasAudio = list.some(f => f.acodec);
    const fpsMax = Math.max(...list.map(f => f.fps || 0));
    const hdr = list.some(f => f.dynamic_range && f.dynamic_range !== 'SDR');
    const firstWidth = (list.find(f => f.width) || {}).width || null;
    groups.push({
      height,
      width: firstWidth,
      fpsMax,
      hasAudio,
      hdr,
      formats: list,
      withAudio: list.filter(f => f.acodec),
      videoOnly: list.filter(f => !f.acodec)
    });
  }
  groups.sort((a, b) => b.height - a.height);

  // 原声/默认音轨优先，其次才是高码率（与下载端保持一致）
  audioOnly.sort((a, b) => (b.abr || b.tbr || 0) - (a.abr || a.tbr || 0));

  return { groups, audioOnly };
}

function assessQuality(info, groups) {
  const fmts = info.formats || [];
  const videoOnly = fmts.filter(
    f => f.vcodec && f.vcodec !== 'none' && (!f.acodec || f.acodec === 'none')
  );
  const heights = groups.map(g => g.height || 0);
  const maxH = heights.length ? Math.max(...heights) : 0;
  const videoCount = groups.reduce((a, g) => a + g.formats.filter(f => f.vcodec).length, 0);
  const degraded = videoOnly.length === 0 && maxH > 0 && maxH <= 360;
  return { degraded, maxH, videoCount, videoOnlyCount: videoOnly.length };
}

module.exports = {
  slimFormat,
  codecShort,
  codecRank,
  buildFormatList,
  assessQuality
};
