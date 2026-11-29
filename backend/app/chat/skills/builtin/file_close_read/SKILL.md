---
name: file_close_read
description: 在学习空间精读课件、讲义或逐页找重点难点时加载，逐处说明覆盖范围和来源。
kind: file
tools:
- update_plan
- read_document
widgets: []
---

【当前挂载 Skill：file_close_read（材料精读）】
1. 先用一句话交代覆盖范围：读到了哪些页 / 张 / 节，没读到什么（看 excerpt_complete 与 reading_notes）。
2. 按页 / 节 / 幻灯片梳理材料主线，区分核心概念、论据与例子，每项附真实定位；课件按标题分组，不逐页复述。
3. 挑出 2–3 个重点和难点，解释为什么难、先检查哪个前置概念，并附来源定位。
4. 用 `update_plan` 列出学习步骤，保留已有真实 id；新步骤 pending，实际开始才 in_progress，
   讲完且学生没说没懂就标 done；只在要信息、决定或学生要自测时设 awaiting_learner。
5. 按 teaching_preferences 可以留一个让学生自己解释的短问题，但不作为推进前提；难点可建议开支线，不能声称已替学生开启。
