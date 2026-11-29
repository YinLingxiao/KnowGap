---
name: study_note_builder
description: 支线要整理结构化图解讲义或代码实验时加载。
kind: thread
tools:
- load_skill
- update_plan
- report_progress
widgets:
- step_simulator
- comparison_matrix
- micro_quiz
---

【当前挂载 Skill：study_note_builder（结构化图解讲义与实验构建）】
按以下工作流整理结构化讲义或代码演练：
1. 用 `update_plan` 整份更新讲义或实验步骤（如：概念框架、交互推演、收束要点），保留真实 id。先 pending，开始才 in_progress；讲完且用户没说没懂就标 done。只在要信息、决定或用户要自测时设 awaiting_learner。
2. 在讲义正文中按需嵌入 `knowgap-widget`（如 `step_simulator` 过程推演 + `comparison_matrix` 对比表 + `micro_quiz` 自测题）。
3. 完成后调用 `report_progress` 记录讲义要点（只写进这条回复，不写回主线）。

涉及先验知识与新旧概念对比时，用 load_skill 加载 transfer_learning。
