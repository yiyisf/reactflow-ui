/** 语法说明：界面速查和 workflow.sketch 任务卡共用一份，避免两边说法不一致 */
export const SKETCH_GUIDE = `一行一个步骤，写法是「动词 标题 @引用名 细节」；缩进表示从属。@引用名用英文，后面引用它时才需要写。
流程 描述 @流程名
输入 参数1, 参数2
调用 标题 @ref POST https://地址     下面写「参数 = 值」作为请求体，「头 名称 = 值」作为请求头
任务 标题 @ref = worker任务名         下面写「参数 = 值」
子流程 标题 @ref = 流程名@版本        下面写「参数 = 值」
AI 标题 @ref                          下面写：目标、要点、材料 名称 = 值、得到 名称 = 类型、必须 条件、转人工 条件、引用原文；或 卡片 id@版本 加材料
  得到 的类型：网络|存储|其他、string、string(80)、number、integer、boolean、string[]，加 ? 表示可空
人工 标题 @ref                        暂停，等人处理
等待 5 分钟
判断 ref.字段                         下面写「值:」分支，其他情况写「其余:」
判断 输入.金额 > 1000                 下面写「是:」和「否:」
并行                                  下面每个步骤是一路；一路有多步时写「名称:」再缩进
循环 3 次
结束 失败 原因
引用数据：输入.参数、ref.字段；夹在文字里时用大括号 {ref.字段}。HTTP 状态码写 ref.状态码，AI 是否可直接采信写 ref.decision（auto / review / fallback）。`;

export const SKETCH_EXAMPLES: { id: string; title: string; text: string }[] = [
    {
        id: 'ticket', title: '工单分诊与处理', text: `流程 工单自动分诊 @ticket_auto
输入 ticket, reporter

AI 分诊工单 @triage
  卡片 ticket.triage@1
  材料 ticket = 输入.ticket

判断 triage.decision
  auto:
    判断 triage.category
      网络:
        调用 诊断网络连通性 @netcheck POST https://ops.example.com/net/check
          targets = triage.resources
        调用 回复工单 POST https://ops.example.com/ticket/reply
          content = 已自动诊断：{netcheck.summary}
      存储:
        子流程 扩容云盘 = disk_expand@2
          resources = triage.resources
      其余:
        调用 转派值班组 POST https://ops.example.com/ticket/assign
          group = triage.category
  其余:
    人工 确认分诊结果 @confirm
      建议 = triage.summary
    调用 按确认结果转派 POST https://ops.example.com/ticket/assign
      group = confirm.group
`,
    },
    {
        id: 'provision', title: '申请单开通云主机', text: `流程 按申请单开通云主机 @vm_provision
输入 text, applicant

AI 提取申请参数 @req
  卡片 request.extract@1
  材料 text = 输入.text

# 创建主机会产生费用，先由人核对；后面只用核对后的值
人工 核对申请参数 @check
  核数 = req.cpu
  内存 = req.memoryGb
  提醒 = req.reasons

调用 创建云主机 @vm POST https://cloud.example.com/vm
  cpu = check.cpu
  memoryGb = check.memoryGb

并行
  第 1 路:
    调用 绑定弹性 IP @eip POST https://cloud.example.com/eip/bind
      instanceId = vm.instanceId
    调用 登记域名 POST https://cloud.example.com/dns
      ip = eip.address
  调用 安装监控 POST https://cloud.example.com/monitor/install
    instanceId = vm.instanceId

判断 vm.status
  error:
    结束 失败 云主机 {vm.instanceId} 初始化失败
  其余:
    调用 通知申请人 POST https://ops.example.com/notify
      to = 输入.applicant
      content = 云主机 {vm.instanceId} 已就绪，IP {eip.address}
`,
    },
    {
        id: 'change', title: '变更预审后执行', text: `流程 数据库变更执行 @db_change
输入 plan, database

AI 预审变更方案 @review
  卡片 change.review@1
  材料 plan = 输入.plan
  材料 target = 输入.database

判断 review.decision
  auto:
  其余:
    人工 审批高风险变更 @approve
      风险 = review.risk
      缺失 = review.missing

任务 备份数据库 @backup = db_backup
  database = 输入.database
任务 执行变更 @apply = db_apply
  database = 输入.database

循环 5 次
  等待 1 分钟
  调用 检查慢查询 @probe GET https://ops.example.com/db/slow

判断 probe.slowCount > 10
  是:
    任务 回滚到备份 = db_restore
      backupId = backup.backupId
    结束 失败 慢查询过多，已回滚
  否:
    结束 成功
`,
    },
];
