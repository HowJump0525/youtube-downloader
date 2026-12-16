'use strict';

function isFatalError(msg) {
  const s = String(msg || '');
  // PO Token 生成脚本抖动不算致命，允许重试
  if (/generate_once|bgutil|youtubepot/i.test(s)) return false;

  return /getaddrinfo|name resolution|unable to download (?:web|api )?page|unable to connect|connection refused|connection reset|connection aborted|timed out|timeout|proxy|tunnel|ssl|certificate|remote end closed|network is unreachable|no route to host|10061|积极拒绝|transporterror|unsupported url|is not a valid url|incomplete youtube id|unavailable|not available|private video|members-only|ineligible/i.test(s);
}

function isBotCheck(msg) {
  return /sign in to confirm|not a bot|confirm you.{0,3}re not a bot/i.test(String(msg || ''));
}

function friendlyError(raw) {
  const s = String(raw || '');
  if (isBotCheck(s)) {
    return 'YouTube 要求登录验证（机器人风控）。\n'
      + '· 先到「设置 → 组件与更新」里点「立即更新」升级 yt-dlp（旧版最易触发风控）；\n'
      + '· 程序也会自动退避后重试几次；\n'
      + '· 若更新后仍失败，多半是代理出口 IP 被 Google 标记，请切换代理节点；\n'
      + '· 最后手段：在「设置 → 网络与风控」选一个已登录 YouTube 的浏览器读取 cookies（读取前先完全退出该浏览器）。';
  }
  if (/\b403\b|forbidden/i.test(s)) {
    return '取流被拒绝（403）：YouTube 拒绝下发部分视频流。\n'
      + '程序已自动切换到「交给 yt-dlp 自选客户端」重试过，若仍失败可依次排查：\n'
      + '· 确保「设置 → YouTube 客户端组合」保持留空（写死客户端组合是 403 的头号原因）；\n'
      + '· 切换一个代理节点（出口 IP 被限流时表现相同）；\n'
      + '· 更新 yt-dlp 到最新稳定版。';
  }
  if (/unsupported url|is not a valid url|incomplete youtube id/i.test(s)) {
    return '链接格式不对：看起来不是有效的视频地址，请复制完整的 YouTube 链接再试。';
  }
  if (/video unavailable|this video is unavailable|private video|members-only|ineligible|not available/i.test(s)) {
    return '这个视频当前不可下载：可能已被删除、设为私享、限制地区或需要会员权限。';
  }
  if (/timed out|unable to download (?:web|api )?page|unable to connect|proxy|tunnel|getaddrinfo|connection|10061|积极拒绝|refused|transporterror/i.test(s)) {
    return '网络连不上 YouTube。\n'
      + '· 请确认代理软件已启动且节点连通；\n'
      + '· 到「设置 → 网络与风控」点击「自动探测」并测试网络连通。';
  }
  return '';
}

module.exports = {
  isFatalError,
  isBotCheck,
  friendlyError
};
