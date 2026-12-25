# 自建中转（Self-hosted relay）

> 这是 [1xplore/dsh-pocket-self-hosted](https://github.com/1xplore/dsh-pocket-self-hosted) fork 新增的第三种公网模式，基线为上游 [shaobeichen/dsh-pocket](https://github.com/shaobeichen/dsh-pocket)。上游原有的局域网、Cloudflare 快速隧道和 Cloudflare 命名隧道保持不变。

自建中转不经过 Cloudflare：插件在本机用系统 OpenSSH 客户端主动建立反向端口转发（`ssh -R`），把你自己的 HTTPS 域名接到本机 dsh-pocket 代理。

```text
手机浏览器
  → https://pocket.example.com（你的 DNS + TLS + nginx）
  → 服务器回环 127.0.0.1:18081
  → SSH 反向隧道（由本机主动出站建立）
  → 本机 dsh-pocket 代理 127.0.0.1:3081
  → 本机 DSH web
```

插件负责：保存 SSH/入口配置、启动和停止 `ssh` 子进程、SSH 退出后自动重连、等待 SSH 明确报告转发成功后才显示就绪、固定入口不轮换公网 PIN、恢复上次开启的隧道。

你需要负责：服务器 DNS、TLS 证书、nginx，以及 SSH 账号和密钥。

## 前置条件

- 一台有公网 IP 的服务器，能运行 nginx 和 OpenSSH Server。
- 一个指向该服务器的域名，例如 `pocket.example.com`。
- 服务器 443/80 对手机可达（80 只用于 ACME 挑战与跳转 HTTPS）。
- 本机装有 OpenSSH 客户端（`ssh`）：macOS/Linux 一般自带，Windows 10/11 可在「可选功能」安装 OpenSSH Client。
- 本机能用密钥 SSH 登录服务器。插件使用 `BatchMode=yes`，**不会弹出密码输入框**；带口令的私钥需要先让 DSH 进程可用的 `ssh-agent` 加载。

## 1. 服务器：nginx + TLS

以下示例以 Ubuntu/Debian 路径为例，请按你服务器的发行版和证书位置调整。证书签发方式可以复用你已有的 acme.sh、certbot 或云厂商证书；插件只要求最终有 **HTTPS** 入口。

### 1.1 DNS 与证书

把 `pocket.example.com` 的 A/AAAA 记录指向服务器。签发证书（任选现有方式）：

```bash
# 例：certbot webroot；需要先让 80 端口的 ACME 路径可访问
sudo certbot certonly --webroot -w /var/www/acme-challenge -d pocket.example.com
# 证书通常在 /etc/letsencrypt/live/pocket.example.com/
```

使用 acme.sh 时同理：`acme.sh --issue --webroot /var/www/acme-challenge -d pocket.example.com --keylength ec-256`，再 `--install-cert` 到 nginx 可读的位置。确保证书自动续期后 nginx 会 reload。

不要把明文 HTTP 直接反代到 dsh-pocket：公网 PIN、Cookie 和 DSH 流量都必须走 HTTPS。

### 1.2 nginx 配置

创建 `/etc/nginx/conf.d/dsh-pocket.conf`（证书路径改成你自己的）：

```nginx
map $http_upgrade $dsh_pocket_connection_upgrade {
    default upgrade;
    ''      close;
}

# 不记录 query string / Referer，避免 ?token= 登录凭据进入访问日志
log_format dsh_pocket_safe '$remote_addr - $remote_user [$time_local] "$request_method $uri $server_protocol" $status $body_bytes_sent rt=$request_time urt=$upstream_response_time';

server {
    listen 80;
    listen [::]:80;
    server_name pocket.example.com;

    # 若本块被当作默认 server，拒绝客户端伪造的其它 Host。
    if ($host != "pocket.example.com") { return 444; }

    location ^~ /.well-known/acme-challenge/ {
        root /var/www/acme-challenge;
        default_type text/plain;
    }

    location / {
        return 301 https://pocket.example.com$request_uri;
    }
}

server {
    listen 443 ssl http2;
    listen [::]:443 ssl http2;
    server_name pocket.example.com;

    # 关键防线：Host 必须精确匹配固定域名，否则直接断开（444）。
    if ($host != "pocket.example.com") { return 444; }

    access_log /var/log/nginx/dsh-pocket.access.log dsh_pocket_safe;
    error_log  /var/log/nginx/dsh-pocket.error.log warn;

    ssl_certificate     /etc/letsencrypt/live/pocket.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/pocket.example.com/privkey.pem;
    ssl_protocols       TLSv1.2 TLSv1.3;
    ssl_ciphers         HIGH:!aNULL:!MD5;
    add_header Strict-Transport-Security "max-age=31536000" always;

    client_max_body_size 200m;

    location ^~ /.well-known/acme-challenge/ {
        root /var/www/acme-challenge;
        default_type text/plain;
    }

    location / {
        proxy_pass http://127.0.0.1:18081;
        proxy_http_version 1.1;

        # 关键：Host 必须固定写成你的公网域名，不能透传客户端可控的 $host，更不能写
        # 127.0.0.1/localhost。否则攻击者可用合法 SNI 搭配 Host: localhost，经回环隧道后
        # 被 dsh-pocket 误判为 loopback/局域网入口（关闭局域网密码时甚至可绕过认证）。
        proxy_set_header Host pocket.example.com;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header X-Forwarded-Proto $scheme;

        # dsh-pocket 会对回环来源读取 CF-Connecting-IP 做限速身份。
        # 自建入口必须覆盖客户端传入的该请求头，不能让它伪造来源 IP。
        proxy_set_header CF-Connecting-IP $remote_addr;

        # DSH 的流式输出使用 WebSocket；普通 HTTP/2 请求也可代理。
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $dsh_pocket_connection_upgrade;

        proxy_buffering off;
        proxy_request_buffering off;
        proxy_connect_timeout 15s;
        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;
    }
}
```

测试并重载：

```bash
sudo nginx -t && sudo systemctl reload nginx
```

说明：

- 上游端口 `18081` 只监听 **服务器回环地址**，由 `ssh -R` 建立；不要将其暴露到公网，也不要直接把本机 3081 暴露到公网。
- **`Host` 必须固定写死为你的公网域名，不要用 `$host`。** `$host` 来自客户端请求，攻击者可以在保持正确 SNI 的同时把 HTTP Host 改成 `localhost`，经 `ssh -R` 回源后源地址也是回环，可能被误判为免密的本机入口。`if ($host != "pocket.example.com") { return 444; }` 是第二道防线；此外新版 dsh-pocket 对带 `X-Forwarded-Proto: https` / `CF-Connecting-IP` 的请求一律强制按公网入口认证，即便代理头被错误配置为回环 Host 也不会降级。
- 如果你改了「服务器回环端口」，nginx 的 `proxy_pass` 要同步改。
- nginx 的 `listen 443 ssl http2` 是 nginx 1.24 兼容写法；较新的 nginx 可使用 `http2 on;`。
- `log_format` 名称需在 http 上下文唯一，若已有同名定义请改为其他名字并同步 `access_log`。

### 1.3 sshd

确认 `/etc/ssh/sshd_config` 没有禁用 TCP 转发（默认是 allowed）：

```text
AllowTcpForwarding yes
GatewayPorts no
```

`GatewayPorts no` 不影响 `-R 127.0.0.1:18081:...` 的回环监听，而且能避免隧道被意外暴露到 `0.0.0.0`。修改 sshd 配置后需按发行版方式 reload sshd。

## 2. 服务器与本机：SSH 密钥

推荐为 Relay 单独生成一把专用密钥（不要长期复用有 sudo 权限的个人主密钥）：

```bash
ssh-keygen -t ed25519 -f ~/.ssh/dsh_pocket_relay -C dsh-pocket-relay
# 把 ~/.ssh/dsh_pocket_relay.pub 加入服务器的 authorized_keys
ssh -i ~/.ssh/dsh_pocket_relay -o BatchMode=yes -p 22 admin@your-server.example 'true'
```

第一次连接确认主机指纹并写入 `known_hosts`。插件首次连接使用 `StrictHostKeyChecking=accept-new`（TOFU）：首次自动信任并记录，之后主机密钥变化会被拒绝。

更严格的部署可为隧道使用独立低权限账号，并在 `authorized_keys` 里限制用途（例如 `restrict,port-forwarding,permitlisten="127.0.0.1:18081"`；具体选项请按你的 OpenSSH 版本验证）。不要用 root 账号，也不要关闭主机密钥校验。

## 3. 在 dsh-pocket 设置页配置

1. 打开 DSH → 设置 → **手机访问** → **公网访问**。
2. 地址模式切到「**自建中转**」。
3. 填写：
   - **公网 HTTPS 入口**：`https://pocket.example.com`（只填 origin，不带路径/查询）。
   - **SSH 目标**：`admin@your-server.example`，也可填 `~/.ssh/config` 中的别名。
   - **SSH 端口**：默认 `22`。
   - **服务器回环端口**：默认 `18081`，必须与 nginx `proxy_pass` 的端口一致。
   - **SSH 私钥路径**：如 `~/.ssh/dsh_pocket_relay`；留空则使用 `ssh` 默认密钥 / agent。插件只保存路径，不读取、不上传私钥内容。
4. 点「保存」，再点「开启公网访问」并确认安全免责声明。
5. 就绪后设置页会显示固定二维码、地址和访问密码。手机在当前网络打开该地址，手动输入公网 PIN 即可。

> 建议先点「自定义」设置一个较长的随机字母数字 PIN。自建入口使用固定域名，公网扫描器很快会发现它；固定入口模式下插件不会自动轮换 PIN。
>
> 如果此前用 LaunchAgent / systemd / 手动 `ssh -R` 占用了同一个服务器回环端口，**启用插件内自建中转前先停掉旧隧道**，否则会报 `remote port forwarding failed for listen port 18081`。例如 macOS 手动隧道：`launchctl bootout gui/$(id -u)/你的旧标签`；systemd：`sudo systemctl disable --now 你的旧服务`。

### Windows 说明

Windows 10/11 的 OpenSSH Client 通常位于 `C:\Windows\System32\OpenSSH\ssh.exe`。插件通过进程 `PATH` 查找 `ssh`，请确认在「服务 / 可选功能」中已安装 OpenSSH Client；私钥路径可填绝对路径，例如 `C:\Users\you\.ssh\dsh_pocket_relay`。插件不会弹出 SSH 密码或主机指纹确认框，因此要提前把公钥部署好并完成首次 known_hosts 信任。

## 4. 验证清单

服务器上（应只看到回环监听）：

```bash
sudo ss -lntp 'sport = :18081'
# 期望地址是 127.0.0.1:18081，不是 0.0.0.0:18081
```

本机或手机网络：

```bash
curl -I https://pocket.example.com/
# 未登录应返回 DSH Pocket 访问验证页，而不是直接进入 DSH
curl -s -o /dev/null -w '%{http_code}\n' -X POST https://pocket.example.com/api/rpc
# 未认证 API 应返回 401
```

然后在手机浏览器验证：

- 输入正确 PIN 后进入 DeepSeek Harness，而不是 502。
- 发一条消息时，另一端能实时看到流式输出（WebSocket 正常）。
- 断网几秒再恢复：SSH 子进程退出后插件会按退避自动重启；设置页停止后应释放服务器回环端口。
- 连续输错 5 次 PIN 后第 6 次返回 429，即使每次伪造不同的 `CF-Connecting-IP` 也应被同一来源锁定——这验证 nginx 的覆盖生效。

## 5. 故障排查

| 现象 | 排查 |
| --- | --- |
| 设置页报 `SSH 反向隧道启动失败 … remote port forwarding failed for listen port 18081` | 该回环端口已被旧隧道/其他进程占用，或 sshd 禁止转发。服务器执行 `sudo ss -lntp 'sport = :18081'`。 |
| `Permission denied (publickey)` | 用户名/密钥路径不对、私钥权限过宽（`chmod 600`）、公钥不在服务器 `authorized_keys`，或私钥带口令但 DSH 进程没有可用 ssh-agent。先手动执行带 `-i` 的同一条 `ssh` 测试。 |
| `Host key verification failed` | 服务器主机密钥变了，或 known_hosts 有旧记录。核对服务器指纹后修正/删除对应行（端口非 22 时条目形如 `[host]:port`）。 |
| 公网访问 502 | nginx 上游端口与插件「服务器回环端口」不一致，或隧道尚未就绪/已被停止，或本机 DSH 代理未启动。先看设置页状态和 nginx error log。 |
| 页面能开但实时输出不动 | 检查 nginx 是否透传 `Upgrade`/`Connection`、是否关闭 `proxy_buffering`、读超时是否足够。可用浏览器 Network 查看 `/api/remote.mux` 是否为 101。 |
| 公网 URL 返回 ERR_CERT_* | 证书未覆盖该子域或证书链不完整；重新签发/安装 fullchain。 |
| 无法输入带口令的 SSH 密钥 | 插件使用 `BatchMode=yes`，不提供交互式提示。把密钥加入 DSH 进程可见的 ssh-agent，或改用专用的无口令密钥并严格限制服务器端权限。 |
| DSH 被强制结束或崩溃后，下次启动报端口已被占用 | 正常关闭时插件会终止并等待 `ssh` 退出；若父进程被强杀，旧 `ssh -N` 可能短暂残留并占用服务器回环端口。在电脑上找到对应 `ssh ... -R 127.0.0.1:18081:...` 进程结束它，或等其退出后重新开启公网。服务器侧用 `ss -lntp 'sport = :18081'` 确认监听是否仍在。 |

## 6. 安全模型与限制

- **固定入口 + 密码**：自建中转是固定 HTTPS 公网入口，dsh-pocket 的代理仍在链路上，陌生 Host 会被归类为 public 并强制 PIN（fail closed）。它不会把本机 DSH 直接暴露到公网。
- **证书与服务器由你维护**：TLS 到期、DNS、nginx 配置、这台服务器本身的可用性和抗 DDoS 能力都由部署者负责。单台服务器是单点故障。
- **只出站，不要求家庭公网 IP**：本机主动连接服务器，路由器/家用宽带无需放行入站端口；服务器暴露给公网的只有 nginx 的 HTTPS 入口。
- **不管理你的服务器**：插件只启动本机 `ssh` 子进程，不会帮你改 nginx、签证书、编辑 DNS 或上传服务器脚本。
- **仅公网模式的第三种选择**：不改变局域网、Cloudflare Quick Tunnel、Cloudflare Named Tunnel 的已有行为；CLI 模式不包含自建中转。
- **当前是单入口、单设备连接**：同一个域名、同一个服务器回环端口一次只能映射到一台正在运行隧道的电脑。多台设备轮流使用同一域名的路由/切换不在本功能范围内，需要额外的调度层（可选方案包括每台设备独立子域/域名、或增加设备路由层）。

## 7. 从手动部署迁移

如果你已按本文档手动运行过 `ssh -R` / LaunchAgent / systemd：

1. 先停止旧隧道（释放服务器回环端口），保留 nginx 和证书不动。
2. 在本 fork 的 dsh-pocket 设置页配置「自建中转」并启动；插件会管理新的 SSH 子进程。
3. 确认手机能正常进入后，再删除旧的 LaunchAgent/systemd 单元，避免下次开机抢占同一端口。
4. 如果 fork 以后合并上游或更新了前端，请从本仓库更新插件并重启 DSH；不要用 npm 上游包覆盖本 fork（npm 上的 `dsh-pocket` 不包含自建中转）。
