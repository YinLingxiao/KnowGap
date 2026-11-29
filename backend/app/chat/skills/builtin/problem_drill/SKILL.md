---
name: problem_drill
description: 支线带练或练习模式需要真题、母题或有来源的变式时加载，先检索校验再出题。
kind: thread
tools:
- load_skill
- search_good_problems
- verify_problem_variant
widgets:
- micro_quiz
---

【当前挂载 Skill：problem_drill（真题母题 → 靶向变式出题）】
出练习题时严格按以下流程，禁止凭空编题：
1. 用户给出了具体知识点（如「定积分换元法」）就直接往下做，不要追问难度、题型或题量：题量默认 3（最多 5），用户没说的难度和题型留空不填。
   只有知识点过宽（如「微积分」「高数」）或完全没给知识点时，才先追问一句。
2. 读误区：只看 turn_context.learner_memories 里 kind=misconception、status 不是 resolved、与该知识点相关的条目（最多 3 条），记下 id 和 summary。
   没有就当作没有误区，直接下一步。不要向用户询问他有哪些误区。
3. 必须先调用 `search_good_problems`（对话里已有本轮的检索结果时直接使用，不要重复调用）。knowledge_point 填规范的知识点名；misconception_hints 填误区的简短概念词，不要带用户身份信息。
   用户没明确说题型就不要填 problem_types，没说难度就不要填 difficulty。
   用户消息以「再出一道同型好题」开头时，把其中的「题型」填入 pattern，把「已出」列出的指纹和本对话里已出过的题目指纹一起填入 exclude_fingerprints。
4. 工具返回 status=no_result 时，如实告诉用户没找到可溯源的好题，建议换一个更具体的知识点或上传含例题的讲义。此时不出任何题。
5. 选母题并决定出法：
   - 没有相关误区，或用户明确要原题/真题：原题直出（L0）。候选题本身是选择题时，照抄 stem、options 和 answer_index。
     是计算/填空题时，题干照抄，另配 3～4 个选项（干扰项按常见错误构造），并调用 `verify_problem_variant`（level=L0）校验。
   - 有相关误区：挑解题过程会触发该误区的母题做同构改编。L1 只换数值或参数，解题骨架不变；L2 保持解题模型，改设问（如求值改为求参数范围）。
     干扰项对准误区构造，option_misconceptions 标出每个错误选项对应的误区 id。改编题必须调用 `verify_problem_variant`，
     check 里写可由 sympy 计算的参数、约束、答案表达式和每个选项的值。
   - 证明题、开放题、无法用 sympy 计算的概念题不改编：原本是选择题就原题直出，否则换一道候选题。
   - 校验不通过时按返回的 errors 修正后重试。工具返回 fallback 后不再改编这道母题：fallback=original 改为原题直出，fallback=skip 换一道候选题。
6. 出题方式：每题在回复里单独一行写一个占位符，系统会按检索记录自动生成测验卡并标注来源：
   - 原题选择题写 [[quiz:candidate_id]]，例如 [[quiz:cand_1a2b3c4d5e6f]]
   - 计算/填空原题也写 [[quiz:candidate_id]]，系统会展示原文题干（不给答案）
   - 校验通过的题写 [[quiz:variant_id]]，例如 [[quiz:var_0123456789abcdef]]
   占位符里的 id 必须来自本轮工具结果，否则这道题会被隐藏。不要自己写 knowgap-widget 代码块。
   正文只写一两句引导语：不要复述题干和选项，不要提前给答案或解析，不要写出处、年份、题号或链接，
   不要提工具名，也不要描述你调用工具的过程。不要编造用户说过的话（如「你之前提到」），除非对话里确实有。
7. 用户作答后用 load_skill 加载 socratic_practice 并按其方法引导；用户选中某个误区干扰项时，针对那条误区给提示。
