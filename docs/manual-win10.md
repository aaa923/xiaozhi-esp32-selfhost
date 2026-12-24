# ESP32 语音助手服务端搭建手册（Win10 闲置主机版）

这份手册要解决的事：把已经在本机跑通的一套服务端搬到一台 Win10 闲置主机上，让它长期开机运行，ESP32 板子随时连得上。每一步都给出可直接复制的命令，以及"做完应该看到什么"。遇到卡住的地方，对照最后一节的故障表。

整套东西已经在开发机上验证通过：OTA 接口正常、WebSocket 握手正常、固定问答能命中。你照着做，目标是复现同样的结果。

## 1 这套系统由什么组成

```
ESP32-S3 板子
   │  WiFi
   ├─→ 8003 端口  OTA 接口（取配置、领 WebSocket 地址）
   └─→ 8000 端口  WebSocket（语音数据流）
          │
   Win10 主机（WSL2 + Ubuntu + Docker）
          │
   容器内 xiaozhi-esp32-server（VAD / ASR / LLM / TTS）
          │
   qa.example.com（7 条固定问答，没命中走智谱 glm-4.7-flash）
```

| 组件 | 作用 | 跑在哪 |
| --- | --- | --- |
| WSL2 | 在 Windows 里跑 Linux | 闲置主机 |
| Ubuntu 22.04 | 服务端的运行环境 | WSL 里 |
| Docker Engine | 跑容器 | Ubuntu 里 |
| xiaozhi-esp32-server | 语音服务端，负责听、想、说 | 容器里 |
| qa.example.com | 固定问答 + 大模型兜底 | Cloudflare，已经上线 |

## 2 开工前准备

### 2.1 硬件与账号

| 项目 | 要求 | 说明 |
| --- | --- | --- |
| 闲置主机 | 4 核 / 8GB 内存 / 剩余 30GB | 内存 4GB 不建议，会频繁 OOM |
| 网络 | 能出网就行，不需要公网 IP | 走 Tunnel 时更是如此 |
| 操作设备 | 另一台电脑或手机远控 | 用于远程操作闲置主机 |
| Cloudflare 账号 | 有 `example.com` 的登录权限 | 只有做远程访问那步才需要 |
| 管理员权限 | 闲置主机的管理员账户 | 装 WSL、改防火墙都要 |

### 2.2 时间预估

| 阶段 | 耗时 |
| --- | --- |
| 环境准备（WSL + Ubuntu + Docker） | 30 分钟 |
| 拉镜像 | 20–60 分钟，取决于网速 |
| 配置与验证 | 20 分钟 |
| 合计 | 1–2 小时 |

镜像 10.8GB，这是最慢的一步，建议一开始就先跑起来，边等边做后面的配置。

## 3 第一步：确认机器底子

在那台闲置主机上按 `Win + R`，输入 `powershell` 回车，粘贴这三条：

```powershell
systeminfo | findstr /C:"OS 名称" /C:"OS 版本" /C:"系统类型" /C:"物理内存总量"
Get-CimInstance Win32_LogicalDisk -Filter "DriveType=3" | Select-Object DeviceID,@{n='剩余GB';e={[math]::Round($_.FreeSpace/1GB,1)}},@{n='总GB';e={[math]::Round($_.Size/1GB,1)}}
(Get-CimInstance Win32_Processor).NumberOfCores
```

对照下表判断能不能干：

| 项目 | 合格线 | 不达标怎么办 |
| --- | --- | --- |
| 物理内存 | ≥ 8GB | 4GB 建议放弃这台机器，改用云主机 |
| C 盘剩余 | ≥ 30GB | 清盘，或把 WSL 装到 D 盘 |
| 系统版本 | Win10 21H2 及以上 | 先跑 Windows Update |
| CPU 核心 | ≥ 2 | 1 核会非常卡 |

再确认虚拟化有没有开，这条命令返回 `True` 才行：

```powershell
(Get-CimInstance Win32_ComputerSystem).HypervisorPresent
```

返回 `False` 的话，进 BIOS 打开 `Intel VT-x` 或 `AMD-V`，名字可能写作 `Virtualization Technology`。

## 4 第二步：装 WSL2

WSL2 是整套方案的地基。Win10 上装它有两个坑：一键安装可能卡死，独立安装包可能下载不下来。下面按"最省事 → 最稳"的顺序给两条路。

### 4.1 先试官方一键安装

用管理员身份打开 PowerShell（`Win + X` → 终端（管理员）），执行：

```powershell
wsl --install --no-distribution
```

- 正常情况：几分钟内提示安装完成，跳到 4.3 验证
- 卡住超过 5 分钟没有任何输出：`Ctrl + C` 终止，走 4.2

### 4.2 手动启用（推荐，最稳）

两条命令，都用管理员 PowerShell 执行：

```powershell
dism.exe /online /enable-feature /featurename:Microsoft-Windows-Subsystem-Linux /all /norestart
```

```powershell
dism.exe /online /enable-feature /featurename:VirtualMachinePlatform /all /norestart
```

每条都应返回"操作成功完成"。然后**重启电脑**，这一步不能省。

### 4.3 装 WSL 本体

重启后再开管理员 PowerShell，执行：

```powershell
wsl --version
```

- 能打印出版本号（形如 `WSL 版本: 2.x.x`）：直接跳到第 5 步
- 提示"未安装适用于 Linux 的 Windows 子系统"：接着往下做

Win10 新版 WSL 是独立安装包，不在"启用或关闭 Windows 功能"里。去 GitHub 下载：

```powershell
curl.exe -L -o D:\WSL\Microsoft.WSL.msixbundle "https://github.com/microsoft/WSL/releases/latest/download/Microsoft.WSL_3.0.5.0_x64_ARM64.msixbundle"
```

如果 GitHub 下载很慢或失败（国内常见），用镜像加速：

```powershell
curl.exe -L --retry 5 --retry-delay 3 -C - -o D:\WSL\Microsoft.WSL.msixbundle "https://ghproxy.net/https://github.com/microsoft/WSL/releases/download/3.0.5/Microsoft.WSL_3.0.5.0_x64_ARM64.msixbundle"
```

文件大约 680MB。断流了就重跑同一条命令，`-C -` 会续传。

下载完安装：

```powershell
Add-AppxPackage -Path "D:\WSL\Microsoft.WSL.msixbundle"
```

验证：

```powershell
wsl --version
wsl --set-default-version 2
```

第二条应返回"操作成功完成"。

> **坑 1**：`winget install Microsoft.WSL` 在国内经常报 `0x80072efd`，因为要直连 GitHub。别在上面耗时间，直接手动下载。
> **坑 2**：`wsl --install` 卡住时，用 `Get-Process wsl` 能看到它挂在某个本地端口上不动。这是 LxssManager 没装好导致等 relay，只能走 4.2 的手动路线。

## 5 第三步：装 Ubuntu 22.04

不用应用商店，直接下 rootfs 导入，体积小、可控、不受商店影响。

### 5.1 下载 rootfs

```powershell
New-Item -ItemType Directory -Force -Path D:\WSL | Out-Null
curl.exe -L -o D:\WSL\ubuntu-base-22.04.tar.gz "https://mirrors.tuna.tsinghua.edu.cn/ubuntu-cdimage/ubuntu-base/releases/22.04/release/ubuntu-base-22.04.5-base-amd64.tar.gz"
```

文件约 28MB，很快。

### 5.2 导入成 WSL 发行版

```powershell
wsl --import Ubuntu2204 D:\WSL\ubuntu2204 D:\WSL\ubuntu-base-22.04.tar.gz --version 2
```

验证：

```powershell
wsl -l -v
```

应看到 `Ubuntu2204  Running  2`。

### 5.3 装 systemd

Ubuntu base 镜像是最小系统，没有 systemd，Docker 服务起不来。先装：

```powershell
wsl -d Ubuntu2204 -u root -- bash -c "apt update && apt install -y systemd systemd-sysv dbus"
```

再配开机启用 systemd。注意 `generateResolvConf` 必须放在 `[network]` 段，放错位置每次执行命令都会刷 `Unknown key` 警告：

```powershell
wsl -d Ubuntu2204 -u root -- bash -c "printf '[boot]\nsystemd=true\n\n[network]\ngenerateResolvConf=true\n' > /etc/wsl.conf"
```

重启 WSL 并验证：

```powershell
wsl --shutdown
wsl -d Ubuntu2204 -u root -- bash -c "ps -p 1 -o comm="
```

输出必须是 `systemd`。如果输出 `bash` 或 `init`，说明 wsl.conf 没生效，检查文件内容是否严格是上面那四行。

> **坑**：`systemd=true` 不能写在 Windows 侧 `.wslconfig` 里，会报 `Unknown key 'wsl2.systemd'`，必须写在发行版内的 `/etc/wsl.conf`。

## 6 第四步：装 Docker

### 6.1 换 apt 源

```powershell
wsl -d Ubuntu2204 -u root -- bash -c "sed -i 's|http://archive.ubuntu.com|https://mirrors.tuna.tsinghua.edu.cn|g; s|http://security.ubuntu.com|https://mirrors.tuna.tsinghua.edu.cn|g' /etc/apt/sources.list"
```

### 6.2 安装

```powershell
wsl -d Ubuntu2204 -u root -- bash -c "apt update && apt install -y docker.io docker-compose"
```

验证版本：

```powershell
wsl -d Ubuntu2204 -u root -- bash -c "docker --version && docker compose version || docker-compose --version"
```

### 6.3 启动并设为开机自启

```powershell
wsl -d Ubuntu2204 -u root -- bash -c "systemctl enable --now docker && systemctl is-active docker && docker ps"
```

应输出 `active` 加一个空的容器列表。

> **注意**：不要在这台机器上装 Docker Desktop。实测在 WSL2 后端会遇到虚拟数据盘创建失败（`creating virtual disk: The filename, directory name, or volume label syntax is incorrect`），排查价值不高，直接装 Docker Engine 更省事。

## 7 第五步：拉起服务端

### 7.1 拉镜像（最慢的一步，先跑起来）

```powershell
wsl -d Ubuntu2204 -u root -- bash -c "docker pull ghcr.nju.edu.cn/xinnan-tech/xiaozhi-esp32-server:server_latest"
```

用南京大学的镜像站，比直连 `ghcr.io` 快很多。镜像约 10.8GB。

等的时候可以做第 8 步的配置文件。

> **坑**：不要用 `nohup docker pull &` 放后台。客户端连接一断就会报 `failed to extract layer ... context canceled`，镜像会损坏。必须前台执行，断了就重跑，Docker 会复用已下载的层。

### 7.2 准备配置目录

```powershell
wsl -d Ubuntu2204 -u root -- bash -c "mkdir -p /opt/xiaozhi/data"
```

### 7.3 写配置文件

把这节内容保存为 `D:\WSL\.config.yaml`，**注意把 `<本机局域网IP>` 换成那台机器的实际 IP**（用 `ipconfig` 查，形如 `192.168.1.23` 或 `192.168.1.100`）：

```yaml
server:
  ip: 0.0.0.0
  port: 8000
  websocket: ws://<本机局域网IP>:8000/xiaozhi/v1/
  timezone_offset: +8
  auth:
    enabled: false

selected_module:
  VAD: SileroVAD
  ASR: FunASR
  LLM: QARouter
  TTS: EdgeTTS
  Memory: nomem
  Intent: nointent

LLM:
  QARouter:
    type: openai
    base_url: https://qa.example.com/v1
    model_name: glm-4.7-flash
    api_key: <YOUR_ADMIN_TOKEN>
    temperature: 0.7
    max_tokens: 500
    top_p: 1

TTS:
  EdgeTTS:
    type: edge
    voice: zh-CN-XiaoxiaoNeural
    output_dir: tmp/

prompt: |
  你是一个叫小智的语音助手，正在通过音箱和人对话。
  请用简短、自然的口语回答，一般一到三句话，不超过五十个字。
  不要使用任何 Markdown 符号、列表、表情符号或代码，也不要念出括号和星号。
  回答要像真人聊天一样，直接说重点。

delete_audio: true
close_connection_no_voice_time: 120
enable_greeting: true
```

拷进 WSL：

```powershell
wsl -d Ubuntu2204 -u root -- bash -c "cp /mnt/d/WSL/.config.yaml /opt/xiaozhi/data/.config.yaml && cat /opt/xiaozhi/data/.config.yaml | head -5"
```

### 7.4 启动容器

```powershell
wsl -d Ubuntu2204 -u root -- bash -c "docker run -d --name xiaozhi-esp32-server --restart always --network host --security-opt seccomp=unconfined -e TZ=Asia/Shanghai -v /opt/xiaozhi/data:/opt/xiaozhi-esp32-server/data ghcr.nju.edu.cn/xinnan-tech/xiaozhi-esp32-server:server_latest"
```

参数说明：

| 参数 | 作用 |
| --- | --- |
| `--restart always` | 容器挂了自动拉起 |
| `--network host` | 直接用 WSL 的网络栈，端口不用映射 |
| `--security-opt seccomp=unconfined` | 放开系统调用限制，避免模型加载报错 |
| `-v /opt/xiaozhi/data:...` | 挂载配置目录 |

> **坑**：绝对不要挂载 `./models` 目录。镜像内置了 silero-vad、SenseVoice 等模型，一挂载就被空目录覆盖，启动时报 `NoSuchFile: models/snakers4_silero-vad/src/silero_vad/data/silero_vad.onnx`。

### 7.5 看启动日志

```powershell
wsl -d Ubuntu2204 -u root -- bash -c "docker logs --tail 30 xiaozhi-esp32-server"
```

需要看到这样几行（IP 是你的实际地址）：

```
初始化组件: vad成功 SileroVAD
初始化组件: asr成功 FunASR
初始化组件: llm成功 QARouter
OTA接口是        http://<IP>:8003/xiaozhi/ota/
Websocket地址是  ws://<IP>:8000/xiaozhi/v1/
```

模型加载需要 15–25 秒，第一次启动慢是正常的。如果这时访问 8003 被拒绝，等 20 秒再试。

> **注意端口**：配置里写 `ota_port: 8002` 不起作用，实际 OTA 走 **8003**。后面所有地方都用 8003。

## 8 第六步：解决 WSL 被回收（最容易翻车的一步）

**现象**：容器每隔 1–3 分钟重启一次，`docker ps` 永远显示 `Up Less than a second`，日志里反复出现"服务器已关闭，程序退出"，退出码 0。

**原因**：WSL 实例在没有活动会话时会被系统回收，systemd 随之正常 shutdown，Docker 服务和容器一起停。下次有 `wsl` 命令进来，实例重新启动，容器再被拉起。看起来像容器崩溃，其实容器没错。

这个问题不解决，服务永远不可能稳定运行。两个措施一起上。

### 8.1 配置 .wslconfig

在 Windows 用户目录下创建 `.wslconfig`（路径 `C:\Users\<你的用户名>\.wslconfig`），内容：

```ini
[wsl2]
vmIdleTimeout=-1
```

`-1` 表示永不因空闲回收。重启 WSL 生效：

```powershell
wsl --shutdown
```

> 实测在 WSL 3.0.5 上这个键**不一定生效**，所以必须配 8.2。两个一起用才稳。

### 8.2 常驻保活会话（关键）

启动一个永不退出的 WSL 会话，把实例钉住：

```powershell
$psi = New-Object System.Diagnostics.ProcessStartInfo
$psi.FileName = "$env:SystemRoot\System32\wsl.exe"
$psi.Arguments = "-d Ubuntu2204 -u root -- sleep infinity"
$psi.UseShellExecute = $false
$psi.CreateNoWindow = $true
[System.Diagnostics.Process]::Start($psi) | Out-Null
```

验证是否真的生效：

```powershell
wsl -d Ubuntu2204 -- bash -c "systemctl show docker -p ExecMainStartTimestamp"
```

记下这个时间戳，**等 2 分钟再执行一次**。两次结果完全一样，说明稳定了；如果时间戳变了，说明实例还在重启，检查保活进程是否存活：

```powershell
Get-Process wsl
```

应该有至少一个 `wsl` 进程常驻。

## 9 第七步：让局域网能访问

WSL 默认只把端口暴露在 `127.0.0.1`，手机和 ESP32 从局域网是连不上的。要加两样东西：防火墙规则和端口转发。

### 9.1 防火墙放行

管理员 PowerShell 执行两条：

```powershell
New-NetFirewallRule -DisplayName "xiaozhi-8000" -Direction Inbound -Protocol TCP -LocalPort 8000 -Action Allow -Profile Any
```

```powershell
New-NetFirewallRule -DisplayName "xiaozhi-8003" -Direction Inbound -Protocol TCP -LocalPort 8003 -Action Allow -Profile Any
```

### 9.2 端口转发工具

WSL 的端口只绑在回环上，需要一个转发器把 `<局域网IP>:8000` 接到 `127.0.0.1:8000`。用 Python 写一个最小的，代码见附录 A。

先确认 Python 可用：

```powershell
python --version
```

没有的话去微软商店装 Python 3，或者从 python.org 下载。

启动转发器：

```powershell
python tcp-forward.py --listen-ip <本机局域网IP> --ports 8000,8003
```

验证监听是否建立：

```powershell
netstat -ano | findstr ":8000"
```

应该同时看到两条：

```
TCP    <局域网IP>:8000      0.0.0.0:0    LISTENING
TCP    127.0.0.1:8000       0.0.0.0:0    LISTENING
```

各一条 8000 和 8003，共四条。

> **坑**：不要用 `netsh interface portproxy`。在 WSL 环境下它会和 `wslrelay` 抢端口绑定，`show all` 显示规则存在，但连接一律被拒绝。实测无效，直接用 Python 转发器。

### 9.3 手机验证

手机连同一个 WiFi，浏览器打开：

```
http://<本机局域网IP>:8000/xiaozhi/v1/
```

看到 `Server is running` 就通了。

如果手机一直转圈，检查三件事：主机和手机是不是同一个网段、防火墙规则有没有生效、如果主机连的是手机热点，热点设置里有没有开启"AP 隔离"。

## 10 第八步：配开机自启

### 10.1 一键启动脚本

把「保活会话 + 启动容器 + 启动转发 + 自测」写成一个脚本，见附录 B，保存为 `C:\xiaozhi\start-xiaozhi.ps1`。

**必须存成 UTF-8 with BOM 编码**。PowerShell 5.1 读无 BOM 的 UTF-8 中文会乱码，报"字符串缺少终止符"。

用记事本另存时选"UTF-8"，或者用 PowerShell 转：

```powershell
$p = "C:\xiaozhi\start-xiaozhi.ps1"
$t = Get-Content -LiteralPath $p -Raw -Encoding UTF8
Set-Content -LiteralPath $p -Value $t -Encoding utf8BOM -NoNewline
```

### 10.2 放进启动项

```powershell
$ws = New-Object -ComObject WScript.Shell
$sc = $ws.CreateShortcut("$([Environment]::GetFolderPath('Startup'))\xiaozhi-server.lnk")
$sc.TargetPath = "powershell.exe"
$sc.Arguments = "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"C:\xiaozhi\start-xiaozhi.ps1`""
$sc.WorkingDirectory = "C:\xiaozhi"
$sc.Save()
```

验证快捷方式生成：

```powershell
Test-Path "$([Environment]::GetFolderPath('Startup'))\xiaozhi-server.lnk"
```

### 10.3 关掉睡眠

主机一睡眠，服务就断了：

```powershell
powercfg /change standby-timeout-ac 0
powercfg /change hibernate-timeout-ac 0
powercfg /change disk-timeout-ac 0
powercfg /change monitor-timeout-ac 20
```

只关闭显示器，其他都不睡。这是交流电（`-ac`）的设置，如果主机用电池跑，再加一遍 `-dc` 版本。

## 11 第九步：验收

四条命令全过，说明部署成功。

### 11.1 容器在跑

```powershell
wsl -d Ubuntu2204 -- bash -c "docker ps --format '{{.Names}} | {{.Status}}'"
```

期望：`xiaozhi-esp32-server | Up X minutes`，且时间持续增长，不是 `Less than a second`。

### 11.2 本机回环

```powershell
Invoke-WebRequest -Uri "http://127.0.0.1:8000/xiaozhi/v1/" -TimeoutSec 8 -SkipHttpErrorCheck
```

期望：`StatusCode: 200`。

### 11.3 局域网

```powershell
Invoke-WebRequest -Uri "http://<本机局域网IP>:8000/xiaozhi/v1/" -TimeoutSec 8 -SkipHttpErrorCheck
```

期望：`StatusCode: 200`。

### 11.4 OTA 接口

```powershell
$body = '{"application":{"version":"1.0.0"},"board":{"type":"bread-compact-wifi","mac":"aa:bb:cc:dd:ee:ff"},"device":{"name":"test"}}'
$headers = @{ "Device-Id" = "aa:bb:cc:dd:ee:ff" }
Invoke-RestMethod -Uri "http://<本机局域网IP>:8003/xiaozhi/ota/" -Method Post -Body $body -ContentType "application/json" -Headers $headers
```

期望返回里有：

```
websocket.url : ws://<本机局域网IP>:8000/xiaozhi/v1/
firmware.version : 1.0.0
```

### 11.5 问答路由

```powershell
Invoke-RestMethod -Uri "https://qa.example.com/health"
```

期望：`qa_items: 7`、`upstream_ready: true`。

四项全过，服务端就齐了，可以等板子。

## 12 第十步（可选）：用 Cloudflare Tunnel 做远程访问

做这步的前提：前九步已经全通，且你想要"不管主机 IP 怎么变、人在外面也能连"。

好处是不用开路由器端口、不用公网 IP、不用备案，缺点是多一层依赖。

### 12.1 装 cloudflared

```powershell
winget install --id Cloudflare.cloudflared
```

### 12.2 登录并建隧道

```powershell
cloudflared tunnel login
```

浏览器会弹出授权页，选 `example.com` 这个域名。

```powershell
cloudflared tunnel create xiaozhi
```

记下输出的 Tunnel ID。

### 12.3 写配置

保存为 `C:\Users\<用户名>\.cloudflared\config.yml`：

```yaml
tunnel: <你的TunnelID>
credentials-file: C:\Users\<用户名>\.cloudflared\<你的TunnelID>.json

ingress:
  - hostname: xz.example.com
    path: /xiaozhi/ota/*
    service: http://127.0.0.1:8003
  - hostname: xz.example.com
    service: http://127.0.0.1:8000
  - service: http_status:404
```

端口分流是必须的：OTA 在 8003，WebSocket 在 8000。规则从上到下匹配，先命中先走。

### 12.4 绑定域名并启动

```powershell
cloudflared tunnel route dns xiaozhi xz.example.com
cloudflared tunnel run xiaozhi
```

验证：

```powershell
Invoke-WebRequest -Uri "https://xz.example.com/xiaozhi/v1/" -TimeoutSec 10 -SkipHttpErrorCheck
```

### 12.5 设成服务（开机自启）

```powershell
cloudflared service install
```

之后 ESP32 里的地址改为：

| 用途 | 地址 |
| --- | --- |
| OTA | `https://xz.example.com/xiaozhi/ota/` |
| WebSocket | `wss://xz.example.com/xiaozhi/v1/` |

## 13 第十一步：ESP32 烧录与配网

前提：板子到了，且前面九步验收全过。

### 13.1 硬件接线

| 模块 | 引脚 | 接到 ESP32-S3 |
| --- | --- | --- |
| INMP441 | WS | GPIO4 |
| INMP441 | SCK | GPIO5 |
| INMP441 | SD | GPIO6 |
| INMP441 | VDD | 3V3 |
| INMP441 | GND | GND |
| INMP441 | L/R | GND（选左声道） |
| MAX98357A | DIN | GPIO7 |
| MAX98357A | BCLK | GPIO15 |
| MAX98357A | LRC | GPIO16 |
| MAX98357A | VIN | 5V |
| MAX98357A | GND | GND |

### 13.2 烧固件

板型选 `bread-compact-wifi`（对应 ESP32-S3 N16R8，16MB Flash / 8MB PSRAM）。

1. 装 esptool：`pip install esptool`
2. 查串口：`esptool.py --list-ports`
3. 擦除：`esptool.py --chip esp32s3 -p COM3 erase_flash`
4. 烧录：`esptool.py --chip esp32s3 -p COM3 -b 460800 write_flash 0x0 firmware.bin`

更省事的方式是用乐鑫官方 Flash Download Tool 图形界面，选好 bin 和地址点下载。

### 13.3 配网

1. 板子首次上电会开一个热点，名字形如 `Xiaozhi-xxxx`
2. 手机连这个热点，浏览器自动跳到配网页
3. 填家里 WiFi 的名称和密码
4. OTA 地址填 `http://<主机局域网IP>:8003/xiaozhi/ota/`（走 Tunnel 就填 `https://xz.example.com/xiaozhi/ota/`）
5. 保存，板子重启

### 13.4 验证

板子连上后，服务端日志会打印设备连接信息：

```powershell
wsl -d Ubuntu2204 -- bash -c "docker logs --tail 50 xiaozhi-esp32-server | grep -i 'connect\|device'"
```

然后对着板子说唤醒词，正常应该听到回应。

## 14 常见故障对照表

| 现象 | 原因 | 解决 |
| --- | --- | --- |
| `docker ps` 一直显示 `Up Less than a second` | WSL 实例被系统回收 | 做第 8 步：`.wslconfig` + 常驻 `sleep infinity` |
| `127.0.0.1:8003` 连接被拒 | 容器还在加载模型 | 等 20 秒再试；确认日志已打印 OTA 地址 |
| 局域网 IP 连不上，回环正常 | 端口只绑在 127.0.0.1 | 启动 Python 转发器（9.2） |
| 手机打开一直转圈 | Windows 防火墙拦截 | 加 8000/8003 入站规则（9.1） |
| 手机热点下设备互访失败 | 热点开了 AP 隔离 | 手机热点设置里关闭隔离 |
| `docker pull` 报 `context canceled` | 后台拉取被断开 | 前台执行，断了重跑 |
| 启动报 `silero_vad.onnx` 找不到 | 挂载了 models 目录 | 去掉 `-v .../models` 挂载 |
| PowerShell 脚本报"字符串缺少终止符" | 文件编码不是 BOM | 转成 UTF-8 with BOM |
| `wsl --install` 卡住无输出 | LxssManager 未就绪 | 改走 DISM 手动启用（4.2） |
| `winget install Microsoft.WSL` 报 `0x80072efd` | GitHub 直连被墙 | 手动下载 msixbundle |
| `wsl.conf` 每次报 `Unknown key` | 键写在错误的段 | `generateResolvConf` 放 `[network]` |
| Docker Desktop 报 `creating virtual disk` 错误 | WSL2 后端 vhdx 创建失败 | 放弃 Docker Desktop，装 Docker Engine |
| 容器启动后没有监听端口 | 配置路径或挂载错误 | 查 `docker logs`，确认 models 未被覆盖 |
| 回答里出现 Markdown 符号 | 提示词没约束住 | 检查 `prompt` 段落是否完整写入 |

## 15 附录

### 附录 A：tcp-forward.py

```python
#!/usr/bin/env python3
"""把局域网 IP 上的 8000/8003 转发到 127.0.0.1 上的 WSL 服务。"""

import argparse
import asyncio
import socket
import sys


def detect_lan_ip() -> str:
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        s.connect(("8.8.8.8", 80))
        return s.getsockname()[0]
    except Exception:
        return "127.0.0.1"
    finally:
        s.close()


async def pipe(reader, writer):
    try:
        while True:
            data = await reader.read(65536)
            if not data:
                break
            writer.write(data)
            await writer.drain()
    except Exception:
        pass
    finally:
        try:
            writer.close()
        except Exception:
            pass


async def handle(reader, writer, target_host, port):
    try:
        remote_reader, remote_writer = await asyncio.open_connection(target_host, port)
    except Exception as exc:
        print(f"[error] connect {target_host}:{port} failed: {exc}", flush=True)
        try:
            writer.close()
        except Exception:
            pass
        return
    await asyncio.gather(pipe(reader, remote_writer), pipe(remote_reader, writer))


async def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--listen-ip", default=None)
    parser.add_argument("--target", default="127.0.0.1")
    parser.add_argument("--ports", default="8000,8003")
    args = parser.parse_args()

    listen_ip = args.listen_ip or detect_lan_ip()
    ports = [int(p.strip()) for p in args.ports.split(",") if p.strip()]

    servers = []
    for port in ports:
        try:
            srv = await asyncio.start_server(
                lambda r, w, p=port: handle(r, w, args.target, p),
                host=listen_ip,
                port=port,
            )
            servers.append(srv)
            print(f"[forward] {listen_ip}:{port} -> {args.target}:{port}", flush=True)
        except Exception as exc:
            print(f"[error] bind {listen_ip}:{port} failed: {exc}", flush=True)

    if not servers:
        print("[fatal] 没有端口绑定成功", flush=True)
        sys.exit(1)

    print("[ready] 转发已启动", flush=True)
    await asyncio.Event().wait()


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        print("\n[stop]", flush=True)
```

### 附录 B：start-xiaozhi.ps1

```powershell
param(
    [string]$Distro    = "Ubuntu2204",
    [string]$Container = "xiaozhi-esp32-server"
)

$ErrorActionPreference = "Continue"
$root    = Split-Path -Parent $MyInvocation.MyCommand.Path
$logFile = Join-Path $root "start-xiaozhi.log"

function Log($msg) {
    $line = "[{0}] {1}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $msg
    Write-Host $line
    try { Add-Content -Path $logFile -Value $line -Encoding utf8 } catch {}
}

Log "=== 启动 xiaozhi-esp32-server ==="

# 1. WSL 保活会话
$wslProcs = Get-Process -Name "wsl" -ErrorAction SilentlyContinue
if ($wslProcs) {
    Log "已有 wsl 进程，跳过保活创建"
} else {
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName        = "$env:SystemRoot\System32\wsl.exe"
    $psi.Arguments       = "-d $Distro -u root -- sleep infinity"
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow  = $true
    try {
        $p = [System.Diagnostics.Process]::Start($psi)
        Log "保活进程已启动 PID=$($p.Id)"
    } catch {
        Log "保活进程启动失败: $($_.Exception.Message)"
    }
}

# 2. docker 与容器
Start-Sleep -Seconds 6
$bash = "systemctl start docker 2>/dev/null; sleep 2; docker start $Container 2>/dev/null; sleep 3; docker ps --format '{{.Names}} | {{.Status}}'"
& wsl -d $Distro -u root -- bash -c $bash 2>&1 | ForEach-Object { Log $_ }

# 3. 局域网转发
$lanIp = $null
try {
    $defaultRoute = Get-NetRoute -DestinationPrefix "0.0.0.0/0" -ErrorAction Stop |
        Sort-Object RouteMetric | Select-Object -First 1
    $lanIp = (Get-NetIPAddress -AddressFamily IPv4 -InterfaceIndex $defaultRoute.ifIndex -ErrorAction Stop |
        Where-Object { $_.IPAddress -notlike "127.*" -and $_.IPAddress -notlike "169.254.*" } |
        Select-Object -First 1).IPAddress
} catch {}
if (-not $lanIp) { $lanIp = "127.0.0.1" }
Log "局域网 IP: $lanIp"

$forwarder = Get-CimInstance Win32_Process -Filter "Name = 'python.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -like "*tcp-forward.py*" }
if ($forwarder) {
    Log "结束旧转发器 PID=$($forwarder.ProcessId)"
    Stop-Process -Id $forwarder.ProcessId -Force -ErrorAction SilentlyContinue
    Start-Sleep -Seconds 1
}

$pyPath = Join-Path $root "tcp-forward.py"
if (Test-Path -LiteralPath $pyPath) {
    try {
        $fp = Start-Process -FilePath "python" `
            -ArgumentList "tcp-forward.py", "--listen-ip", $lanIp, "--ports", "8000,8003" `
            -WorkingDirectory $root `
            -RedirectStandardOutput (Join-Path $root "forward.log") `
            -RedirectStandardError (Join-Path $root "forward.err") `
            -WindowStyle Hidden -PassThru
        Log "转发器已启动 PID=$($fp.Id)  $lanIp`:8000/8003"
    } catch {
        Log "转发器启动失败: $($_.Exception.Message)"
    }
}

# 4. 自测
Start-Sleep -Seconds 20
$status = & wsl -d $Distro -u root -- bash -c "docker inspect --format '{{.State.Status}}' $Container" 2>&1
Log "容器状态: $status"

try {
    $r = Invoke-WebRequest -Uri "http://$lanIp`:8000/xiaozhi/v1/" -TimeoutSec 6 -SkipHttpErrorCheck
    Log "8000 探测: HTTP $($r.StatusCode)"
} catch { Log "8000 探测失败: $($_.Exception.Message)" }

try {
    $r2 = Invoke-WebRequest -Uri "http://$lanIp`:8003/xiaozhi/ota/" -TimeoutSec 6 -SkipHttpErrorCheck
    Log "8003 探测: HTTP $($r2.StatusCode)"
} catch { Log "8003 探测失败: $($_.Exception.Message)" }

Log "OTA 接口  : http://${lanIp}:8003/xiaozhi/ota/"
Log "WebSocket : ws://${lanIp}:8000/xiaozhi/v1/"
Log "=== 启动流程结束 ==="
```

### 附录 C：常用命令速查

```powershell
# 看容器状态
wsl -d Ubuntu2204 -- bash -c "docker ps --format '{{.Names}} | {{.Status}}'"

# 看服务端日志
wsl -d Ubuntu2204 -- bash -c "docker logs --tail 50 xiaozhi-esp32-server"

# 重启容器
wsl -d Ubuntu2204 -- bash -c "docker restart xiaozhi-esp32-server"

# 进容器看文件
wsl -d Ubuntu2204 -- bash -c "docker exec -it xiaozhi-esp32-server bash"

# 看 WSL 实例是否被回收
wsl -d Ubuntu2204 -- bash -c "systemctl show docker -p ExecMainStartTimestamp"

# 看端口监听
netstat -ano | findstr ":8000 :8003"

# 看本机 IP
ipconfig | findstr IPv4

# 看转发器日志
Get-Content C:\xiaozhi\forward.log

# 手动跑一次启动脚本
powershell -ExecutionPolicy Bypass -File C:\xiaozhi\start-xiaozhi.ps1
```
