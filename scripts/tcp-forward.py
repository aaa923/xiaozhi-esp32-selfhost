#!/usr/bin/env python3
"""TCP 端口转发器：把局域网 IP 上的 8000/8003 转发到 127.0.0.1 上的 WSL 服务。

用途：WSL 的端口只由 wslrelay 绑在 127.0.0.1，局域网访问不到。
本程序监听 <本机局域网IP>:8000,8003，把流量转发给 127.0.0.1:8000,8003。

用法：
    python tcp-forward.py --listen-ip 192.168.1.100 --ports 8000,8003
    python tcp-forward.py              # 自动探测本机局域网 IP
"""

import argparse
import asyncio
import socket
import sys


def detect_lan_ip() -> str:
    """通过 UDP 路由探测本机对外使用的 IP（不会真的发包）。"""
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        s.connect(("8.8.8.8", 80))
        return s.getsockname()[0]
    except Exception:
        return "127.0.0.1"
    finally:
        s.close()


async def pipe(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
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


async def handle(
    reader: asyncio.StreamReader,
    writer: asyncio.StreamWriter,
    target_host: str,
    port: int,
) -> None:
    try:
        remote_reader, remote_writer = await asyncio.open_connection(target_host, port)
    except Exception as exc:
        print(f"[error] connect {target_host}:{port} failed: {exc}", flush=True)
        try:
            writer.close()
        except Exception:
            pass
        return
    await asyncio.gather(
        pipe(reader, remote_writer),
        pipe(remote_reader, writer),
    )


async def main() -> None:
    parser = argparse.ArgumentParser(description="LAN -> 127.0.0.1 TCP 端口转发")
    parser.add_argument("--listen-ip", default=None, help="监听的本机局域网 IP，默认自动探测")
    parser.add_argument("--target", default="127.0.0.1", help="转发目标地址，默认 127.0.0.1")
    parser.add_argument("--ports", default="8000,8003", help="端口列表，逗号分隔")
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
            print(f"[forward] {listen_ip}:{port}  ->  {args.target}:{port}", flush=True)
        except Exception as exc:
            print(f"[error] bind {listen_ip}:{port} failed: {exc}", flush=True)

    if not servers:
        print("[fatal] 没有任何端口绑定成功，退出", flush=True)
        sys.exit(1)

    print("[ready] 转发已启动，Ctrl+C 退出", flush=True)
    await asyncio.Event().wait()


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        print("\n[stop] 已退出", flush=True)
