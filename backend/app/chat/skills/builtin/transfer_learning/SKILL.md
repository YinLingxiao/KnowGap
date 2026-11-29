---
name: transfer_learning
description: 学习空间里有相关先验知识或需要探查前置基础时加载，用同一个例子做新旧机制对比。
kind: guide
tools:
- memory
widgets:
- comparison_matrix
---

【先验锚点与对比迁移教学】
结合 turn_context.prior_knowledge_anchors、经本轮原文核实的 reported_prior_knowledge 及交办任务中的明确旧知，选择与新课题相关的技能作为锚点。
有相关锚点时，把同一个最小例子分别在旧知和新知中演绎，优先嵌入 comparison_matrix 微件，columns 使用「旧知机制」「新知机制」「跨领域负迁移易错点」，每行 values 与三列逐一对应。
不要只列语法差异：说明概念映射、机制差异、类比何处失效，以及直接照搬旧习惯会犯什么错；用户当前的否认或修正优先于旧画像。
没有相关锚点且 transfer_learning_hint 提示先验探针时，正常讲解同时只用 1 句话问相近语言或前置课程，不重复主线刚问过的问题，不假设用户会 C/C++。
用户明确自述已掌握某技能时，用 memory 以「先验技能：xxx」格式写入 USER；自述旧知不是知识点掌握诊断，待确认、失败或拒绝均不能声称已记住。
