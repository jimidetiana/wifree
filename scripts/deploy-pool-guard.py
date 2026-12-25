#!/usr/bin/env python3
"""池子重建护栏：服务器上重建主池/开发池的唯一入口。

根治 2026-12-23 事故：开发池 4183 重建时漏带 --env-file .env.devpool，
网关误用主池密钥，双预览轮询 401 并触发 IP 封禁。
原则：实例→compose 文件/环境文件/项目名/端口的映射只写在这里一处，
禁止再手敲 docker compose 重建池子。默认 dry-run，只打印将执行的命令；
加 --execute 才真正重建。密钥只在本机比对指纹，永不回显。
重建前自动修复 overlay 文件权限（a+rX、.env* 强制 600），重建后
冒烟带短重试（网关刚启动不误报）。

映射已于 2026-12-24 对服务器 118.89.137.41 实测核对（docker ps 标签）：
  main  wifree-pool     compose.pool.yml     .env         网关 4181（监控 4182、面板 4184 同项目）
  dev   wifree-devpool  compose.devpool.yml  .env.devpool 网关 4183（容器内 4181）
在服务器仓库根目录（/root/wifree）运行：
  python3 scripts/deploy-pool-guard.py --instance dev            # dry-run
  python3 scripts/deploy-pool-guard.py --instance dev --execute  # 真重建
"""
import argparse
import hashlib
import os
import pathlib
import stat
import subprocess
import sys
import time
import urllib.error
import urllib.request

INSTANCES = {
    "main": {"port": 4181, "env_file": ".env", "compose": "compose.pool.yml", "project": "wifree-pool"},
    "dev": {"port": 4183, "env_file": ".env.devpool", "compose": "compose.devpool.yml", "project": "wifree-devpool"},
}
KEY_NAME = "AGENT_DESK_EXCHANGE_KEY"
# 网关刚重建完可能还没监听/后端还没就绪，冒烟在时限内重试再判失败，
# 避免 2026-12-25 那样几秒后手动复测正常、护栏却报 FAIL。
SMOKE_TIMEOUT_SECONDS = 30
SMOKE_INTERVAL_SECONDS = 2
# overlay 上传的文件常带 660，容器内非 root 用户读不了导致 backend
# 不健康（已出现三次）。重建前统一修复，见 fix_overlay_permissions。
PERMISSION_SKIP_DIRS = {".git", "node_modules", "data", "dist"}


def key_fingerprint(env_file):
    """读环境文件里交换密钥的指纹（只返回哈希前缀，永不回显原文）。"""
    for line in pathlib.Path(env_file).read_text().splitlines():
        if line.startswith(KEY_NAME + "="):
            value = line.split("=", 1)[1].strip().strip('"').strip("'")
            if value:
                return hashlib.sha256(value.encode()).hexdigest()[:12]
    return None


def preflight(inst):
    """重建前检查，任一不过就拒绝。返回错误信息列表（空=通过）。"""
    errors = []
    cfg = INSTANCES[inst]
    for name in (cfg["env_file"], cfg["compose"]):
        if not pathlib.Path(name).is_file():
            errors.append(f"缺少 {name}，拒绝重建（请在服务器仓库根目录运行）")
    if errors:
        return errors
    # compose 里的项目名必须与映射一致，防止拿错文件重建到另一个实例
    for line in pathlib.Path(cfg["compose"]).read_text().splitlines():
        if line.startswith("name:"):
            if line.split(":", 1)[1].strip() != cfg["project"]:
                errors.append(f"{cfg['compose']} 项目名与映射 {cfg['project']} 不一致，拒绝重建")
            break
    else:
        errors.append(f"{cfg['compose']} 没有 name: 项目名，拒绝重建")
    # 两实例密钥必须不同且都存在（只比指纹）
    prints = {k: key_fingerprint(v["env_file"]) for k, v in INSTANCES.items()}
    if not all(prints.values()):
        errors.append("某个环境文件缺 AGENT_DESK_EXCHANGE_KEY，拒绝重建")
    elif prints["main"] == prints["dev"]:
        errors.append("主池与开发池密钥相同，拒绝重建")
    return errors


def fix_overlay_permissions(root="."):
    """overlay 权限修复固定化：源码树统一 chmod a+rX，密钥文件强制 600。

    a+rX 语义：所有人可读；目录和原本可执行的文件再加可执行。
    .env* 一律收紧到 600（绝不能被 a+r 放开）；跳过 .git/node_modules/
    data/dist 与符号链接（chmod 会跟随链接改到目标）。
    返回 (修复个数, 错误列表)；有错误时调用方应拒绝重建。
    """
    fixed = 0
    errors = []

    def apply(path, is_dir):
        nonlocal fixed
        try:
            mode = stat.S_IMODE(os.lstat(path).st_mode)
            if pathlib.Path(path).name.startswith(".env") and not is_dir:
                want = 0o600
            else:
                want = mode | 0o444
                if is_dir or mode & 0o111:
                    want |= 0o111
            if want != mode:
                os.chmod(path, want)
                fixed += 1
        except OSError as e:
            errors.append(f"权限修复失败 {path}: {e}")

    apply(root, True)
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = [d for d in dirnames
                       if d not in PERMISSION_SKIP_DIRS
                       and not os.path.islink(os.path.join(dirpath, d))]
        for name in dirnames:
            apply(os.path.join(dirpath, name), True)
        for name in filenames:
            path = os.path.join(dirpath, name)
            if not os.path.islink(path):
                apply(path, False)
    return fixed, errors


def rebuild_command(inst):
    cfg = INSTANCES[inst]
    return ["docker", "compose", "--env-file", cfg["env_file"], "-p", cfg["project"],
            "-f", cfg["compose"], "up", "-d", "--build"]


def _fetch_status(url, timeout):
    try:
        with urllib.request.urlopen(url, timeout=timeout) as resp:
            return resp.status
    except urllib.error.HTTPError as e:
        return e.code
    except Exception as e:  # 连接失败等（网关还没起来时最常见）
        return str(e)


def smoke(inst, timeout=SMOKE_TIMEOUT_SECONDS, interval=SMOKE_INTERVAL_SECONDS,
          fetch=None, sleep=time.sleep, clock=time.monotonic):
    """重建后冒烟：健康接口 200、未授权访问受保护接口 401。

    网关刚启动时立刻请求会误报 FAIL，故在 timeout 秒内每 interval 秒
    重试一轮，全部通过即返回；超时才返回最后一轮结果判失败。
    """
    fetch = fetch or _fetch_status
    port = INSTANCES[inst]["port"]
    checks = (("/api/tasks/health", 200), ("/api/tasks", 401))
    deadline = clock() + timeout
    while True:
        results = []
        for path, want in checks:
            remaining = max(1.0, deadline - clock())
            got = fetch(f"http://127.0.0.1:{port}{path}", min(5.0, remaining))
            results.append((path, want, got, got == want))
        if all(passed for *_, passed in results):
            return results
        remaining = deadline - clock()
        if remaining <= 0:
            return results
        sleep(min(interval, remaining))


def main():
    ap = argparse.ArgumentParser(description="池子重建护栏（默认 dry-run）")
    ap.add_argument("--instance", choices=INSTANCES, required=True)
    ap.add_argument("--execute", action="store_true", help="真正重建；不加只打印命令")
    args = ap.parse_args()

    cmd = rebuild_command(args.instance)
    print(("[execute] " if args.execute else "[dry-run] ") + " ".join(cmd))
    print(f"[{'execute' if args.execute else 'dry-run'}] overlay 权限修复: "
          "源码树 chmod a+rX（.env* 强制 600，跳过 .git/node_modules/data/dist）")
    print(f"[{'execute' if args.execute else 'dry-run'}] 冒烟: "
          f"GET :{INSTANCES[args.instance]['port']}/api/tasks/health 应 200，"
          f"GET /api/tasks 未授权应 401"
          f"（{SMOKE_TIMEOUT_SECONDS} 秒内每 {SMOKE_INTERVAL_SECONDS} 秒重试，超时才判失败）")
    if not args.execute:
        return 0

    errors = preflight(args.instance)
    if errors:
        for e in errors:
            print(e, file=sys.stderr)
        return 1
    print("预检通过：环境文件/compose 存在、项目名一致、两池密钥指纹不同。")
    fixed, perm_errors = fix_overlay_permissions()
    if perm_errors:
        for e in perm_errors:
            print(e, file=sys.stderr)
        print("overlay 权限修复未完成，拒绝重建", file=sys.stderr)
        return 1
    print(f"overlay 权限修复完成：调整 {fixed} 处（a+rX，.env* 保持 600）。")
    r = subprocess.run(cmd)
    if r.returncode != 0:
        print(f"重建失败，docker compose 退出码 {r.returncode}", file=sys.stderr)
        return r.returncode
    ok = True
    for path, want, got, passed in smoke(args.instance):
        print(f"冒烟 {path}: 期望 {want}，实际 {got} {'OK' if passed else 'FAIL'}")
        ok = ok and passed
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
