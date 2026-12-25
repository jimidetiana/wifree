#!/usr/bin/env python3
"""一键更新服务器上的个人端预览版（默认 4185）。

用法：python3 scripts/deploy-preview.py [--port 4186 --remote-dir /root/wifree-preview2 --project wifree-preview2]
多实例：不同端口/目录/项目名即独立实例（独立数据卷与口令），如 4186 交互测试实例。
流程：打包本地源码（不含 node_modules/dist/.git）→ 经 SSH overlay 到
服务器 /root/wifree-preview → 确保 .env 有 PREVIEW_KEY（没有则服务器本地
生成，chmod 600，不回显）→ docker compose 重建 → 本机冒烟。
每轮改完个人端跑一次，用户刷新预览链接即可看到，不用本地再跑。

环境变量：PREVIEW_SSH_HOST（默认 root@118.89.137.41）、PREVIEW_SSH_PORT
（默认 443）、PREVIEW_SSH_KEY（默认 ~/.ssh/id_ed25519）；https_proxy 存在
时自动走 CONNECT 代理（与 pool-server/ssh-pool.py 同口径）。
"""
import io
import os
import subprocess
import sys
import tarfile
import urllib.parse
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
HOST = os.environ.get('PREVIEW_SSH_HOST', 'root@118.89.137.41')
PORT = os.environ.get('PREVIEW_SSH_PORT', '443')
KEY = os.environ.get('PREVIEW_SSH_KEY', os.path.expanduser('~/.ssh/id_ed25519'))
import argparse
_ap = argparse.ArgumentParser()
_ap.add_argument('--port', default='4185')
_ap.add_argument('--remote-dir', default='/root/wifree-preview')
_ap.add_argument('--project', default='wifree-preview')
_args = _ap.parse_args()
PORT_NUM = _args.port
REMOTE_DIR = _args.remote_dir
PROJECT = _args.project
EXCLUDE = {'node_modules', 'dist', '.git', 'data', '.env'}


def ssh_cmd(remote):
    cmd = ['ssh', '-i', KEY, '-o', 'IdentitiesOnly=yes',
           '-o', 'StrictHostKeyChecking=accept-new', '-o', 'ConnectTimeout=15']
    proxy = os.environ.get('https_proxy') or os.environ.get('HTTPS_PROXY')
    if proxy:
        p = urllib.parse.urlparse(proxy)
        cmd += ['-o', f'ProxyCommand=nc -X connect -x {p.hostname}:{p.port} '
                      f'-P {p.username}:{p.password} %h %p']
    return cmd + ['-p', PORT, HOST, remote]


def pack():
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode='w:gz') as tar:
        for path in sorted(ROOT.rglob('*')):
            rel = path.relative_to(ROOT)
            if any(part in EXCLUDE for part in rel.parts):
                continue
            if path.is_file():
                tar.add(path, arcname=str(rel))
    return buf.getvalue()


def main():
    payload = pack()
    print(f'打包 {len(payload) / 1e6:.1f} MB，上传 overlay 到 {REMOTE_DIR} …')
    remote = (
        f'mkdir -p {REMOTE_DIR} && tar -xzf - -C {REMOTE_DIR} && cd {REMOTE_DIR} && '
        # overlay 权限修复（与护栏同口径）：源码 a+rX，但 .env* 绝不放开、强制 600
        "find . -name '.env*' -prune -o -exec chmod a+rX {} + && "
        'chmod 600 .env* 2>/dev/null; '
        'touch .env && chmod 600 .env && '
        'grep -q "^PREVIEW_KEY=" .env || '
        'echo "PREVIEW_KEY=$(head -c 24 /dev/urandom | base64 | tr -d \"/+=\" | head -c 32)" >> .env; '
        f'sed -i "/^PREVIEW_PORT=/d;/^PREVIEW_PROJECT=/d;/^PREVIEW_PUBLIC_URL=/d" .env; '
        f'echo "PREVIEW_PORT={PORT_NUM}" >> .env; echo "PREVIEW_PROJECT={PROJECT}" >> .env; '
        f'echo "PREVIEW_PUBLIC_URL=http://{HOST.split("@")[-1]}:{PORT_NUM}" >> .env; chmod 600 .env; '
        'docker compose -f compose.preview.yml up -d --build && '
        'for i in $(seq 1 30); do '
        '  code=$(curl -s -o /dev/null -w "%{http_code}" http://127.0.0.1:{PORT_NUM}/ || true); '
        '  [ "$code" = 200 ] && break; sleep 2; done; '
        'echo "preview page http=$code"; '
        'KEY=$(grep "^PREVIEW_KEY=" .env | cut -d= -f2-); '
        'curl -s -o /dev/null -w "preview shop page http=%{http_code}\\n" '
        '-H "Authorization: Bearer $KEY" http://127.0.0.1:{PORT_NUM}/shop; '
        'curl -s -o /dev/null -w "unauth api http=%{http_code}\\n" http://127.0.0.1:{PORT_NUM}/api/state; '
        'KEY=$(grep "^PREVIEW_KEY=" .env | cut -d= -f2-); '
        'curl -s -H "Authorization: Bearer $KEY" http://127.0.0.1:{PORT_NUM}/api/health; echo; '
        'docker compose -f compose.preview.yml ps --format "{{.Name}} {{.Status}}"'
    )
    remote = remote.replace('{PORT_NUM}', PORT_NUM).replace('__PORT__', PORT_NUM)
    r = subprocess.run(ssh_cmd(remote), input=payload, timeout=900)
    sys.exit(r.returncode)


if __name__ == '__main__':
    main()
