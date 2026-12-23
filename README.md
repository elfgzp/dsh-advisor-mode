# dsh-advisor-mode

DeepSeek Harness 顾问模式插件：给主会话配一位**只出方案、不干实际活**的常驻顾问。

## 设计要点

- **仅按需/关键节点介入**：卡点必问顾问并拿到可执行方案；平时常规工作不打扰。
- **结构性硬限权**：顾问通过 `advisor` agent preset 派生（spawn provider），preset 内挂 scoped `ctx.tools.restrict({deny})` 收敛可见工具集，执行期 `ctx.tools.guard` 按 agent 身份单调拒绝写类工具与 `run_code`（含 PTC 子调用）。**不靠 prompt 自觉**。
- **会话级配置**：创建会话时可选顾问（模型 + 思考程度），会话进行中可切换；全局开关 + 默认顾问模型（新会话继承），关闭全局保留各会话选择。
- **A2 生命周期**：创建即绑定配置，首次真实咨询时再派生顾问，之后复用同一 childId；禁用/会话关闭显式释放，避免空会话占槽。
- **MiniMax 式介入**：按需 + 按步数（`agent/pre-step` await 真暂停）+ 按时间后台（`ctx.timer.interval` + `delivery:'caller'` + `agent.inject` 不唤醒）；水位 / 去重键 / 每会话锁 / 超时取消防自触发。
- **MR advisory**：产出「批准 / 打回 / 需补充证据」建议，可写带 context 的 commit check 作可见门禁；不自动审批，合并仍由人决定。

## 安装

公开仓库 `github.com/elfgzp/dsh-advisor-mode`：

```bash
cd ~/.dsh/profiles/desktop
pnpm add "github:elfgzp/dsh-advisor-mode"
# 在 package.json 的 dsh.profile.bundles 中追加 "dsh-advisor-mode"
```

重启 DSH 后，在 Settings 中打开「顾问」全局开关；新建会话行与模型菜单中会出现「顾问」入口。

## 已知边界

- 顾问令牌/ID 随会话进程内生命周期，主会话重开后不保证自动复活，插件会按配置重新绑定。
- 硬门禁（未 approve 不能合并）需要代码托管平台的项目分支保护把对应 commit check 设为必需，插件本身只写 check。
- 模型名运行时发现，不在代码中写死。

## 验证

所有验证在隔离环境进行（`DSH_HOME=/tmp/...`），严禁重启用户正在使用的 DSH。
