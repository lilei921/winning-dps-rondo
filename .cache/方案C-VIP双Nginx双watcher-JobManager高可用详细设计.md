# 方案 C 详细设计：VIP + 双 Nginx + 双 Leader-watcher 的 Flink JobManager 高可用方案（不改应用代码）

> 适用版本：Flink **1.18.1**。部署模式：Standalone，**不使用 Kubernetes、YARN**。
> 资源规模：ZooKeeper 3 实例、JobManager 2 实例、TaskManager 5 实例，全部复用现有 Flink 主机，不新增专用服务器。
> 核心约束：**dataengine、datatransfer 均不改代码**，仅把 `flinkAddress` 固定为一个稳定入口；机器限于现有 Flink 主机。
> 范围：本期只解决 **JobManager 管理面 REST 入口高可用**；不引入状态后端（RocksDB）、Checkpoint/Savepoint 方案，不解决 dataengine 自身多实例高可用。

---

## 1. 背景、目标与边界

### 1.1 背景

dataengine 当前通过固定 `flinkAddress` 提交、查询、取消作业。Flink 升级为 ZK 多 JobManager HA 后，当前 Leader 会在两台 JM 间变化，而应用代码不能改，因此需要在网络入口层提供一个**地址恒定、且始终转发到当前 Leader** 的稳定入口。

### 1.2 目标

- dataengine/datatransfer **零代码改动**，`flinkAddress` 固定为 `VIP:18081`。
- 入口能跟随 Flink Leader 变化，始终把请求转发到当前 Leader，不轮询、不落到 Standby。
- 入口自身高可用，避免把"JM 单点"换成"入口单点"。
- 全部组件复用两台 JM 主机，不新增专用服务器。

### 1.3 为什么普通负载均衡不够

两台 JM 的 8081 端口在 Leader 和 Standby 上都正常监听，TCP/端口级健康检查无法区分主备：

- 普通 Nginx `upstream` 轮询 / `backup` / `max_fails` 只依据连接可用性，不理解 Flink Leadership，会把请求发到 Standby。
- 不能假设 Standby 会把所有 REST 请求自动转发给 Leader。
- 因此必须有一个 **watcher 读取 ZK 选主结果，主动驱动入口只指向当前 Leader**。

### 1.4 范围边界（明确不做）

| 事项 | 是否在本期 | 说明 |
|---|---|---|
| JobManager ZK 选主与接管 | 是 | Flink 原生 ZK HA |
| 稳定 REST 入口（VIP/Nginx/watcher） | 是 | 本方案核心 |
| dataengine/datatransfer 代码改造 | **否** | 仅改 `flinkAddress` 配置值 |
| 应用层重试 / 提交幂等增强 | 否 | 不改代码，切换期在途失败依赖现有能力或上游容忍 |
| 状态后端、Checkpoint/Savepoint | 否 | 不引入 |
| 进程自动拉起 | 否 | JM/TM/ZK/Nginx/watcher 由 systemd 守护 |
| dataengine 多实例 HA | 否 | 本期 dataengine 保持单实例 |
| 强一致路由（任意时刻零陈旧） | **不承诺** | 本方案是"最终一致 + 就绪门控"，见第 7 节 |

### 1.5 关键事实：VIP 不能替代 ZooKeeper

ZK 负责 Flink Leader 选举、会话与 Leader 发现；VIP/Nginx 只解决"固定访问地址"。即使采用本方案，**3 实例 ZK + 2 JM + S3 recovery 仍是必需**，VIP 不是 ZK 的替代品。Flink 1.18 在 Standalone 下官方仅支持 ZK HA 与 K8s HA，前提排除 K8s，故 ZK 不可省。

---

## 2. 总体架构与职责解耦

### 2.1 架构图

```mermaid title="方案C：VIP+双Nginx+双watcher，应用不改代码"
flowchart TB
    DE[dataengine / datatransfer<br/>flinkAddress 固定为 VIP:18081<br/>不改代码]

    VIP{{浮动 VIP:18081<br/>keepalived/VRRP 在两台入口主机间漂移}}

    subgraph H1[JM 主机 1：32G]
        KA1[keepalived1]
        NG1[Nginx1 监听本机 18081]
        W1[watcher1<br/>订阅 ZK 更新本机 upstream]
        JM1[JM1 + ZK1]
        W1 -->|nginx -t 通过后 reload| NG1
        KA1 --- NG1
    end

    subgraph H2[JM 主机 2：32G]
        KA2[keepalived2]
        NG2[Nginx2 监听本机 18081]
        W2[watcher2<br/>订阅 ZK 更新本机 upstream]
        JM2[JM2 + ZK2]
        W2 -->|nginx -t 通过后 reload| NG2
        KA2 --- NG2
    end

    DE -->|固定地址| VIP
    VIP -.当前落在主机1.-> NG1
    VIP -.漂移后落在主机2.-> NG2

    ZK[(ZK1 / ZK2 / ZK3<br/>ZK3 在稳定 TM 主机)]
    W1 <-->|订阅当前 REST Leader| ZK
    W2 <-->|订阅当前 REST Leader| ZK
    JM1 <-->|选主| ZK
    JM2 <-->|选主| ZK

    NG1 -->|upstream 只含当前 Leader| JM1
    NG2 -->|upstream 只含当前 Leader| JM1
    NG1 -.Leader 切换后更新.-> JM2
    NG2 -.Leader 切换后更新.-> JM2

    S3[(S3 recovery<br/>仅 JM HA 元数据/制品)]
    JM1 <--> S3
    JM2 <--> S3
    TM[TM1 ~ TM5]
    JM1 -.调度.-> TM
    JM2 -.接管后调度.-> TM
```

### 2.2 三套机制职责解耦（关键设计原则）

| 机制 | 决定什么 | 不决定什么 |
|---|---|---|
| **ZooKeeper** | 谁是当前 Flink Leader | 不关心 VIP 在哪、Nginx 怎么配 |
| **watcher1/2** | 本机 Nginx 的 upstream 指向哪台 Flink Leader | 不参与选主，只读 ZK 结果 |
| **keepalived1/2（VRRP）** | VIP 落在哪台入口主机（哪台 Nginx 接流量） | 不跟随 Flink Leader，只跟随"入口是否健康" |

**不要让 keepalived 按 Flink Leader 强绑 VIP。** 即使 VIP 落在主机 2 而当前 Flink Leader 是 JM1，Nginx2 也能把请求转发到 JM1。这样 VRRP 选 VIP 与 ZK 选 Flink Leader 两套机制互不打架，避免双重选主冲突。

### 2.3 稳态与切换调用链

稳态：

```text
dataengine -> VIP:18081 -> 当前持有 VIP 的 Nginx -> watcher 配置的当前 Leader JM:8081
```

Flink Leader 切换（JM1 故障）：

```text
ZK 选出 JM2
  -> watcher1、watcher2 各自收到事件
  -> 各自把本机 Nginx upstream 改为 jm2:8081，nginx -t && nginx -s reload
  -> 两台 Nginx 最终都指向 JM2（VIP 无需漂移）
```

入口主机故障（主机 1 整机宕）：

```text
ZK2/ZK3 保 quorum，JM2 接管 Flink
  -> keepalived 检测到主机1入口不健康，VIP 漂到主机2
  -> Nginx2 转发到当前 Leader JM2
```

---

## 3. 部署拓扑与主机分配

| 主机 | 规格 | 方案 C 部署组件 |
|---|---|---|
| JM 主机 1 | 32 GiB | JM1 + ZK1 + Nginx1 + keepalived1 + watcher1 |
| JM 主机 2 | 32 GiB | JM2 + ZK2 + Nginx2 + keepalived2 + watcher2 |
| TM 主机 3（负载稳定） | 现有 | TM3 + ZK3 |
| TM 主机 1 | 现有 | TM1 |
| TM 主机 2 | 现有 | TM2 |
| TM 主机 4 | 现有 | TM4 |
| TM 主机 5 | 现有 | TM5 |
| 网络 | — | 1 个浮动 VIP，在 JM 主机 1/2 间漂移 |

故障域原则：

- 任一物理机故障只失 1 个 ZK 投票，剩余 2 个保 quorum；严禁两个 ZK 同机。
- 两台 JM 主机现在同时承载 JM、ZK 与入口组件，故障相关性与运维复杂度高于方案 A，是本方案的主要代价。
- 若 dataengine 也必须落到 Flink 主机，另选资源可核算的 TM 主机，不要继续堆到两台 JM 主机。

### 3.1 网络前提（决定方案能否落地）

在两台 JM 主机直接用 keepalived VIP，通常要求：

- 两台主机位于支持 VRRP 的**同一二层网络**。
- 有已申请、未占用的浮动 VIP。
- 网络允许 VRRP 协议与 gratuitous ARP。
- 云环境/跨三层网络常限制 VRRP。

**若上述条件不满足，且又不允许新增外部 LB 节点，则本形态无法可靠落地，应回退方案 A，而不是勉强部署一个不可靠 VIP。** 此时可与网络团队确认是否已有具备管理 API 的企业 LB/SLB 可替代（见第 9 节备选形态）。

### 3.2 端口放通

| 源 -> 目标 | 端口 | 用途 |
|---|---|---|
| dataengine -> VIP | 18081 | 固定 REST 入口 |
| 两台 Nginx -> jm1/jm2 | 8081 | 反向代理到当前 Leader（含未来扩容的 jm3） |
| watcher1/2 -> ZK | 2181 | 订阅 Leader |
| JM/TM -> ZK | 2181 | HA 选举注册 |
| JM 间、JM-TM | 50000-50025 等 | HA/RPC/数据交换 |
| JM -> S3 | 443/对应 | recovery 读写 |
| 主机 1 <-> 主机 2 | VRRP 协议号 112、组播/单播 | keepalived 心跳 |

---

## 4. Flink、ZooKeeper、S3 部署配置

这部分与方案 A 完全一致，简要列出，细节见方案 A 文档第 4 节。

### 4.1 所有 JM/TM 一致的 `conf/flink-conf.yaml`

```yaml
high-availability.type: zookeeper
high-availability.zookeeper.quorum: zk1:2181,zk2:2181,zk3:2181
high-availability.zookeeper.path.root: /flink
high-availability.cluster-id: /datatransfer-main
high-availability.storageDir: s3://your-bucket/flink/main/recovery
high-availability.jobmanager.port: 50000-50025

jobmanager.memory.process.size: 8g

s3.access-key: <实际AccessKey>
s3.secret-key: <实际SecretKey>
# s3.endpoint: http://minio:9000
# s3.path.style.access: true
```

本期不配置任何 `state.*` 状态后端项。每个 JM/TM 安装 Presto S3 插件并具备 recovery 前缀的 List/Get/Put/Delete 权限。

### 4.2 `conf/masters` 与 `conf/workers`

```text
# masters
jm1:8081
jm2:8081
```

```text
# workers
tm1
tm2
tm3
tm4
tm5
```

### 4.3 ZooKeeper

3 实例、quorum=2，`ZK_HEAP_SIZE=2048` 起步，`dataDir/dataLogDir` 用持久低延迟磁盘、不放 `/tmp`。

---

## 5. 入口组件详细设计

### 5.1 Nginx 配置骨架（两台相同结构，upstream 由本机 watcher 动态生成）

```nginx
# /etc/nginx/conf.d/flink-upstream.conf —— 由 watcher 原子更新，禁止人工长期固定
upstream flink_jm {
    server jm1:8081;   # 始终只保留当前 Leader 一个成员
}

server {
    listen 18081;

    # 作业提交可能上传较大 JAR，不能用默认 1m
    client_max_body_size 512m;   # 示例，按实际作业包评估

    location / {
        proxy_pass http://flink_jm;
        proxy_connect_timeout 3s;
        proxy_read_timeout 60s;
        # 大 JAR 上传的缓冲、临时目录磁盘占用需结合 proxy_request_buffering 实测
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
    }
}
```

红线：

- upstream **同一时刻只含当前 Leader 一个 server**，禁止轮询两个 JM、禁止用 `backup` 或端口检查代替 Leader 感知。
- 不配置 `proxy_next_upstream` 到多个 JM 碰运气；Nginx 不知道谁是 Leader，查询/取消可能发错节点，POST 自动重放有重复作业风险。
- `client_max_body_size`、超时、临时目录按实际 JAR 与 Flink 客户端超时压测调整。

### 5.2 Leader-watcher 设计

watcher 是本方案唯一需要新开发的组件，定位为**轻量进程**，复用 Flink 原生 HA 客户端，不自研选主。

职责与处理流程：

```text
启动：状态 NOT_READY
  -> 用 Flink LeaderRetrievalService/HA 客户端订阅指定 cluster-id 的 REST Leader
  -> 收到事件，记录 observedLeader + leaderSessionId
  -> 重新核对当前 Leader，合并连续/过期事件（防抖）
  -> 生成只含该 Leader 的候选 upstream
  -> 写临时配置 flink-upstream.conf.tmp
  -> nginx -t 校验
  -> 校验通过则原子替换正式配置 -> nginx -s reload
  -> 验证本机代理确实指向目标 Leader
  -> 记录 appliedLeader + leaderSessionId + appliedAt，标记 READY
事件驱动之外，周期性全量核对，修复事件遗漏/reload 失败/进程暂停造成的偏差
```

设计约束：

- **复用 Flink 原生 `LeaderRetrievalService`**，不手拼 ZK 路径、不反序列化 ZK 节点（Flink 把 REST Leader 信息写在 `<path.root>/<cluster-id>/leader/` 下，具体节点名/数据格式以 1.18.1 实测为准，交给原生客户端处理，避免升级失效）。
- `leaderSessionId` 用于核对"观察到的 Leader"与"已应用的 Leader"是否一致，**不是可跨 watcher 比较大小的版本号**。
- 对 ZK 事件防抖，连续抖动只应用一次最终配置，避免频繁 reload。
- 仅依据 ZK 确认 Leader 身份，不能因目标 JM 8081 可连就认定它是 Leader。
- 由 systemd 守护，输出 Leader 变化、配置更新、reload 结果、ready 状态到日志与监控。
- 资源占用通常较小，但 Nginx 代理大 JAR 的连接/缓冲/临时文件开销需单独评估。

### 5.3 配置原子更新与失败处理

```text
写 .tmp -> nginx -t -> 成功才替换正式配置 -> reload -> 验证
```

- `nginx -t` 失败：不替换最后一份可用配置。
- reload 失败：本机标记 `NOT_READY` 并告警，周期重试，但不被 keepalived 视为健康。
- 验证失败：继续重试，不标记新鲜可用。
- 可保留最后正确配置供排查，但不能把"文件曾经正确"当成"当前已同步"。

### 5.4 keepalived 与就绪门控（readiness gate）

keepalived 健康检查不能只看 Nginx 进程和 18081 端口，需组合 watcher 的就绪状态：

```text
Nginx 进程正常
AND watcher 与 ZK 连接/同步正常
AND observedLeader == appliedLeader
AND 最近一次成功应用未超过新鲜度阈值
AND 本机代理验证通过（实际能转发到当前 Leader）
```

全部满足，本机才有持有 VIP 的资格（`READY`）。

- 启动/重连 ZK：初始 `NOT_READY`，完成一次全量同步并验证后才参与 VIP，避免用缓存旧 Leader 接流量。
- watcher 进程故障：心跳失效 -> 本机 `NOT_READY` -> VIP 漂到另一台同步正常的 Nginx，并告警。
- VRRP 漂移与回切做防抖，避免网络抖动反复切换。
- VIP 只跟随"入口健康度"，不跟随 Flink Leader。

### 5.5 ZK 短暂断连的取舍

必须明确二选一并写入运行手册：

- **可用性优先（推荐）**：短暂保留最后配置，超过新鲜度阈值再摘除 VIP；承认存在有界、可观测的陈旧窗口。
- **一致性优先**：无法确认当前 Leader 立即摘除 VIP；路由更保守，但管理面可能短暂无入口。

本方案建议"短暂防抖 + 超时摘除"，但**不得无限期冻结在最后配置**。

---

## 6. dataengine 侧改动

- **代码零改动**：仅把 `flinkAddress` 配置为 `VIP:18081`（例如 `10.0.0.100:18081`）。
- 现有 `EngineKit.java:65` 的提交前 `ping`、`FlinkClient.java:45、88` 的 REST 拼接继续成立，因为访问地址恒定。
- `JobResultOpt` 仍保存该固定地址，无需改存 `clusterCode`。
- 保留一份"直连具体 JM"的应急配置，便于入口异常时人工排查。
- 注意：`NetWorkUtil.ping(VIP)` 只能证明入口端口可达，**不能证明后端 Leader 可用**。

---

## 7. 一致性边界（必须正视）

双 watcher + 双 Nginx **不能保证强一致，只能做到"以 ZK 为唯一事实源的最终一致 + 就绪门控"**。客观存在的窗口：

```text
Flink Leader 已切换
  -> watcher1 已更新 Nginx1
  -> watcher2 尚未更新 Nginx2
  -> 两台 Nginx upstream 短暂不同
```

### 7.1 可保证与不可保证

| 可保证 | 不可保证 |
|---|---|
| 同一 ZK 事实源 | 两台 Nginx 任意时刻配置完全相同 |
| 配置最终收敛到同一 Leader | 切换瞬间请求绝不失败 |
| 单台 Nginx 配置原子更新（无半写） | 零陈旧路由窗口 |
| 陈旧/未同步节点被就绪门控摘除 VIP | 跨 watcher 的原子联动切换 |

### 7.2 监控的不一致项

- 两台 `observedLeader` 长时间不同。
- 两台 `appliedLeader` 长时间不同。
- 观察到 Leader 已变但某台长时间未应用。
- 两台同时 `NOT_READY`。
- appliedLeader 与 ZK 当前 Leader 不一致。

### 7.3 为什么不用双上游自动重试掩盖

切换期间**明确失败**通常比错误转发或重复提交更安全。若业务要求强一致路由、不允许任何陈旧窗口，本架构不合适，应选方案 A（每次请求前经同一 Flink/ZK 客户端获取 Leader）。方案 C 是否可接受，关键在于能否接受 **最终一致 + 短暂管理面失败 + 就绪门控**。

---

## 8. 内存与容量规划（32 GiB JM 主机）

单机部署 `JM + ZK + Nginx + keepalived + watcher`：

| 使用方 | 初始预算 | 说明 |
|---|---:|---|
| JM `jobmanager.memory.process.size` | 8 GiB | 与方案 A 同起步，两台一致 |
| ZK Heap | 1~2 GiB | `ZK_HEAP_SIZE` |
| ZK 非堆/直接内存/文件缓存 | 1~2 GiB | 不能只算 `-Xmx` |
| Nginx + keepalived + watcher | 额外约 1~2 GiB | 按 watcher 实现与代理实测调整 |
| OS、监控、系统文件缓存 | 4~6 GiB | |
| 其余 | 峰值、大 JAR 上传、切换余量 | |

- 不能只计算 JVM `-Xmx`；方案 C 组件更多，整机内存、CPU、连接数、磁盘临时 IO 都比方案 A 更需压测。
- JM 若后续从 8g 调到 12g/16g，必须重新核算整机余量，防止挤压 ZK 与 OS 触发 swap/OOM。
- Nginx 大 JAR 缓冲的临时文件写入需纳入磁盘 IO 监控。

---

## 9. 备选与简化形态

| 形态 | 适用条件 | 评价 |
|---|---|---|
| 双 Nginx + keepalived VIP + 双 watcher（本方案主形态） | 两台 JM 同二层、允许 VRRP | 入口自身 HA，组件最多 |
| 单 Nginx + watcher 与 dataengine 同机 | dataengine 单实例、接受入口单点 | 不需 VIP/VRRP，但 Nginx/主机故障即管理入口不可用（JM 集群本身仍 HA） |
| 复用已有企业 LB/SLB（管理 API） | 现场已有成熟 LB 与运维团队 | watcher 通过 API 把后端组成员改为当前 Leader，零新增软件，成本最低 |
| 七层 HTTP 健康探测区分主备 | LB 支持自定义探测 | 需在 1.18.1 实测 Standby 返回码差异，版本相关、较脆弱，非首选 |
| 跨三层/云环境受限 VRRP | 网络不支持 | 主形态不可用，应回退方案 A 或用云 LB |

---

## 10. 故障矩阵

| 故障 | 预期行为 |
|---|---|
| JM1 进程故障、主机正常 | ZK 选 JM2；两台 watcher 更新 upstream 到 JM2；VIP 无需漂移，Nginx1 也能代理到 JM2 |
| JM1 整机故障 | ZK2/ZK3 保 quorum，JM2 接管；VIP 漂到主机 2，Nginx2 转发 JM2 |
| Nginx1 故障 | keepalived 把 VIP 漂到 Nginx2；Flink 选主不受影响 |
| watcher1 故障 | 就绪门控使入口 1 不可用/告警，VIP 转向入口 2；不得无限期用陈旧 upstream |
| 一台 Nginx reload 失败 | 该台 NOT_READY，另一台继续服务并告警 |
| ZK3 所在 TM 主机故障 | ZK1/ZK2 保 quorum，TM 容量下降 |
| 两台 ZK 主机故障 | quorum 丢失，JM HA 与 watcher 均不能保证（超出单故障容忍） |
| VRRP 网络分区 | 必须验证双 VIP/脑裂防护，不能只测正常主备 |
| 旧 Leader 仍存活但已 Standby | 不因端口健康而继续使用，watcher 以 ZK 为准摘除 |
| 两台 watcher 都与 ZK 断连 | 按第 5.5 策略超时摘入口并告警，不无限用旧配置 |

---

## 11. 扩缩容操作

通用原则同方案 A：改 `masters/workers` 不自动扩缩容；新增 JM 只是 Standby；新增 TM 不改运行中作业并行度。

### 11.1 JM 扩容（2 -> 3，新增 jm3）

1. 主机预留 JM 资源，同步版本/插件/配置/同一 `storageDir` 与 `cluster-id`。
2. 放通**两台 Nginx 到 jm3:8081** 的网络。
3. `masters` 增加 `jm3:8081`，目标机 `bin/jobmanager.sh start`，验证其作为 Standby 加入。
4. watcher 发现 jm3 成为 Leader 后，自动把两台 Nginx upstream 更新为 `jm3:8081`；**无需把 jm3 静态加入 upstream，VIP 也无需跟随**。
5. 通常**不需要**在 jm3 再部署第三套 Nginx/watcher/keepalived（只会增加一致性与运维成本）；仅当为替换旧入口主机时，才按迁移流程建第三套并下线旧套。
6. ZK 仍保持 3 台。

### 11.2 JM 缩容

- 优先缩 Standby：停进程 -> 确认 Leader 未变 -> 从 `masters` 移除；watcher 无需改 upstream（移除的是 Standby），确认周期核对正常。
- 缩当前 Leader 走维护窗口：确认 Standby/quorum/S3 健康 -> 停 Leader 触发重选 -> watcher 更新 Nginx 前可能出现 502/504/连接失败（VIP 不必漂移）-> 验证接管后再移除。
- 下线整台 JM 主机：先迁走该机 ZK 保 quorum；因该机还承载 Nginx/keepalived/watcher，必须先在另一台可用 Flink 主机建好入口、验证 VIP 漂移与配置一致，再下线旧主机。
- 入口从两个缩成一个后，VIP/Nginx 重新成为单点；要保入口 HA 必须先补建第二套。

### 11.3 TM 扩容（5 -> 6）/ 缩容

与方案 A 完全相同，Nginx/VIP/watcher 无需改动：

- 扩容：同步配置与 ZK HA 信息、放通网络、`workers` 加 `tm6`、`bin/taskmanager.sh start`、在 Leader 验证注册。
- 缩容：先核算剩余 slots 与作业恢复资源，`bin/taskmanager.sh stop`（不用 `stop-cluster.sh`），从 `workers` 删除并验证恢复。
- 该机承载 ZK3 时，下线整机必须先迁 ZK3 保 quorum。

---

## 12. 风险与缓解

| 风险 | 描述 | 缓解 |
|---|---|---|
| 入口成为新单点 | Nginx/watcher/keepalived 故障导致管理入口不可用 | 双入口 + VRRP + 就绪门控；独立监控告警；JM 集群本身仍 HA |
| 最终一致窗口 | 切换瞬间两台 Nginx 可能短暂不一致、在途请求失败 | 防抖 + 原子更新 + 就绪门控；上游容忍/重试；明确不承诺强一致 |
| 两套选主耦合冲突 | VRRP 选 VIP 与 ZK 选 Flink Leader 互相干扰 | 职责解耦：VIP 只跟入口健康，upstream 只跟 ZK Leader |
| 脑裂 | VRRP 网络分区出现双 VIP | 网络分区专项测试；防双主配置；告警 |
| 混部资源争抢 | JM/ZK/Nginx/watcher 叠加导致 OOM、swap、IO 争抢 | 第 8 节预留余量；监控 RSS/整机内存/磁盘临时 IO；压测 |
| watcher 失效用陈旧路由 | watcher 挂后 Nginx 长期指向旧 Leader | 就绪门控摘 VIP + 告警 + 周期全量核对 + 新鲜度阈值 |
| 大 JAR 代理问题 | 上传超时、缓冲占盘、reload 影响在途请求 | 调 `client_max_body_size`/超时/临时目录；实测 reload 行为 |
| 网络前提不满足 | 跨三层/云限制 VRRP | 回退方案 A 或改用企业 LB，不勉强部署 |
| 应用无重试 | 不改代码，切换期 POST 可能失败且不自动补偿 | 与上游确认容忍度；不对 POST 做 Nginx 非幂等重试 |
| 运维复杂度 | ZK/VRRP/Nginx/watcher 多套联动、滚动维护耦合 | 完整运行手册；逐台滚动维护；组件分别监控 |

---

## 13. 验收测试

### 13.1 通用（JM HA）

| 场景 | 通过标准 |
|---|---|
| 正常启动 | 2 JM 一 Leader 一 Standby，ZK/S3 无异常，两台 Nginx upstream 均指向 Leader |
| 停当前 Leader JM | ZK 重选 -> watcher 更新 Nginx -> dataengine 不改配置不重启，后续请求成功 |
| 单 ZK 故障 / ZK3 主机故障 | quorum 保持，入口与提交链路继续 |
| 5 TM 接管 | 新 Leader 接管后 TM 重新注册、slots 正常 |
| S3 异常 | JM HA 状态报警，不误判 HA 可用 |
| 作业真实失败 vs 管理面不可达 | 告警语义不混淆 |

### 13.2 方案 C 专项

| 场景 | 通过标准 |
|---|---|
| watcher1 正常、watcher2 停止 | 入口 2 不持有 VIP；恢复后先全量同步再 READY |
| 一台 reload 失败 | 该台 NOT_READY，另一台继续服务且告警 |
| VIP 漂移发生在 Leader 更新期间 | 新 VIP 节点已应用最新 Leader 才接流量 |
| ZK 会话反复抖动 | 不发生频繁 reload 与 VIP 反复漂移 |
| watcher 暂停后恢复 | 周期全量核对修复遗漏事件 |
| 旧 Leader 存活但已 Standby | 不因端口健康继续使用旧 Leader |
| 两台 watcher 都断 ZK | 按策略超时摘入口并告警，不无限用旧配置 |
| Nginx 故障 | VIP 漂到另一台，Flink 选主不受影响 |
| VRRP 网络分区 | 无双 VIP 脑裂 |
| VIP 落在非 Flink Leader 主机 | 该台 Nginx 仍正确代理到当前 Leader |
| 大 JAR 上传/长请求 | 无超时、无磁盘临时文件异常，reload 不破坏在途请求 |
| 切换瞬间在途请求 | 记录失败表现，验证上游重试/容忍符合预期，无重复作业 |

---

## 14. 上线步骤、迁移与回滚

### 14.1 实施顺序

1. 测试环境先独立验证 **Flink + ZK + S3** 双 JM 原生 HA（Flink CLI 提交与主备切换）。
2. 部署两台 Nginx、keepalived、watcher，完成单台与联动测试（含第 13.2 专项）。
3. dataengine 仅修改 `flinkAddress=VIP:18081`，联调提交/查询/指标/取消。
4. 压测混部资源、大 JAR、网络分区与故障切换。
5. 授权维护窗口内生产变更。

### 14.2 现有作业迁移

- 推荐并行建设新 HA 集群（新 `cluster-id`、独立 S3 前缀），旧集群保留，灰度切换。
- 原地改造需维护窗口；普通 Standalone 作业不会因加 HA 自动补齐 HA 元数据，不要直接杀死运行中的 JM。
- 本期不含状态后端，作业级状态恢复以现场现有机制为准；避免同一任务新旧集群同时运行。

### 14.3 回滚

- 保留直连具体 JM 的应急配置与旧集群；dataengine 改回原 `flinkAddress` 即回到旧链路。
- 入口异常时可临时直连当前 Leader JM 排查。
- 回滚前评估新集群已处理数据的回放/重复写入风险。

### 14.4 进程守护

JM/TM/ZK/Nginx/keepalived/watcher 全部由 systemd 守护并配置开机自启、存活告警；watcher 与 keepalived 的健康状态纳入监控。

---

## 15. 方案 C 优缺点小结与选型

优点：

- dataengine、datatransfer **零代码改动**，改动集中在基础设施与一个轻量 watcher。
- dataengine 看到的地址恒定，应用无需理解 ZK。

代价：

- 组件最多（1 VIP + 2 Nginx + 2 keepalived + 2 watcher），全部压在两台 JM 主机，混部资源争抢与故障相关性高。
- 仅最终一致，切换瞬间在途请求失败，应用层无自动重试/幂等增强。
- 依赖 VRRP/二层网络前提；多套选主/代理联动的长期运维成本高。
- 不解决 dataengine 自身单实例 HA。

**选型建议：**

- 现场已有成熟 LB/VIP 平台与运维能力、且"不改代码"是硬约束：可采用本方案，优先复用已有 LB（第 9 节），把新增降到只剩 watcher。
- 现场无任何现成入口、网络还受限：本方案综合成本高于方案 A，应优先选 **方案 A（只改 dataengine、复用 Flink 原生 ZK 发现）**，后者组件更少、具备应用层重试、无额外网络前提。

官方依据：

- [Standalone High Availability](https://nightlies.apache.org/flink/flink-docs-release-1.18/docs/deployment/resource-providers/standalone/overview/#setting-up-high-availability)
- [ZooKeeper HA Services](https://nightlies.apache.org/flink/flink-docs-release-1.18/docs/deployment/ha/zookeeper_ha/)
- [High Availability Overview](https://nightlies.apache.org/flink/flink-docs-release-1.18/docs/deployment/ha/overview/)
- [Amazon S3 Filesystem](https://nightlies.apache.org/flink/flink-docs-release-1.18/docs/deployment/filesystems/s3/)

> 本文为设计与容量建议，未修改任何代码、配置或部署环境；内存等数值为初始建议，最终值需经现场负载压测确定。
