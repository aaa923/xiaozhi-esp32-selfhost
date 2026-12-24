# ESP32 语音助手 · 自建服务端方案

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Python](https://img.shields.io/badge/Python-3.10%2B-3776AB?logo=python&logoColor=white)](https://www.python.org/)
[![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers-F38020?logo=cloudflare&logoColor=white)](https://workers.cloudflare.com/)
[![ESP32-S3](https://img.shields.io/badge/ESP32--S3-N16R8-E7352C?logo=espressif&logoColor=white)](https://www.espressif.com/)
[![Docker](https://img.shields.io/badge/Docker-24%2B-2496ED?logo=docker&logoColor=white)](https://www.docker.com/)
[![Platform](https://img.shields.io/badge/Platform-Windows%2010%20%2F%2011%20%2B%20WSL2-0078D6?logo=windows&logoColor=white)](docs/manual-win10.md)

> [!IMPORTANT]
> **MIT 许可，可自由使用（含商业用途），但请保留作者署名与许可声明。** 软件按「现状」提供，不附带任何担保；使用本项目的风险与后果由使用者自行承担，作者不提供商业技术支持。

> 本地跑服务端，固定问答表优先、免费大模型兜底；数据不出自己的机器。

一套面向 ESP32-S3 的可自托管语音助手方案：本地跑服务端，用一张**固定问答表**回答常见问题，没命中再走**免费大模型**兜底。不依赖厂商云，数据不出自己的机器。

包含三部分：

- **部署手册**：在 Windows 上用 WSL2 + Docker 跑起 `xiaozhi-esp32-server`，每一步都有可复制命令
- **辅助脚本**：端口转发、防火墙放行、开机自启
- **问答路由**：Cloudflare Worker，固定问答 + OpenAI 兼容接口 + SSE 流式

## 架构

```
ESP32-S3 板子（INMP441 麦克风 + MAX98357A 功放）
   │  WiFi
   ├─→ 8003  OTA 接口：取配置、领 WebSocket 地址
   └─→ 8000  WebSocket：语音数据流
          │
   Windows / WSL2 / Ubuntu 22.04 / Docker
          │
   xiaozhi-esp32-server（VAD → ASR → LLM → TTS）
          │
   Cloudflare Worker（固定问答优先，未命中转免费大模型）
```

## 目录结构

```
.
├── docs/
│   └── manual-win10.md        部署手册，从查配置到烧固件全流程
├── scripts/
│   ├── tcp-forward.py         把局域网端口转到 WSL 回环（WSL 只绑 127.0.0.1）
│   ├── start-xiaozhi.ps1      一键启动：保活 WSL + 起容器 + 起转发 + 自测
│   ├── fix-firewall.ps1       放行 8000/8003 入站（需管理员）
│   ├── qa_router.py           问答路由的本地 Python 版，便于离线调试
│   └── qa.json                示例问答表
└── worker/
    ├── src/index.js           Cloudflare Worker 源码
    ├── wrangler.toml          KV 绑定与路由配置（需填自己的 ID）
    ├── .env.example           需要配置的环境变量
    └── README.md              Worker 部署说明
```

## 快速开始

详细步骤见 [`docs/manual-win10.md`](docs/manual-win10.md)，这里是概览。

### 第一步：部署服务端

按手册第 3–9 步，在 Windows 上装 WSL2、Ubuntu 22.04、Docker，然后拉起容器。

配置里的 `LLM.base_url` 指向你的问答路由地址，`api_key` 填路由的管理令牌。

### 第二步：部署问答路由

```bash
cd worker
npm install
# 编辑 wrangler.toml，填入 account_id、KV id、你的域名
npx wrangler kv namespace create QA
npx wrangler secret put UPSTREAM_KEY    # 填大模型 API Key
npx wrangler deploy
```

问答表存在 KV 里，key 为 `qa_table`，格式见 `scripts/qa.json`。

### 第三步：烧固件配网

板型 `bread-compact-wifi`（ESP32-S3 N16R8），OTA 地址填 `http://<主机IP>:8003/xiaozhi/ota/`，引脚定义见手册第 13 节。

## 复刻一次要下载多少数据

这是整套方案最大的成本项，和代码体积无关：

| 内容 | 体积 | 说明 |
| --- | --- | --- |
| 本仓库 | 77 KB | 手册 + 脚本 + 源码 |
| WSL 安装包 | 680 MB | 仅 Win10 需要，Win11 一般自带 |
| Ubuntu 22.04 rootfs | 28 MB | 最小系统镜像 |
| xiaozhi-esp32-server 镜像 | **10.8 GB** | 占绝大部分 |
| **合计** | **约 11.5 GB** | 首次部署一次性下载 |

如果目标机器不方便走大流量（比如用手机热点），可以省掉镜像这 10.8GB：在已部署好的机器上导出镜像，用 U 盘或局域网拷过去。

```bash
# 已部署的机器上导出
docker save -o xiaozhi-server.tar ghcr.nju.edu.cn/xinnan-tech/xiaozhi-esp32-server:server_latest

# 目标机器上导入
docker load -i xiaozhi-server.tar
```

## 几个关键设计

**固定问答优先。** 常见问题（自我介绍、能力范围、固定回复）走本地问答表，响应在毫秒级，不消耗大模型额度，内容完全可控。相似度低于阈值才转给大模型。

**大模型只是兜底。** 用免费的 `glm-4.7-flash`，且关闭 thinking（这类模型默认把 token 花在推理上，正文会空）。提示词里要求口语化、禁用 Markdown，避免 TTS 念出符号。

**WSL 保活是刚需。** WSL 实例在没有活动会话时会被系统回收，systemd 随之关闭，Docker 和容器一起停。表现为容器每分钟重启一次。必须用常驻 `sleep infinity` 会话把实例钉住，光配 `.wslconfig` 不够。

**端口转发必须做。** WSL 只把端口绑在 `127.0.0.1`，局域网设备连不上。`netsh portproxy` 在 WSL 环境下会和 `wslrelay` 抢端口绑定，规则显示存在但连接被拒，只能用用户态转发。

## 硬件

| 部件 | 型号 |
| --- | --- |
| 主控 | ESP32-S3 N16R8（16MB Flash / 8MB PSRAM） |
| 麦克风 | INMP441（I2S） |
| 功放 | MAX98357A（I2S） |
| 屏幕、舵机 | 不需要 |

接线见手册第 13 节。

## 使用边界

这是个人自建方案的技术记录，不是开箱即用的产品：

- **不承诺稳定性**：脚本在作者的一台机器（Win10 + WSL2 + Docker）上调通，换系统、换版本、换网络环境都可能出问题
- **不建议直接上生产**：没有权限体系、并发处理、监控告警、失败重试，属于个人自用级别
- **商用请自行评估**：一旦对外提供服务，语音采集涉及《个人信息保护法》，模型 API 也有各自的服务条款，合规责任在使用者
- **无技术支持义务**：Issue 欢迎提，但不承诺响应时效

## 第三方组件

本项目代码为原创，未包含下列项目的源码副本；这些组件按各自许可独立分发，使用时请遵守其条款。

| 组件 | 用途 | 许可 |
| --- | --- | --- |
| [xiaozhi-esp32-server](https://github.com/xinnan-tech/xiaozhi-esp32-server) | 语音服务端（ASR → LLM → TTS 编排） | MIT |
| [xiaozhi-esp32](https://github.com/78/xiaozhi-esp32) | ESP32 固件 | MIT |
| [SenseVoice](https://github.com/FunAudioLLM/SenseVoice) | 语音识别模型 | MIT |
| Cloudflare Workers | 问答路由托管 | 平台服务条款 |
| GLM-4-Flash | 大模型兜底 | 智谱开放平台条款 |

## 许可

MIT License，Copyright (c) 2026 aaa923。

- **可自由使用**：复制、修改、分发、商用都可以，无需事先取得授权
- **须保留声明**：分发时须保留版权声明与本许可声明，不得删除署名——这是 MIT 唯一的硬性要求，也是作者身份的唯一凭据
- **免责**：软件按「现状」提供，不附带任何明示或默示担保（适销性、特定用途适用性、不侵权均不作保证）。因使用本项目产生的任何直接或间接损失，作者不承担责任
- **无技术支持义务**：不提供商业技术支持；部署问题欢迎提 Issue，但不承诺响应时效

> 若你打算把本项目用于商业产品或对外服务，请自行评估合规、安全与数据隐私风险，并遵守所依赖的第三方组件（xiaozhi-esp32-server、Docker、Cloudflare、各家模型 API）各自的许可与服务条款。

完整条款见 [LICENSE](LICENSE)。
