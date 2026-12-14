# 河图协作设计

这里记录河图的设计约定。要安装、打开看板或连接 AI 客户端，从[项目首页](../../../README.md)开始。契约描述的目标与范围请结合当前代码判断。

| 想了解什么 | 阅读 |
| --- | --- |
| 项目记忆、任务协作和接续的整体关系 | [设计基线](DESIGN-BASELINE.md) · [设计决策](DECISIONS.md) |
| 任务怎样交接、授权和恢复 | [交接](TASK-HANDOFF-CONTRACT.md) · [授权](TASK-AUTHORIZATION-CONTRACT.md) · [执行恢复](EXECUTION-RECOVERY-CONTRACT.md) |
| 任务怎样提交给外部执行程序 | [宿主与调度](HOST-ADAPTER-SCHEDULER-CONTRACT.md) · [任务事件和消息](TASK-EVENTS-OUTBOX-CONTRACT.md) |
| 多个方案怎样评选 | [方案选举](SOLUTION-ELECTION-CONTRACT.md) |
| 换电脑时怎样移交数据和处理旧副本 | [项目移交](PORTABLE-PROJECT-MEMORY-CONTRACT.md) · [删除传播](DATA-DELETION-PROPAGATION-CONTRACT.md) · [M2 删除设计基线](M2-DATA-DELETION-FIX-BASELINE.md) |
| 首版范围、验收场景及兼容性 | [发布范围](RELEASE-SCOPE.md) · [验收场景](ACCEPTANCE-TESTS.md) · [兼容性复核](COMPATIBILITY-REVIEW.md) |
