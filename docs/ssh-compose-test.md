# VPS-16 本地 SSH 与 Compose 验收

只在自有、可丢弃的隔离 Linux Docker 环境运行。需要 Node 22、已按锁文件安装 `cloud` 和 `tests/cloud` 依赖、Docker 和本地 Linux amd64 镜像。下面用 Bash 建独立的 Docker-in-Docker 主机。外层需允许特权容器，禁止挂入宿主 Docker 套接字、宿主目录和真实凭据。先审查镜像来源及该环境的隔离条件，禁止在生产或不可信 CI 中运行。内层 Docker 只监听 Unix socket，SSH 只映射本机回环。测试会覆盖该临时主机 deploy 用户的 authorized_keys。

```bash
set -eu
box=sb-vps16-$(openssl rand -hex 6)
docker pull registry:2
docker pull python:3.12-slim
docker run -d --rm --name "$box" --privileged -p 127.0.0.1::22 docker:29-dind \
  dockerd --host=unix:///var/run/docker.sock --storage-driver=overlay2
trap 'docker stop "$box"' EXIT
docker exec "$box" sh -ec '
  apk add --no-cache openssh-server python3
  ln -s /usr/local/bin/docker /usr/bin/docker
  adduser -D -G docker deploy
  echo "deploy:$(head -c 32 /dev/urandom | base64)" | chpasswd
  ssh-keygen -A
  mkdir -m700 /home/deploy/.ssh
  chown deploy:docker /home/deploy/.ssh
  /usr/sbin/sshd -o PasswordAuthentication=no -o KbdInteractiveAuthentication=no -o PermitRootLogin=no -o AllowUsers=deploy -o DisableForwarding=yes
  docker info --format "{{.ServerVersion}}"
  docker compose version'
docker image save registry:2 python:3.12-slim | docker exec -i "$box" docker image load
docker exec "$box" docker run -d --network host -e REGISTRY_HTTP_ADDR=127.0.0.1:80 registry:2
for n in 1 2; do
  ref="127.0.0.1/springbok/web:v$n"
  sha=$(printf '%040d' 0 | tr 0 "$n")
  docker exec -i "$box" docker build -q -t "$ref" - <<EOF
FROM python:3.12-slim
LABEL org.opencontainers.image.version=V1.0.$n org.opencontainers.image.revision=$sha
RUN mkdir /www && echo v$n > /www/index.html
HEALTHCHECK --interval=1s --timeout=2s CMD python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8080/')"
CMD ["python","-m","http.server","8080","-d","/www"]
EOF
  docker exec "$box" docker push "$ref"
done
node tests/cloud/ssh-compose-live.mjs "$box"
```

测试入口只替换回环 DNS 解析。先用测试 Access 身份生成连接并安装临时公钥，然后用随机部署 key 和无 Cookie 请求完成首装、错误镜像元数据拒绝、升级、独立核验与回滚。每次等待真实闹钟和 SSH 回执，核对实例、版本、提交标签、摘要、应用环境和 HTTP 响应。测试提交标签为夹具值，不代表业务源码证明。失败时保留原任务结论，不重发未知结果。

可选 Gateway 代理回归在该主机另装 `nginx nginx-mod-http-js openssl`，只取 Gateway 仓库的 `deploy/nginx` 到测试目录。把副本中 `rate=60r/m`、`burst=10` 和 `limit_conn gateway_vps_gateway_api_conn 6` 分别改为 `rate=2000r/m`、`burst=333` 和 `limit_conn gateway_vps_gateway_api_conn 200`，核对默认 32 MiB、两个 Responses 路径 128 MiB 和原请求头白名单。测试前后以 deploy 身份运行 `python3 check-example.py --codex-smoke` 并比对 `.conf`、`.js` 的 SHA-256。该测试使用回环上游，不测真实公网、生产配置或并发承载量。
