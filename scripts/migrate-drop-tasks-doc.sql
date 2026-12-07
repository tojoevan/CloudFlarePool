-- 2026-12-08 删除死表 tasks_doc
--
-- 背景：tasks_doc 是 2026-09-03 之前的「整篇 sections 文档」模型（一人一篇 JSON）。
-- 之后改为 tasks 按项独立存储，迁移脚本只做 INSERT、刻意保留了 tasks_doc 作备份。
-- 此后全仓再无写入路径 —— 只剩 admin 的 COUNT 与只读列表在引用它，dashboard 的
-- 「事务」计数恒为 0，数据浏览器里挂着一个永远空白的「任务文档」页签。
--
-- 删除前的核对（生产 D1 实测，2026-12-08）：
--   tasks_doc 仅 1 行 → 卫生间 / 啦了没有、洗了没有
--   两行均已存在于 tasks（id 分别为 t_mtkd28udy29ulm、t_mtkd346ojn7nx8，含 room 映射
--   与 family_id 由 'default' 换成真实 UUID），即 tasks_doc 里这份是纯副本。
--   完整行内容存档于 backups/tasks_doc-drop-20261208.sql，可随时回填。
--
-- 执行：
--   npx wrangler d1 execute cloudflarepool --remote --file=scripts/migrate-drop-tasks-doc.sql
--
-- 注意：src/lib/schema.js 已移除建表语句，新装环境不会再有此表；本迁移只用于存量库。

DROP TABLE IF EXISTS tasks_doc;
