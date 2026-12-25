# 172.17.1.96 服务器应用部署与环境说明

> 目标：为后续「自动化部署 Agent」提供技术规范、环境约束和操作接口。
> 服务器：`172.17.1.96`（`test224-mid-app-web1`）
> 登录用户：`winning`（已配置本机免密 SSH）

---

## 1. 部署架构总览

```text
用户请求
   │
   ▼
Nginx（/winning/winmid/nginx）
   ├── 8888（HTTP）/ 443（HTTPS）
   ├── 静态前端：/winning/app/html/{webui-*}/
   └── 反向代理：/winning/winmid/nginx/conf/vhost/*.conf
           │
           ▼
后端 Java 服务（/winning/app/winning-dps-df-{module}/{version}/{port}/）
   ├── startup.sh / stop.sh
   ├── update_deploy.sh（CI 包下载 + 解压）
   ├── run.sh（实际 JVM 启动命令）
   └── application.properties + boot/（业务 jar）
```

**核心路径约定**

| 用途 | 路径 |
|---|---|
| 应用根目录 | `/winning/app/` |
| 后端服务 | `/winning/app/winning-dps-df-{module}/{version}/{port}/` |
| 前端发布目录 | `/winning/app/html/{webui-module}/` |
| 前端源/解压目录 | `/winning/app/winning-dps-df-{module}-web-html/` |
| Nginx | `/winning/winmid/nginx/` |
| 日志 | `/winning/log/{appid}[-{port}]/` |
| CI 包服务器 | `http://172.16.7.77:18081/release/...` 或 `http://172.16.0.198:2200/release/ci-package/...` |

---

## 2. 后端服务部署

### 2.1 目录结构（以 dataintegration 为例）

```text
/winning/app/winning-dps-df-dataintegration/1.0.1/6810/
├── startup.sh                 # 启动入口
├── stop.sh                    # 停止入口
├── run.sh                     # JVM 启动脚本（startup.sh 调用）
├── update_deploy.sh           # 部署更新脚本
├── application.properties     # Spring 配置
├── confCenter.json            # 配置中心相关
├── launcher-1.3-SNAPSHOT.jar  # 启动器 jar
├── server.pid                 # 进程 PID
├── boot/                      # 业务 jar、依赖、资源
├── boot/patch/                # 补丁目录（update_deploy.sh 创建）
├── logs/ -> /winning/log/...  # 日志软链接
└── data/                      # 业务数据
```

### 2.2 部署包来源与更新流程

每个后端服务目录下都有 `update_deploy.sh`，模板逻辑一致：

```bash
# 关键变量
export app_root_path="/winning/app/"
export appid="6810"
export appname="winning-dps-df-dataintegration"
export version="1.0.1"
export port="6810"
export source_pkg_url="http://172.16.0.198:2200/release/ci-package/.../xxx.zip"
export app_deploy_path="$app_root_path/$appname/$version/$port"

# 部署步骤
rm -rf $app_deploy_path/boot/*                    # 1. 清空旧 boot
wget --directory-prefix=$app_deploy_path \
     $source_pkg_url -O $app_full_filename        # 2. 下载新包
cd $app_deploy_path
unzip -o -d $app_deploy_path $app_zip_name        # 3. 解压覆盖
rm -rf $app_zip_name                              # 4. 删除 zip
mkdir -p $app_deploy_path/boot/patch              # 5. 确保补丁目录存在
```

**注意**
- `update_deploy.sh` 只负责「下载 + 解压」，**不会自动重启服务**。
- 更新后需要手动执行 `stop.sh` + `startup.sh`。
- 部署包命名：`{appname}-{yyyyMMddHHmmss}.zip`。
- 包服务器不唯一，不同模块可能指向 `172.16.7.77:18081` 或 `172.16.0.198:2200`。

### 2.3 启停方式

```bash
# 启动
cd /winning/app/winning-dps-df-{module}/{version}/{port}
sh startup.sh

# 停止
cd /winning/app/winning-dps-df-{module}/{version}/{port}
sh stop.sh
```

**startup.sh 逻辑**
1. 设置 `WINAPPID`、`WINPORT`、`JARFILE`、内存参数等环境变量。
2. 通过 `ps aux | grep $APP_DEPLOY_PATH` 检测是否已启动。
3. source 同目录 `run.sh`（公共 `/winning/app/common/run.sh` 不存在，使用本地 `run.sh`）。

**stop.sh 逻辑**
1. 通过 `ps aux | grep $APP_DEPLOY_PATH` 找 PID。
2. 先 `kill -15` 优雅停止，最多等 15 秒。
3. 未停止则 `kill -9` 强杀，并处理僵尸进程。

### 2.4 当前运行状态（2026-12-25 快照）

| 模块 | 端口 | 部署目录 | 运行状态 | 备注 |
|---|---|---|---|---|
| modular | 8848 | `/winning/app/winning-dps-df-modular/1.0.1/8848` | ✅ 运行中 | 注册中心/Nacos |
| basedata | 8700 | `/winning/app/winning-dps-df-basedata/1.0.1/8700` | ✅ 运行中 | 带 jmx_exporter |
| dataengine | 6911 | `/winning/app/winning-dps-df-dataengine/1.0.1/6911` | ✅ 运行中 | ⚠️ CPU 长期 99% |
| dataintegration | 6810 | `/winning/app/winning-dps-df-dataintegration/1.0.1/6810` | ✅ 运行中 | -Xms2g -Xmx5g |
| frame | 51980 | `/winning/app/winning-dps-df-frame/1.0.1/51980` | ✅ 运行中 | 2026-12-25 刚更新 |
| datamodel | — | `/winning/app/winning-dps-df-datamodel/` | ✅ 运行中 | root 启动，独立 jar |
| dataasset | 51890 | `/winning/app/winning-dps-df-dataasset/1.0.1/51890` | ❌ 未运行 | 有部署脚本 |
| dataengine | 6921 | `/winning/app/winning-dps-df-dataengine/1.0.1/6921` | ❌ 未运行 | 有部署脚本 |
| dataintegration | 6820 | `/winning/app/winning-dps-df-dataintegration/1.0.1/6820` | ❌ 未运行 | 有部署脚本 |
| dataquality | 50910 | `/winning/app/winning-dps-df-dataquality/1.0.1/50910` | ❌ 未运行 | 有部署脚本 |
| datasecurity | 51900 | `/winning/app/winning-dps-df-datasecurity/1.0.1/51900` | ❌ 未运行 | 另有 51900bak |
| dataservice-api | 5127 | `/winning/app/winning-dps-df-dataservice-api/1.0.1/5127` | ❌ 未运行 | 有部署脚本 |
| dataservice-gateway | 5125 | `/winning/app/winning-dps-df-dataservice-gateway/1.0.1/5125` | ❌ 未运行 | 有部署脚本 |
| datatransfer | 8190 | `/winning/app/winning-dps-df-datatransfer/1.0.1/8190` | ❌ 未运行 | 有部署脚本 |
| devops | 51930 | `/winning/app/winning-dps-df-devops/1.0.1/51930` | ❌ 未运行 | 有部署脚本 |
| schedule | 51960 | `/winning/app/winning-dps-df-schedule/1.0.1/51960` | ❌ 未运行 | 有部署脚本 |

---

## 3. 前端部署

### 3.1 目录结构

```text
# 前端解压/工作目录
/winning/app/winning-dps-df-{module}-web-html/
├── dps-df-{module}-web/          # 部分模块有这层
│   └── webui-{module}/
│       ├── index.html
│       ├── css/  js/  fonts/  img/  static/
│       └── build.number / comment.info
└── webui-{module}/               # 部分模块直接放在根下
    └── ...

# Nginx 实际服务目录
/winning/app/html/
├── webui-basedata/
├── webui-integration/
├── webui-devops/
├── webui-datafactory/
└── ...（含多个 .bak / 历史版本目录）
```

### 3.2 部署方式

目前观察到的前端部署是**手动解压/复制**模式：

1. CI 产出前端 zip 包，例如：
   - `/winning/app/html/winning-dps-df-dataintegration-web-20261110202105.zip`
2. 解压到 `winning-dps-df-{module}-web-html/` 或临时目录。
3. 将 `webui-{module}` 目录同步到 `/winning/app/html/`。
4. 历史版本通过目录改名保留，如 `webui-integration-1110`、`webui-devops-bak20260521`。

**前端产物特征**
- `build.number`：构建号
- `comment.info` / `comment.info.json`：构建备注
- `index.html` 入口 + `css/js/fonts/img/static` 资源目录

### 3.3 Nginx 前端路由

`winning-web-all.conf` 中通用规则：

```nginx
location ~ /((web|webui)-[\-a-z]+) {
    root   /winning/app/html/;
    index  index.html index.htm;
    set $dir $1;
    try_files $uri $uri/ /$dir/index.html;
    # html 不缓存
}
```

即 `/webui-integration/...` 直接映射到 `/winning/app/html/webui-integration/...`。

---

## 4. Nginx 配置

### 4.1 核心文件

| 文件 | 说明 |
|---|---|
| `/winning/winmid/nginx/conf/nginx.conf` | 主配置，include `vhost/*.conf` |
| `/winning/winmid/nginx/conf/vhost/https.conf` | 8888 + 443 server 块 |
| `/winning/winmid/nginx/conf/vhost/winning-dps-df-{module}.conf` | 后端 upstream 定义 |
| `/winning/winmid/nginx/conf/default.d/default_df-{module}.conf` | 后端 location 反向代理 |
| `/winning/winmid/nginx/conf/default.d/winning-web-all.conf` | 前端通用 location |

### 4.2 反向代理示例

```nginx
# vhost/winning-dps-df-dataintegration.conf
upstream winning-dps-df-dataintegration {
    server 172.17.1.96:6810;
    check interval=3000 rise=2 fall=5 timeout=1000 type=tcp;
}

# default.d/default_df-dataintegration.conf
location ^~/dataintegration/ {
    proxy_pass http://winning-dps-df-dataintegration/;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    ...
}
```

### 4.3 运维命令

```bash
# 测试配置
/winning/winmid/nginx/sbin/nginx -t

# 重载
/winning/winmid/nginx/sbin/nginx -s reload

# systemd 管理
systemctl status nginx
systemctl reload nginx
```

---

## 5. 日志与监控

### 5.1 日志路径

```text
/winning/log/{appid}[-{port}]/
├── logs/          # 业务日志
├── gc/            # GC 日志
└── error/         # 错误日志、heapdump
```

服务目录下通常有软链接：
```bash
/winning/app/winning-dps-df-{module}/{version}/{port}/ms_logs -> /winning/log/{appid}-{port}/logs
```

### 5.2 JVM 监控

部分服务启动参数包含：
```bash
-javaagent:/winning/winmon/exporter/jmx_exporter/jmx_prometheus_javaagent-1.5.0.jar={port+2}:/winning/winmon/exporter/jmx_exporter/config.yaml
```

例如：
- basedata：业务端口 8700，JMX exporter 端口 8702
- dataengine：业务端口 6911，JMX exporter 端口 6913
- dataintegration：业务端口 6810，JMX exporter 端口 6812

---

## 6. 自动化部署 Agent 设计建议

### 6.1 需要具备的能力

| 能力 | 说明 |
|---|---|
| SSH 免密执行 | 已具备：`ssh winning@172.17.1.96` |
| 包下载 | `wget` 从 CI 包服务器下载 zip |
| 文件操作 | 备份旧版本、解压、清理、权限控制 |
| 进程管理 | 调用 `stop.sh` / `startup.sh`，检测 PID |
| 健康检查 | 端口检测、HTTP 健康检查、日志关键字检查 |
| Nginx 管理 | 修改 upstream、reload nginx |
| 回滚 | 保留旧 boot/ 或旧前端目录，失败时恢复 |

### 6.2 推荐部署流程

```text
1. 预检查
   ├── SSH 连通性
   ├── 磁盘空间
   ├── 目标目录权限
   └── 当前服务运行状态

2. 下载部署包
   └── wget {source_pkg_url} -O {app_deploy_path}/{appname}.zip

3. 备份旧版本
   ├── 后端：mv boot boot_bak_{timestamp}
   └── 前端：mv /winning/app/html/webui-{module} /winning/app/html/webui-{module}.bak_{timestamp}

4. 停止服务（后端）
   └── sh stop.sh，等待端口释放

5. 解压新版本
   └── unzip -o {appname}.zip -d {app_deploy_path}

6. 启动服务（后端）
   └── sh startup.sh

7. 健康检查
   ├── 端口是否监听
   ├── HTTP /health 或业务接口
   └── 观察日志 30s 无异常

8. 失败回滚
   ├── 恢复旧 boot/ 或旧前端目录
   └── 重启服务

9. 清理
   └── 删除 zip、保留最近 N 个备份
```

### 6.3 接口抽象建议

```yaml
# 模块配置示例
modules:
  - name: dataintegration
    appid: "6810"
    port: 6810
    version: "1.0.1"
    deploy_path: /winning/app/winning-dps-df-dataintegration/1.0.1/6810
    source_pkg_url: "http://172.16.0.198:2200/release/ci-package/..."
    health_check:
      type: tcp
      port: 6810
      timeout: 60s
    nginx:
      upstream_file: /winning/winmid/nginx/conf/vhost/winning-dps-df-dataintegration.conf
      location_file: /winning/winmid/nginx/conf/default.d/default_df-dataintegration.conf

  - name: integration-web
    type: frontend
    web_dir: /winning/app/html/webui-integration
    source_pkg_url: "http://.../winning-dps-df-dataintegration-web-xxx.zip"
    health_check:
      type: http
      url: http://172.17.1.96:8888/webui-integration/index.html
```

### 6.4 风险与注意事项

1. **不要直接覆盖正在运行的 boot/**：必须先 `stop.sh`，否则可能出现类加载异常或文件占用。
2. **前端备份目录会累积**：需定期清理 `webui-*.bak*`、`webui-*-yyyyMMdd`。
3. **部分服务未运行**：部署前需确认目标服务是否该启动，避免误拉起。
4. **datamodel 是 root 启动**：自动化脚本如需操作该服务，要处理权限问题。
5. **dataengine 6911 CPU 长期 99%**：部署前建议先确认是否已处于异常状态。
6. **Nginx 配置分散**：upstream 在 `vhost/`，location 在 `default.d/`，修改后必须 `nginx -t` + `reload`。

---

## 7. 附录：常用命令速查

```bash
# 查看所有 Java 服务
ssh winning@172.17.1.96 "ps -ef | grep java | grep -v grep"

# 查看监听端口
ssh winning@172.17.1.96 "ss -tlnp"

# 查看某服务日志
ssh winning@172.17.1.96 "tail -f /winning/log/6810-6810/logs/xxx.log"

# 部署并重启 dataintegration
ssh winning@172.17.1.96 'bash -s' <<'EOF'
cd /winning/app/winning-dps-df-dataintegration/1.0.1/6810
sh stop.sh
sh update_deploy.sh
sh startup.sh
EOF

# Nginx 重载
ssh winning@172.17.1.96 "/winning/winmid/nginx/sbin/nginx -t && systemctl reload nginx"
```

---

**文档版本**：v1.0
**整理时间**：2026-12-25
**适用服务器**：172.17.1.96
