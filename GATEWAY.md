# Fingerprint Lab · Gateway

这是基于 [Fingerprint Lab 0.1.5](https://github.com/2010384626/Magpie-Fingerprint-Lab/tree/00a911938a518c62db7b04475ef2fd30122691ad) 的独立本地版本。接口依据 Magpie v0.1.7576，旧版未验证。保留原版检测算法、记录、看板、定时检测和能力实测。

## 安装和首次配置

1. 在 Magpie 里停用原版，避免它继续读取本机配置或运行旧任务。原版历史和定时设置不会迁入新插件。
2. 在 Magpie「插件 → 添加插件」粘贴 `github:lovitus/magpie-fingerprint-gateway`，安装后开启该插件的「自动更新」。此前从本地文件夹安装的版本需先移除其插件条目，保留数据目录。不要固定到提交或版本标签。ZIP 解压安装仅用于手动更新。
3. 在 Magpie 中新建有名称的检测专用 Gateway Key，按需限制模型、账号、额度，关闭管理权限。需要指定账号时，允许它查看可用账号的额度。只有模型目录权限时仍可检测，不能自动冷却。
4. 打开「模型指纹检测 · Gateway」，填本机网关端口（默认 3425）和检测 Key，点击「验证并同步」。仅连接 `127.0.0.1`。插件页面端口为 3498，和网关端口不同。
5. 先用一个目标做小规模验证。选择供应商、模型和具体匿名账号，优先用原生 API，等待参考库就绪。每轮通常发出三个计费请求。请对照 Magpie 的请求记录确认路由。网关的协议转换、中间件、改写和负载均衡均可能影响结果；通过网关检测和直连的准确性未做真实 A/B 评测。

## 自动冷却（可选，默认关闭）

普通检测 Key 无权停用账号。若需要自动执行，在 Magpie **另建一把**有本机管理权限的 Key，设置管理范围为 `local`。也可以在 Magpie CLI 运行 `magpie gateway-key admin <管理密钥的ID> local`。该权限能改动其他设置，Magpie 当前没有只允许暂停账号的单项权限。请评估风险后再开启。

在「设置 → 网关」开启自动冷却，填写管理 Key、阈值和分钟数，再点击「验证并同步」。管理 Key 仅在服务进程内保留，关闭冷却并保存或重启服务后清除。重启后定时检测仍可运行，冷却需要重新授权。需要立即撤销时可直接在 Magpie 禁用管理 Key。

默认规则要求同时满足以下条件。

- 新检测明确固定一个账号或 API Key。使用匿名编号选择，未固定、自动路由和仅选择供应商的结果都不会操作账号。
- 所有轮次的三份样本均已接受，最终判定为 `mismatch`，第一候选模型置信度 **严格大于 80%**。80% 整不会触发。这是参考库内的候选模型置信度，不能解释为供应商造假的概率，也不是历史不符比例。
- 当前账号仍启用、支持该模型，且同供应商还有其他启用的同类账号或 Key。跳过已暂停、身份不明确、部分结果、取消、历史重评和续跑任务。

触发后通过 Magpie 的 `login/off` 或 `keys/off` 暂停该账号，默认 60 分钟，到期由 Magpie 恢复。**这影响所有使用该账号的客户端和模型**。设置页重开后可查看本进程最近一次操作。操作前后分别读取账号状态，串行执行并去重。接口没有原子条件写入，并发手动变更仍可能冲突。提交后若无法确认，不自动重发，请在 Magpie 里检查。

## 隐私、存储与恢复

- 检测和账号信息来自本机网关。插件不用宿主环境密钥，不读取原版插件、供应商、订阅登录、代理或客户端请求头文件。不支持手动直连、外部通知和运行时 SDK 更新。只使用随插件分发的 SDK。
- 在 Magpie 配置目录下独立使用 `fingerprint-gateway/`。检测 Key 存在 `secrets.json` 中，Unix 权限为 0600，内容为明文。账号编号由 pin 哈希截取而来。网关目录可能包含账号名和邮箱，管理接口也会返回其他供应商元数据，仅在内存中用于核对，不把完整管理响应写入历史。检测记录包含模型、提示词和回复，导出或分享时请留意。
- 参考库仅从 `lm.ikale.io/data/` 和 `raw.githubusercontent.com/Ikaleio/lm-detector/main/data/` 下载数据，默认自动检查。可关闭定期更新，首次评分缺库或手动更新仍会联网。插件与其他 Bun 插件共享宿主权限，这些限制由代码实施，没有系统级隔离。
- 网关失联会保留上次成功的目录，暂停新的定时调度，按 1、2、5、10、30 秒间隔重试只读同步。插件服务换实例或页面认证失效会尝试刷新，30 秒内最多一次。恢复逻辑不重放已提交的检测，原版可选的样本重试默认为零。若手动更改网关端口，需重填检测 Key。无法保证已覆盖所有宿主更新故障。

## 跟踪上游

GitHub 的 `main` 是 Magpie 的更新来源。工作流每天 UTC 00:17、06:17、12:17、18:17 检查上游，也支持手动运行。没有变化时不重复发布。允许的界面、统计、判定、文档及纯版本号变动经过合并和测试后自动发布。密钥、网络、冷却、SDK、工作流等受保护文件的上游改动需人工审查。合并冲突和失败会创建 Issue。测试无法证明所有上游改动都安全。

开发仓库的 `upstream.lock` 记录上游基线。无需维护重复的源码和补丁文件。以下命令在开发仓库根目录执行。

```sh
npm test
npm run upstream:check
sh scripts/upstream.sh patch > ../gateway.patch
npm run upstream:stage
```

`check` 只拉取并比较上游，`patch` 导出已提交的差异，`stage` 在独立临时工作树合并新版，冲突时保留现场。不会覆盖当前安装或执行未审查的新代码。检查新文件、入口、网络、敏感数据读取、SDK、管理操作和测试差异后，再在临时工作树运行 `npm test` 并提交。若发生冲突，解决时也要把 `upstream.lock` 更新成脚本输出的上游提交。回到开发仓库用 `git merge --ff-only <已审查的合并提交>` 接纳更新。发布前用 `git archive --format=zip --prefix=magpie-fingerprint-gateway/ -o ../gateway.zip HEAD -- package.json index.mjs serve.mjs lib page ui vendor LICENSE THIRD_PARTY_NOTICES.md GATEWAY.md` 生成安装包。

## 验证依据

模拟测试使用临时目录和本机随机端口，不需要真实密钥。管理接口参见 [Magpie 权限检查](https://github.com/yetone/magpie/blob/v0.1.7576/internal/gateway/admin.go#L63-L106)、[路由](https://github.com/yetone/magpie/blob/v0.1.7576/internal/gui/admin.go#L41-L46)、[订阅账号暂停](https://github.com/yetone/magpie/blob/v0.1.7576/internal/gui/providers.go#L5088-L5094)、[单把密钥暂停](https://github.com/yetone/magpie/blob/v0.1.7576/internal/gui/providers.go#L5273-L5279) 和 [固定账号](https://github.com/yetone/magpie/blob/v0.1.7576/docs/reference.md#L3484-L3506)。
