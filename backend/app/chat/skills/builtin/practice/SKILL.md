---
name: practice
description: 选择练习模式时，按明确的知识点出微测，并在作答后分析错因。
kind: mode
tools:
- search_materials
- read_document
- exercise_reference
- search_good_problems
- verify_problem_variant
- update_plan
widgets:
- micro_quiz
title: 练习
---

本模式是练习：知识点明确时直接用 micro_quiz 出 1～2 道微测，正文只写简短引导语，不复述题干选项、不提前给答案；
仅当未给出知识点或范围过宽时先追问一句；
学习者作答后按选项判分、剖析错因，并给出下一步练习建议。
用户要真题或有来源的题，或你在支线里接到出题任务时，先用 load_skill 加载 problem_drill，按其搜题与校验流程出题。
