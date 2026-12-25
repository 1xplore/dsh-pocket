// dsh-pocket 设置页签 RPC 契约（client 与 host 共享）
export const POCKET_RPC_CHANNEL = '/dsh-pocket';
export const MOBILE_RIGHTBAR_ATTRIBUTE = 'data-dsh-pocket-mobile-rightbar';
export const MOBILE_RIGHTBAR_EVENT = 'dsh-pocket:mobile-rightbar';

export const POCKET_ENDPOINTS = Object.freeze({
  status: 'pocket.status',
  tunnelStart: 'tunnel.start',
  tunnelStop: 'tunnel.stop',
  tunnelSetConfig: 'tunnel.setConfig',
  version: 'pocket.version',
  update: 'pocket.update',
  restart: 'pocket.restart',
  lanTokenRefresh: 'token.lanRefresh',
  lanAuthSetEnabled: 'lanAuth.setEnabled',
  lanSetOverride: 'lan.setOverride',
  lanSetEnabled: 'lan.setEnabled',
  mobileRightbarSetEnabled: 'mobile.rightbar.setEnabled',
  pinSetCustom: 'pin.setCustom',
  pocketReset: 'pocket.reset',
});

/** 旧 host 没有自建中转字段时的默认配置，保证新前端可以安全读取嵌套字段。 */
export const DEFAULT_TUNNEL_CONFIG = Object.freeze({
  mode: 'quick',
  hostname: '',
  tokenSet: false,
  selfhost: Object.freeze({ publicUrl: '', sshTarget: '', sshPort: 22, identityFile: '', remotePort: 18081 }),
});

/** 语义化版本比较：a > b 返回正数，相等 0，a < b 负数（数字段 + 预发布后缀）。 */
export function compareVersions(a, b) {
  const pa = String(a).replace(/^[vV]/, '').split('.');
  const pb = String(b).replace(/^[vV]/, '').split('.');
  for (let i = 0; i < 3; i++) {
    const x = parseInt(pa[i], 10) || 0;
    const y = parseInt(pb[i], 10) || 0;
    if (x !== y) return x - y;
  }
  // 数字段相等：无预发布后缀的更新；都有后缀时按段比较（alpha < beta < rc…，
  // 数字段按数值：rc.9 < rc.10）
  const aPre = String(a).replace(/^[vV]/, '').match(/-.*$/)?.[0] ?? '';
  const bPre = String(b).replace(/^[vV]/, '').match(/-.*$/)?.[0] ?? '';
  if (!aPre && !bPre) return 0;
  if (!aPre) return 1;
  if (!bPre) return -1;
  // 逐段比较：数字段按数值、文本段按字典序
  const aParts = aPre.slice(1).split('.');
  const bParts = bPre.slice(1).split('.');
  const len = Math.max(aParts.length, bParts.length);
  for (let i = 0; i < len; i++) {
    const ax = aParts[i] ?? '';
    const bx = bParts[i] ?? '';
    if (ax === bx) continue;
    const aNum = /^\d+$/.test(ax);
    const bNum = /^\d+$/.test(bx);
    if (aNum && bNum) return Number(ax) - Number(bx); // 数值比较
    if (aNum) return 1; // 数字段 > 文本段
    if (bNum) return -1;
    return ax < bx ? -1 : 1; // 字典序
  }
  return 0;
}

/** 浏览器可见的状态字段（无敏感信息；含二维码 data URL）。 */
export function redactStatus(s) {
  return {
    proxyRunning: s?.proxyRunning === true,
    proxyPort: s?.proxyPort ?? null,
    lanUrl: s?.lanUrl ?? null,
    lanQr: s?.lanQr ?? null,
    lanCandidates: Array.isArray(s?.lanCandidates) ? s.lanCandidates : [],
    lanIpOverride: s?.lanIpOverride ?? '',
    tunnelRunning: s?.tunnelRunning === true,
    tunnelUrl: s?.tunnelUrl ?? null,
    tunnelActiveMode: s?.tunnelActiveMode ?? null,
    tunnelActiveConfig: s?.tunnelActiveConfig ?? null,
    tunnelQr: s?.tunnelQr ?? null,
    tunnelState: s?.tunnelState ?? { phase: 'idle' },
    // 就绪度快照（自愈排障用；只有计数/时间戳/错误文案，无敏感信息）
    tunnelHealth: s?.tunnelHealth ?? null,
    tunnelConfig: s?.tunnelConfig ?? DEFAULT_TUNNEL_CONFIG,
    dshPort: s?.dshPort ?? null,
  };
}

/**
 * 推导“实际正在运行的模式/配置是否已落后于已保存配置”。
 * - 新 host 提供 tunnelActiveMode / tunnelActiveConfig，可精确比较多台自建入口/端口/私钥路径；
 * - 旧 host 缺字段时用 trycloudflare.com 恢复 quick 推断（避免把运行中的随机隧道误认成新配置）。
 */
export function tunnelRunState(status) {
  const tunnelUrl = status?.tunnelUrl ?? null;
  const config = status?.tunnelConfig ?? DEFAULT_TUNNEL_CONFIG;
  const selfhost = config.selfhost ?? DEFAULT_TUNNEL_CONFIG.selfhost;
  const urlSaysQuick = /^https:\/\/[^/]+\.trycloudflare\.com(?::\d+)?(?:\/|$)/i.test(tunnelUrl ?? '');
  const runningMode = tunnelUrl
    ? (status?.tunnelActiveMode ?? (urlSaysQuick ? 'quick' : config.mode))
    : null;
  const activeConfig = status?.tunnelActiveConfig ?? null;
  let configChanged = false;
  if (tunnelUrl && activeConfig?.mode === config.mode) {
    if (config.mode === 'selfhost') {
      configChanged = ['publicUrl', 'sshTarget', 'sshPort', 'identityFile', 'remotePort']
        .some((key) => activeConfig.selfhost?.[key] !== selfhost[key]);
    } else if (config.mode === 'named') {
      configChanged = activeConfig.hostname !== config.hostname;
    }
  }
  return {
    runningMode,
    configChanged,
    takeEffect: Boolean(tunnelUrl && ((runningMode && runningMode !== config.mode) || configChanged)),
  };
}
