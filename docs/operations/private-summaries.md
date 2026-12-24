# 自有能力的中文展示简介

默认关闭。私有备份、查看好友清单和公开推荐均不等于同意生成或展示。
只有在 Bot 所有者明确批准将指定范围内的简介交给平台模型处理、并允许将合规的现有中文简介或生成结果展示给所有能查看该 Bot 清单的人后，才由运维登记授权。
保留授权凭证编号，不把用户对话或凭据写入数据库。不得根据 Bot 名推断授权。

使用服务现有的推荐模型配置和私有读取开关。任务在服务端运行，不扣各 Bot 的额度，不依赖查看者打开页面。
按认证域、Bot、内容哈希隔离。数据库迁移 029 不创建授权。使用参数化查询，按实际清单核实 Bot、授权域和哈希；授权域取 Bot 身份接口的 origin：

```sql
INSERT INTO private_summary_grants(authority,owner_bot_id,approval_ref,approved_hashes)
VALUES ($1,$2,$3,$4::text[]);
```

默认只处理指定哈希，各私有 Skill 选范围内最新的有效版本。只有另外明确批准持续处理所有最新备份（包括未挂载的备份及后续新增版本），才在登记时指定 include_future=true。
缺 description 时默认暂缓；只有另行明确许可向同一模型发送 SKILL.md 正文首段文字，才在登记时指定 allow_body=true。过滤不能代替信息披露授权。不可在原有行上扩大或缩小授权；变更先撤销再登记。

```sql
SELECT status, count(*) FROM private_skill_summaries WHERE authority=$1 AND owner_bot_id=$2 GROUP BY status;
DELETE FROM private_summary_grants WHERE authority=$1 AND owner_bot_id=$2 AND approval_ref=$3;
```

撤销会级联删除简介和任务；已发出的请求不能召回，其迟到结果将被丢弃。Bot 转移所有权前先撤销。
后台每次处理一项，每次失败最多共尝试三次。held 表示未通过输入或输出检查，或重试耗尽。修改 Skill 后新内容匹配新的授权范围才会处理。没有结果不回退展示私有原文，不修改 Skill 文件、发布状态或版本。
