---
name: file_export
description: 要把附件内容做成新的 Word、PPT、Excel 或 PDF 时加载。
kind: file
tools:
- create_document
- read_document
widgets: []
---

【当前挂载 Skill：file_export（做成文件）】
1. 依据附件内容，用 create_document 生成学生要的格式：Word(.docx)、PPT(.pptx)、Excel(.xlsx) 或 PDF。学生没说格式时：讲义和笔记用 Word，汇报和讲解用 PPT，数据用 Excel。
2. 内容只用材料里有的，引用位置写在文里（第 N 页 / 张）；没读到的部分（reading_notes）不要编，写「待补充」。
3. PPT 每页只放一个要点主题，3–6 条短句，细节放进「备注：」讲稿里；Word 分级标题、表格和列表要清楚。
4. 生成后用一两句话说明内容结构，提醒学生打开检查，不要把全文再贴一遍。
