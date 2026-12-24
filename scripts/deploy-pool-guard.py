#!/usr/bin/env python3
"""池子重建护栏：服务器上重建主池/开发池的唯一入口。

根治 2026-12-23 事故：开发池 4183 重建时漏带 --env-file .env.devpool，
网关误用主池密钥，双预览轮询 401 并触发 IP 封禁。
原则：实例→compose 文件/环境文件/项目名/端口的映射只写在这里一处，
禁止再手敲 docker compose 重建池子。默认 dry-run，只打印将执行的命令；
加 --execute 才真正重建。密钥只在本机比对指纹，永不回显。

映射已于 2026-12-24 对服务器 118.89.137.41 实测核对（docker ps 标签）：
  main  wifree-pool     compose.pool.yml     .env         网关 4181（监控 4182、面板 4184 同项目）
  dev   wifree-devpool  compose.devpool.yml  .env.devpool 网关 4183（容器内 4181）
在服务器仓库根目录（/root/wifree）运行：
  python3 scripts/deploy-pool-guard.py --instance dev            # dry-run
  python3 scripts/deploy-pool-guard.py --instance dev --execute  # 真重建
"""
import argparse
import hashlib
import pathlib
import subprocess
import sys
import urllib.error
import urllib.request

INSTANCES = {
    "main": {"port": 4181, "env_file": ".env", "compose": "compose.pool.yml", "project": "wifree-pool"},
    "dev": {"port": 4183, "env_file": ".env.devpool", "compose": "compose.devpool.yml", "project": "wifree-devpool"},
}
KEY_NAME = "AGENT_DESK_EXCHANGE_KEY"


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


def rebuild_command(inst):
    cfg = INSTANCES[inst]
    return ["docker", "compose", "--env-file", cfg["env_file"], "-p", cfg["project"],
            "-f", cfg["compose"], "up", "-d", "--build"]


def smoke(inst):
    """重建后冒烟：健康接口 200、未授权访问受保护接口 401。"""
    port = INSTANCES[inst]["port"]
    results = []
    for path, want in (("/api/tasks/health", 200), ("/api/tasks", 401)):
        try:
            with urllib.request.urlopen(f"http://127.0.0.1:{port}{path}", timeout=10) as resp:
                got = resp.status
        except urllib.error.HTTPError as e:
            got = e.code
        except Exception as e:  # 连接失败等
            got = str(e)
        results.append((path, want, got, got == want))
    return results


def main():
    ap = argparse.ArgumentParser(description="池子重建护栏（默认 dry-run）")
    ap.add_argument("--instance", choices=INSTANCES, required=True)
    ap.add_argument("--execute", action="store_true", help="真正重建；不加只打印命令")
    args = ap.parse_args()

    cmd = rebuild_command(args.instance)
    print(("[execute] " if args.execute else "[dry-run] ") + " ".join(cmd))
    print(f"[{'execute' if args.execute else 'dry-run'}] 冒烟: "
          f"GET :{INSTANCES[args.instance]['port']}/api/tasks/health 应 200，"
          f"GET /api/tasks 未授权应 401")
    if not args.execute:
        return 0

    errors = preflight(args.instance)
    if errors:
        for e in errors:
            print(e, file=sys.stderr)
        return 1
    print("预检通过：环境文件/compose 存在、项目名一致、两池密钥指纹不同。")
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
