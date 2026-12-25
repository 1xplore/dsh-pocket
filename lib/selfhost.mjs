// 自建中转连接器：通过系统 OpenSSH 客户端建立反向端口转发。
//
// 公网入口（例如 https://pocket.example.com）由用户自己的服务器提供：
//   浏览器 → 自有服务器 nginx/HTTPS → 服务器回环端口 → SSH -R → 本机 dsh-pocket 代理。
//
// 插件只负责本机 SSH 子进程的生命周期；服务器、DNS、证书和 nginx 由用户按
// docs/SELF-HOSTED.md 配置。SSH 私钥不经过插件，也不写入设置文件。

import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const SELFHOST_DEFAULTS = Object.freeze({
  publicUrl: '',
  sshTarget: '',
  sshPort: 22,
  identityFile: '',
  remotePort: 18081,
});

const STARTUP_OUTPUT_MAX = 64 * 1024;
const SSH_READY_RE = /(?:remote forward success for:|forwarding_success: all expected forwarding replies received)/i;

/** 校验自建入口 URL：必须是 HTTPS origin，不接受路径/查询/账号信息。空值表示尚未配置。 */
export function normalizeSelfhostPublicUrl(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return '';
  let u;
  try { u = new URL(raw); } catch { throw new Error('公网入口 URL 格式不对（示例：https://pocket.example.com） | invalid self-hosted public URL (example: https://pocket.example.com)'); }
  if (u.protocol !== 'https:') throw new Error('公网入口必须使用 HTTPS | self-hosted public URL must use HTTPS');
  if (u.username || u.password) throw new Error('公网入口 URL 不能包含账号或密码 | public URL must not contain credentials');
  if (u.search || u.hash || (u.pathname && u.pathname !== '/')) throw new Error('公网入口只填写源站地址，不要带路径或查询参数 | enter the public origin only (no path, query or fragment)');
  if (!u.hostname) throw new Error('公网入口 URL 缺少主机名 | public URL is missing a hostname');
  return u.origin;
}

/** 校验 SSH 目标：user@host、host 或 ~/.ssh/config 里的别名；拒绝选项注入和空白。 */
export function normalizeSelfhostTarget(value) {
  const v = String(value ?? '').trim();
  if (!v) return '';
  if (v.length > 255 || /[\s\x00-\x1f\x7f]/.test(v) || v.startsWith('-')) {
    throw new Error('SSH 目标格式不对（示例：admin@your-server.com） | invalid SSH target (example: admin@your-server.com)');
  }
  if (!/^[A-Za-z0-9_.@:-]+$/.test(v)) {
    throw new Error('SSH 目标只支持 user@host、host 或 SSH 配置别名 | SSH target must be user@host, host, or an SSH config alias');
  }
  if (v.includes('@')) {
    const parts = v.split('@');
    if (parts.length !== 2 || !parts[0] || !parts[1]) {
      throw new Error('SSH 目标格式不对（示例：admin@your-server.com） | invalid SSH target (example: admin@your-server.com)');
    }
  }
  return v;
}

function portError(labelZh, labelEn) {
  return new Error(`${labelZh}必须是 1–65535 的整数 | ${labelEn} must be an integer from 1 to 65535`);
}

function normalizePort(value, fallback, labelZh, labelEn) {
  if (value === '' || value === null || value === undefined) return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 65535) throw portError(labelZh, labelEn);
  return n;
}

/** 展开 ~ 路径；不做存在性检查（由 ssh 启动失败时给出具体原因）。 */
export function normalizeSelfhostIdentityFile(value) {
  let v = String(value ?? '').trim();
  if (!v) return '';
  if (/[\x00\r\n]/.test(v)) throw new Error('私钥路径不能包含换行 | identity file path cannot contain newlines');
  if (v === '~') v = homedir();
  else if (v.startsWith('~/') || v.startsWith('~\\')) v = join(homedir(), v.slice(2));
  return v;
}

/** 把来自设置/RPC 的原始字段归一化成完整配置；空字段保持为空，端口缺失时取默认值。 */
export function normalizeSelfhostConfig(raw = {}) {
  const r = raw && typeof raw === 'object' ? raw : {};
  return {
    publicUrl: normalizeSelfhostPublicUrl(r.publicUrl ?? ''),
    sshTarget: normalizeSelfhostTarget(r.sshTarget ?? ''),
    sshPort: normalizePort(r.sshPort ?? SELFHOST_DEFAULTS.sshPort, SELFHOST_DEFAULTS.sshPort, 'SSH 端口', 'SSH port'),
    identityFile: normalizeSelfhostIdentityFile(r.identityFile ?? ''),
    remotePort: normalizePort(r.remotePort ?? SELFHOST_DEFAULTS.remotePort, SELFHOST_DEFAULTS.remotePort, '服务器回环端口', 'server loopback port'),
  };
}

/** 启动前检查必填项，给出比 ssh 原始报错更容易理解的提示。 */
export function assertSelfhostReady(config) {
  const cfg = normalizeSelfhostConfig(config);
  if (!cfg.publicUrl) throw new Error('请先配置自建中转公网入口 URL | configure the self-hosted public URL first');
  if (!cfg.sshTarget) throw new Error('请先配置 SSH 目标（如 admin@your-server.com） | configure the SSH target first (e.g. admin@your-server.com)');
  return cfg;
}

/** 生成 OpenSSH 参数；不含二进制名，便于测试选项顺序与注入边界。 */
export function buildSelfhostSshArgs(config, { localPort } = {}) {
  const cfg = normalizeSelfhostConfig(config);
  if (!cfg.sshTarget) throw new Error('缺少 SSH 目标（示例：admin@your-server.com） | missing SSH target (example: admin@your-server.com)');
  if (!Number.isInteger(localPort) || localPort < 1 || localPort > 65535) throw new Error('本地代理端口无效 | invalid local proxy port');
  const args = [
    '-N', '-T', '-v',
    '-o', 'BatchMode=yes',
    '-o', 'ExitOnForwardFailure=yes',
    '-o', 'ServerAliveInterval=20',
    '-o', 'ServerAliveCountMax=3',
    '-o', 'ConnectTimeout=15',
    // 首次连接 TOFU（写入 known_hosts），之后主机密钥变更仍会被拒绝。
    '-o', 'StrictHostKeyChecking=accept-new',
    '-o', 'Compression=no',
    '-p', String(cfg.sshPort),
  ];
  if (cfg.identityFile) args.push('-o', 'IdentitiesOnly=yes', '-i', cfg.identityFile);
  args.push('-R', `127.0.0.1:${cfg.remotePort}:127.0.0.1:${localPort}`, cfg.sshTarget);
  return args;
}

/** 从 ssh -v 输出中提取对用户有意义的错误；丢弃 debug/安全警告行并限制长度。 */
export function summarizeSshFailure(text, { maxLength = 500 } = {}) {
  const lines = String(text ?? '')
    .replace(/\u001b\[[0-9;]*m/g, '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .filter((line) => !/^debug\d*:/i.test(line))
    .filter((line) => !/^\*\* (?:WARNING|This session|The server may)/.test(line))
    .filter((line) => !/^Authenticated to /i.test(line))
    .filter((line) => !/^Warning: Permanently added /i.test(line));
  const useful = lines.slice(-4).join(' / ');
  return useful.length > maxLength ? useful.slice(-maxLength) : useful;
}

function killChild(child) {
  try { child.kill(); } catch { /* 已退出 */ }
  const alreadyExited = child.exitCode != null || child.signalCode != null;
  const exited = alreadyExited ? Promise.resolve() : new Promise((resolve) => child.once('exit', resolve));
  const timer = setTimeout(() => {
    try { child.kill('SIGKILL'); } catch { /* 已退出/无权限 */ }
  }, 3000);
  timer.unref?.();
  child.once('exit', () => clearTimeout(timer));
  return exited;
}

/**
 * 启动 SSH 反向隧道。只有看到 OpenSSH 的 “remote forward success” 日志才 resolve，
 * 避免端口占用/认证失败/连接超时被误报为已就绪。
 *
 * @param {object} opts
 * @param {object} opts.config 自建中转配置
 * @param {number} opts.port 本机 dsh-pocket 代理端口
 * @param {string} [opts.binary='ssh'] SSH 可执行文件
 * @param {AbortSignal} [opts.signal]
 * @param {(phase:string)=>void} [opts.onPhase]
 * @param {number} [opts.startupTimeoutMs=20000]
 * @param {typeof spawn} [opts.spawnImpl] 测试注入
 */
export async function startSelfhostTunnel({ config, port, binary = 'ssh', signal, onPhase = () => {}, startupTimeoutMs = 20_000, spawnImpl = spawn } = {}) {
  const cfg = assertSelfhostReady(config);
  const args = buildSelfhostSshArgs(cfg, { localPort: port });
  if (signal?.aborted) throw new Error('已取消 | cancelled');
  onPhase('starting');
  let child;
  try {
    child = spawnImpl(binary, args, { stdio: ['ignore', 'pipe', 'pipe'], env: process.env, windowsHide: true });
  } catch (err) {
    throw new Error(`SSH 启动失败：${err?.message ?? err} | failed to start SSH: ${err?.message ?? err}`);
  }

  return await new Promise((resolve, reject) => {
    let output = '';
    let settled = false;
    let timer = null;
    const exitListeners = new Set();

    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener?.('abort', onAbort);
      child.stderr?.off?.('data', onData);
      child.stdout?.off?.('data', onData);
    };
    const onData = (chunk) => {
      output = (output + String(chunk)).slice(-STARTUP_OUTPUT_MAX);
      if (settled) return;
      if (SSH_READY_RE.test(output)) finishReady();
    };
    const finishReady = () => {
      if (settled) return;
      settled = true;
      cleanup();
      // 不保留 -v 调试输出；就绪后持续消费管道，避免写满后阻塞 ssh。
      child.stdout?.resume?.();
      child.stderr?.resume?.();
      onPhase('ready');
      resolve({
        url: cfg.publicUrl,
        kind: 'selfhost',
        kill: () => killChild(child),
        onExit: (cb) => {
          exitListeners.add(cb);
          return () => exitListeners.delete(cb);
        },
      });
    };
    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      killChild(child);
      reject(err);
    };
    const onAbort = () => fail(new Error('已取消 | cancelled'));

    child.once('error', (err) => {
      if (settled) return;
      const msg = err?.code === 'ENOENT'
        ? '找不到 SSH 客户端（ssh）。请先安装 OpenSSH 客户端 | SSH client (ssh) not found. Install OpenSSH first'
        : `SSH 启动失败：${err?.message ?? err} | failed to start SSH: ${err?.message ?? err}`;
      fail(new Error(msg));
    });
    child.once('exit', (code) => {
      if (!settled) {
        const detail = summarizeSshFailure(output);
        fail(new Error(`SSH 反向隧道启动失败（code=${code}）${detail ? '：' + detail : ''} | self-hosted SSH tunnel failed (code=${code})${detail ? ': ' + detail : ''}`));
        return;
      }
      for (const cb of [...exitListeners]) {
        try { cb(code); } catch { /* 隔离监听者错误 */ }
      }
    });
    child.stdout?.on?.('data', onData);
    child.stderr?.on?.('data', onData);
    signal?.addEventListener?.('abort', onAbort, { once: true });
    timer = setTimeout(() => {
      if (settled) return;
      const detail = summarizeSshFailure(output);
      fail(new Error(`SSH 反向隧道连接超时（${Math.round(startupTimeoutMs / 1000)}s）${detail ? '：' + detail : ''} | SSH tunnel timed out after ${Math.round(startupTimeoutMs / 1000)}s${detail ? ': ' + detail : ''}`));
    }, Math.max(1, startupTimeoutMs));
    // 极快失败（例如 ssh 立刻退出）可能在监听器挂好前已经走完；下面的 exit 监听在事件循环下一轮前一直有效。
  });
}
