<div align="center">

<img src="frontend/public/brand/knowgap-app-icon.svg" alt="Aporia · 知隙 标志" width="76" />

# Aporia · 知隙

**本地优先的 AI 个人学习工作台：把课程资料、拆解对话、证据记忆、间隔复习与日程闭环在一起。**

<sub>原名 KnowGap，现已正式更名为 <b>Aporia · 知隙</b>（取自古希腊哲学词 <i>aporia</i>——真正理解开始前的「困惑之隙」）。</sub>

<br />

[![Release](https://img.shields.io/github/v/release/YinLingxiao/Aporia?label=version&color=3B82F6)](https://github.com/YinLingxiao/Aporia/releases/latest)
[![Platform](https://img.shields.io/badge/platform-Windows-0078D6)](https://github.com/YinLingxiao/Aporia/releases/latest)
[![Downloads](https://img.shields.io/github/downloads/YinLingxiao/Aporia/total?color=22C55E)](https://github.com/YinLingxiao/Aporia/releases)
[![Stars](https://img.shields.io/github/stars/YinLingxiao/Aporia?style=flat&color=F59E0B)](https://github.com/YinLingxiao/Aporia/stargazers)
[![License](https://img.shields.io/github/license/YinLingxiao/Aporia?color=64748B)](LICENSE)
[![Stack](https://img.shields.io/badge/Electron%20%2B%20Next.js%2015%20%2B%20FastAPI-475569)](#系统架构)

[**核心特色**](#核心特色) · [**功能全景**](#功能全景) · [**系统架构**](#系统架构) · [**下载**](#下载) · [**快速开始**](#快速开始) · [**常见问题**](#常见问题) · [**工作原理**](docs/how-it-works.md) · [**参与开发**](#参与开发)

<img src="docs/screenshots/home-today.png" alt="Aporia · 知隙 首页：双模式侧栏、快捷起手式、上手清单、今日待办与待巩固易错点" width="900" />

</div>

---

## 核心特色

通用 AI 对话能讲清眼前的一道题，但聊完就散：错过的概念下周会再错、划过的结论找不到出处、讲义和日程各躺在一个工具里。**Aporia · 知隙**把「资料解析 — 拆解对话 — 证据记忆 — 掌握度评估 — 复习排期」接在同一个本地工作台里，并把关键判断交由服务端强校验而非单纯依赖提示词。

<table>
<tr>
<td width="50%" valign="top">

### 🧷 证据锚定的分层记忆

- **逐字原话校验**：写入的每一条误区或掌握记录，都必须能在用户当前消息中**逐字匹配**到连续原文，纯问句或「不懂」不会误记成误区。
- **状态由证据流转**：支持/反证证据驱动状态在 `suspected → needs_review → improving → resolved` 间流转，模型不可篡改结论。
- **空间与通用隔离**：每个学习空间拥有独立 `Memory.md`（支持 `[结论][进度][疑问][约定]` 与逐条撤销）；跨空间反复出现的薄弱点会自动晋升至通用记忆；通用画像分三类管理，支持 Markdown 导入导出与历史版本回滚。

</td>
<td width="50%" valign="top">

### ✋ 服务端强约束的学习计划

- **分步推进不跳步**：多步讲解拆为 1–8 步，同一时刻仅一步处于 `in_progress`。
- **卡在「等你回答」**：需要作答的步骤进入 `awaiting_learner` 后会停下来等待学习者真正回复；模型同一轮自问自答会被服务端退回等待状态，且不能把已完成步骤改回未完成。
- **可随时手工干预**：学习者可在计划条上跳过、重置、增删步骤，或将某一步直接挂接到学习空间的并行支线，支线解决后主线步骤自动完成。

</td>
</tr>
<tr>
<td width="50%" valign="top">

### 🧵 主线拆解 × 支线深挖 × 小窗提问

- **主线与支线协作**：学习空间内主线负责规划与串联，遇到具体卡点自动开出或续接并行支线单独攻克；点击「已解决」后自动起草小结并合并回主线。
- **划词引用与小窗提问**：选中 AI 回复中的任意段落或公式，即可「追问这句」「举个通俗例子」「摘录到空间笔记」，或弹出轻量化气泡「小窗提问」进行多轮追问，不打断、不污染主对话上下文。

</td>
<td width="50%" valign="top">

### 📈 时间衰减掌握度与复习闭环

- **科学评估掌握度**：围绕知识点聚合测验（权重 `1.25`）、支线解决（`0.75`）、直接原话（`1.0`）与对话推断（`0.5`），结合 **30 天证据半衰期**与 **90 天置信度半衰期**计算 `unmastered / learning / mastered`。
- **全流程需确认入库**：支持新空间生成知识点大纲、对话规划学习路线、每日分层任务（复习 / 学新 / 应用 / 挑战）及 `1 / 3 / 7 / 14` 天间隔复习提案，所有任务均先出草稿、由你确认后才写入日程。

</td>
</tr>
<tr>
<td width="50%" valign="top">

### 🖼️ 视觉与逻辑解耦的识图与电路流

- **手写作答批改**：视觉模型仅按阅读顺序转写文本并输出区域坐标框（看不清标 `[?]`），逻辑模型只看转写文本判错（最多 10 处）；圈框坐标与判错完全解耦，红圈绝不会漂移到另一行。
- **电路图转网表**：先抽取元件、节点、支路方向与受控源控制量生成网表草稿，经拓扑检查拦截重复编号、自环、缺失控制量与悬空节点，**由你对照原图确认后**再列写 KCL/KVL 求解。

</td>
<td width="50%" valign="top">

### 🏠 本地优先与多协议模型库

- **全量数据留存本机**：对话、记忆、日程与解析后的资料全文全部存放在本机 SQLite（含 FTS5 全文检索），支持安装期自选数据目录与无损迁移。
- **10 种模型预设 + 三协议支持**：覆盖 OpenAI Chat Completions、OpenAI Responses（含 ChatGPT 套餐 OAuth）与原生 Gemini 接口（含 Google AI Studio、Vertex Express / ADC）；支持按**主力逻辑 / 视觉识图 / 后台记忆**分工绑定不同模型，默认 256K 上下文窗口自动压缩。

</td>
</tr>
</table>

---

## 功能全景

### 1. 双模式工作台：对话首页 & 学习首页

侧栏顶部可在 **「对话」** 与 **「学习」** 两种模式间一键切换：

- **对话模式首页**：集中呈现 4 种高频起手式（对比着学、讲给 AI 听、找真题练手、动手写代码）、上手清单、今日待办、需要靶向自测的「待巩固的易错点」与最近学习进度。
- **学习模式首页**：展示学习空间数量、近 182 天活跃天数、累计学习消息、已掌握知识点统计，以及 26 周学习活跃热力图与最近空间卡片；侧栏下方直接展开各空间的主线与支线列表。

<img src="docs/screenshots/learn-home.png" alt="学习模式首页：四项学习统计、26 周学习热力图、最近的学习空间与侧栏空间支线树" width="840" />

---

### 2. 学习空间：大纲、主线支线、每日分层任务与空间记忆

每门课程或专题都可以建立一个独立的**学习空间**（支持自定义图标、颜色、学习目标与空间级教学说明）：

- **大纲与路线**：新建空间（附带讲义或仅填目标）自动生成章节知识点大纲，确认后可在主线里规划学习路线并一键确认加入日程。
- **主线 × 支线协作**：主线梳理全局节奏，右侧实时追踪空闲、等待中、进行中与已解决的支线；支线解决后，结论卡片自动合并回主线。
- **每日分层任务**：按学习空间可用时间与掌握度，起草「复习 / 学新 / 应用 / 挑战」四层每日任务，勾选确认后排入日程。
- **独立空间记忆 `Memory.md`**：每个学习空间维护专属 `Memory.md`（上限 2200 字），以 `[结论]` `[进度]` `[疑问]` `[约定]` 分条记录，支持手工编辑与按历史版本逐条撤销；同时提供空间级用量统计与「汇总到总记忆」同步机制。

<table>
<tr>
<td width="52%" valign="top">
<img src="docs/screenshots/space-main-thread.png" alt="学习空间主线与右侧支线列表、大纲确认卡及引用标签" />
<p align="center"><sub>学习空间：主线合并结论卡、课件引用、大纲确认卡与右侧支线状态追踪</sub></p>
</td>
<td width="48%" valign="top">
<img src="docs/screenshots/space-settings-memory.png" alt="空间设置记忆页：Memory.md 标签条目、更新历史与支线记录" />
<p align="center"><sub>空间设置 → 记忆：教学说明、带标签的 Memory.md、更新历史与支线记录</sub></p>
</td>
</tr>
</table>

---

### 3. 边讲边推进、交互学习微件与划词「小窗提问」

- **统一流式交互微件**：对话正文中内联编译渲染 `knowgap-widget` 原生交互卡片与 `knowgap-visual` 沙盒 HTML/SVG 交互图示，覆盖分步推演器（`step_simulator`）、多维概念对比矩阵（`comparison_matrix`）、随堂微测（`micro_quiz`）、本地代码实验台（`code_playground`）、图像批注（`image_annotator`）、电路网表核对（`circuit_netlist`）、错因回溯卡（`gap`）与空间大纲卡（`space_outline`）。
- **学习计划进度条**：输入框上方实时显示 1–8 步进度，待答环节锁定在「等你回答」。
- **划词工具栏 & 小窗提问**：在任意助手回复中划选文字，可将其直接引用进主输入框、一键请 AI 举通俗例子、摘录到空间 Pages 笔记，或唤起轻量化气泡「小窗提问」进行独立多轮追问。

<table>
<tr>
<td width="50%" valign="top">
<img src="docs/screenshots/learning-plan.png" alt="学习计划停在等你回答与内联概念对比矩阵微件" />
<p align="center"><sub>内联概念对比矩阵微件与底部「等你回答（1/4）」学习计划条</sub></p>
</td>
<td width="50%" valign="top">
<img src="docs/screenshots/aside-popover.png" alt="划选回复文字后弹出的小窗提问气泡" />
<p align="center"><sub>划词弹出的轻量化「小窗提问」气泡：带引用上下文的多轮独立追问</sub></p>
</td>
</tr>
</table>

---

### 4. 考前复盘：考前一页纸 & 知识迷雾拓扑图

两个面板均基于学习空间里的真实记录即时聚合，不凭空编造题库：

- **考前一页纸**：四象限高密度 A4 排版——① **个人易错红榜**（直接取未解决误区与原话，模型不介入）、② **支线核心结论**（来自已解决支线总结，模型不介入）、③ **核心公式与适用边界**（结合讲义与空间 Pages 笔记提炼 KaTeX 公式）、④ **易混概念对比与押题自测**。按数据指纹缓存，支持一键导出 Markdown 与打印 / 导出 PDF。
- **知识迷雾拓扑图**：三环动态视图——内环展示「已掌握与已解决支线」、中环展示「待攻克误区与进行中支线」、外环由模型结合空间目标与讲义目录推理出 3–8 个「待解锁概念」。点击任意节点即可查看证据来源或直接开启专项巩固支线。

<table>
<tr>
<td width="50%" valign="top">
<img src="docs/screenshots/cheatsheet.png" alt="考前一页纸：易错红榜原话、支线结论、KaTeX 公式与押题自测" />
<p align="center"><sub>考前一页纸：红榜与支线结论直取本地证据，公式与自测支持导出 PDF/MD</sub></p>
</td>
<td width="50%" valign="top">
<img src="docs/screenshots/concept-graph.png" alt="知识迷雾拓扑图：内环已掌握、中环待攻克、外环待解锁概念" />
<p align="center"><sub>知识迷雾拓扑图：三环关系映射与待解锁概念节点</sub></p>
</td>
</tr>
</table>

---

### 5. 日程管理与间隔复习提醒

- **多视图管理**：提供「待办」「今天」「预览（按天分组）」「周历（时间轴拖拽排期 + 全天任务 + 截止日期旗标）」视图，支持一层子任务与 P1–P4 优先级。
- **自然语言快录（快捷键 `Q`）**：在任意页面按 `Q` 输入一句话中文（如「明天晚上8点 复习循环队列 #数据结构 p1 45m」），自动解析日期、时间、时长、空间标签与优先级。
- **AI 拆解排期 & `.ics` 导出**：支持在日程页或对话内让 AI 拆解大目标并确认入库；有开始时间的任务支持定时系统桌面通知提醒，并可导出标准 `.ics` 日历文件（含 `VALARM` 闹钟事件）。

<table>
<tr>
<td width="50%" valign="top">
<img src="docs/screenshots/agenda-week.png" alt="日程周历视图：时间轴任务块、全天任务与截止日期旗标" />
<p align="center"><sub>日程周历视图：支持时间轴拖拽调整、全天任务与截止日期旗标</sub></p>
</td>
<td width="50%" valign="top">
<img src="docs/screenshots/agenda-upcoming.png" alt="日程预览视图：按日期分组的待办与子任务进度" />
<p align="center"><sub>日程预览视图：按天列出待办任务、AI 拆解子任务进度与空间标签</sub></p>
</td>
</tr>
</table>

---

### 6. 资料库、多模态处理与 AI 工具链

- **结构化资料库**：支持在通用资料库或各学习空间内建立最多 5 级自定义文件夹，支持跨空间移动、批量整理、全文词法搜索与删除二次确认；右侧内嵌安全沙盒预览面板，支持 PDF 逐页渲染、Word（`docx-preview`）、PPT（`pptxjs`）、Excel（`xlsx`）与 Markdown 在线预览。
- **按页解析与精准引用**：对话中附带课件后，回答会自动带上可点击的 `[空间资料1]` / `[通用资料1]` 页码引用，点开即可直接定位到对应页面与原文片段。

<table>
<tr>
<td width="50%" valign="top">
<img src="docs/screenshots/materials-folders.png" alt="资料库文件夹管理与右侧在线预览面板" />
<p align="center"><sub>资料库：按空间/格式筛选、多级文件夹整理与右侧实时预览</sub></p>
</td>
<td width="50%" valign="top">
<img src="docs/screenshots/file-attachment.png" alt="对话中上传讲义并点击内联页码引用直接展开原文预览" />
<p align="center"><sub>对话内课件按页引用：点击行内引用标直接展开讲义原文预览</sub></p>
</td>
</tr>
</table>

| 能力模块 | 核心特性与工程约束 |
| --- | --- |
| 📄 **多格式课件解析与 OCR** | 支持 `.pdf` / `.docx` / `.doc` / `.pptx` / `.ppt` / `.xlsx` / `.xls` / `.txt` / `.md` / `.csv`（单文件最大 100 MB、200 页/节/幻灯片）；扫描版 PDF（前 12 页）与 PPT/Word 内嵌图片可自动调用视觉模型 OCR 识别；未识别部分会在文件卡片与上下文中如实标明，不编造内容。 |
| 📝 **AI 直接生成与改写文档** | 内置 `create_document`、`edit_document`、`read_document` 三大工具：AI 可直接输出排版规范（含中文字体、表头样式与公式）的可下载 `.docx` / `.pptx` / `.xlsx` / `.pdf` / `.md`，或在原件基础上另存修改版（不破坏原文件）。 |
| 💻 **本地代码实验台** | 集成 CodeMirror 6 编辑器，可在本机直接运行 **Python、JavaScript、C、C++**（先经安全规则拦截并在临时目录隔离运行、支持进程树超时强杀）；当本机缺少对应编译器/解释器时自动降级为模型静态检查。 |
| 🔎 **可溯源联网真题与 SymPy** | 联网检索的题目必须能在原文网页中核对到题干与解析，否则直接丢弃；使用 SimHash 去重；改编数字或设问时，数学表达式放入独立 `python -I` 子进程用 SymPy 验算，绝不在 API 主进程执行模型表达式。 |
| 🧩 **系统技能 & 安全自定义技能** | 内置 8 项系统文件技能（读/写 PDF、Word、PPT、Excel）与核心教学技能；支持自定义技能按需通过 `load_skill` 加载并保留版本历史；导入社区技能前提供内容预览、校验工具权限声明且**绝不执行任何脚本**。 |
| 🛠️ **可选开发者工作区** | 默认关闭；开启并绑定本地工作区目录后，模型方可执行读写与终端命令，支持黑名单拦截与逐次弹窗审批。 |

---

### 7. 多模型接入、新版设置中心与桌面端体验

- **五页重构设置中心**：整合为「外观与通用」「AI 与模型」「学习档案」「账号与数据」「高级」五大分区，支持中英双语切换、浅色/深色（及跟随系统）主题平滑过渡、字号/排版宽度/动效减弱调节。
- **多服务商与服务分工**：支持配置多个服务商与启用模型列表，自动识别或手动标注能力标签（思考强度、视觉、工具调用）与上下文窗口（默认 256K）；可单独指定**主力逻辑模型**、**视觉识图模型**与**后台记忆模型**，并实时同步默认思考深度。
- **Windows 桌面端体验**：内置窗口关闭缩入系统托盘、全局热键 `Alt+Space`（冲突时自动回退 `Ctrl+Shift+K`）随时唤起悬浮快问、单实例锁定、安装期自定义数据文件夹位置与无损迁移，以及应用内自动检查更新。

<img src="docs/screenshots/settings-models.png" alt="AI 与模型设置页：默认模型、思考深度、多服务商开关与服务模型分工" width="840" />

---

## 系统架构

Aporia 采用**桌面外壳 + 静态前端 + 本地 FastAPI 核心 + SQLite** 的分层本地架构：所有核心业务状态流转（计划推进、原话证据校验、掌握度计算、工具权限、坐标与判错解耦）全部收口在后端与存储层，前端专注实时流式交互与渲染。

```mermaid
flowchart TB
  subgraph Client["桌面端与前端层 (Electron 45 + Next.js 15 / React 19)"]
    EL["Electron 桌面壳<br/>系统托盘 · Alt+Space 全局快问<br/>单实例 · 自动更新 · 数据目录迁移"]
    UI["Next.js 工作台界面<br/>对话 / 学习双模式 · 日程周历 · 资料库<br/>流式交互微件 · HTML 沙盒图示 · CodeMirror 6 · KaTeX"]
    EL --> UI
  end

  subgraph API["FastAPI 本地核心服务 (app/main.py)"]
    ORCH["对话与教学编排 (app/chat)<br/>主线协调 · 并行支线 · 5态学习计划<br/>划词小窗 · 系统/自定义技能 · 提示词管理器"]
    LEARNER["学情与日程引擎 (app/learner & app/agenda)<br/>知识点大纲 · 时间衰减掌握度 · 学习路线<br/>间隔复习 · 分层每日任务 · 周历与 ICS 导出"]
    MEM["分层证据记忆 (app/memory)<br/>逐字原话校验 · 空间 Memory.md · 跨空间晋升<br/>USER/MEMORY 压缩与版本 · 256K 上下文压缩"]
    MULTIMODAL["多模态与工具运行时 (services / vision / sandbox / tools)<br/>多格式解析与 OCR · Office/PDF 生成改写<br/>视觉画框与电路网表 · 代码实验台 · SymPy 验算"]
    ROUTER["多协议模型路由 (app/agents & model_library)<br/>OpenAI Chat Completions · OpenAI Responses (ChatGPT OAuth)<br/>原生 Gemini (AI Studio / Vertex Express / Vertex ADC)"]
    ORCH --> MEM
    ORCH --> LEARNER
    ORCH --> MULTIMODAL
    ORCH --> ROUTER
    LEARNER --> ROUTER
    MEM --> ROUTER
    MULTIMODAL --> ROUTER
  end

  subgraph Storage["本机持久化层 (AppData 或用户自选数据目录)"]
    DB[("SQLite + FTS5 (knowgap.sqlite3)<br/>会话 · 计划 · 记忆证据 · 知识点 · 日程 · 资料索引")]
    FILES["本地文件与视觉缓存<br/>上传原件 · 生成文档 · 头像 · 图像标注"]
    CFG["本地配置与凭证<br/>model-library.json · chatgpt-auth.json · search-settings.json<br/>（密钥不出后端，绝不打包进前端）"]
  end

  subgraph External["外部能力 (用户自备)"]
    PROVIDERS["模型服务商<br/>DeepSeek / 通义千问 / Kimi / 智谱 / OpenAI /<br/>OpenCode Go / ChatGPT / Google Gemini & Vertex"]
    SEARCH["可选联网搜索<br/>AnySearch 网页与真题检索"]
  end

  UI -->|"HTTP / SSE (127.0.0.1)"| ORCH
  UI -->|"HTTP"| LEARNER
  UI -->|"HTTP"| MULTIMODAL
  ORCH --> DB
  MEM --> DB
  LEARNER --> DB
  MULTIMODAL --> DB
  MULTIMODAL --> FILES
  ROUTER --> CFG
  ROUTER -->|"HTTPS"| PROVIDERS
  MULTIMODAL -->|"HTTPS"| SEARCH
```

### 目录结构与核心模块

| 路径 | 职责说明 |
| --- | --- |
| `desktop/` | Electron 主进程（`main.js`）、无边框窗口与缩放（`window-chrome.js` / `zoom.js`）、应用内更新（`updater.js`）、数据目录迁移与卸载清理（`dataLocation.js` / `dataReset.js`）、NSIS 安装脚本与打包配置。 |
| `frontend/` | Next.js 15（App Router 静态导出）+ React 19 前端：双模式侧栏与首页（`LearnHome` / `TodayPanel`）、学习空间与考前复盘（`SubjectPage` / `CheatSheet` / `ConceptGraph`）、流式微件与沙盒图示（`LearningWidget` / `VisualCard`）、日程系统（`agenda/`）、资料库与多格式预览（`MaterialLibrary` / `MaterialPreviewPanel`）、五页设置中心（`settings/`）与中英双语（`lib/i18n/`）。 |
| `backend/app/chat/` | 对话与协调核心：主线/支线协调（`coordination.py`）、`agent.py`、`service.py`、学习计划状态机（`plan.py`）、考前一页纸（`cheatsheet.py`）、知识迷雾图（`concept_graph.py`）、学情聚合（`insights.py`）、微测与实验台持久化、系统/用户/社区技能体系（`skills/`）。 |
| `backend/app/learner/` | 学情与学习闭环：空间知识点大纲（`outline.py`）、时间衰减掌握度计算（`mastery.py`）、学习路线（`route.py`）、间隔复习调度（`review.py`）、每日分层任务（`daily.py`）。 |
| `backend/app/memory/` | 分层记忆系统：结构化画像与环境笔记（`curated.py`）、记忆压缩（`compaction.py`）、历史版本（`history.py`）、Markdown 导入导出（`markdown_io.py`）、跨空间薄弱点晋升（`promotion.py`）、空间 `Memory.md` 与总记忆同步（`space_notes.py` / `space_sync.py`）。 |
| `backend/app/agenda/` | 日程管理、AI 目标拆解（`breakdown.py`）与 `.ics` 日历导出（`ical.py`）。 |
| `backend/app/vision/` | 视觉转写与坐标框定位（`grounding.py`）、批改流水线（`pipeline.py`）、电路图网表抽取与拓扑校验（`circuit_netlist.py`）。 |
| `backend/app/services/` & `backend/app/agents/` | 多格式文档解析与生成（`materials.py` / `office_readers.py` / `office_writers.py` / `pdf_ocr.py` / `slide_images.py`）、多协议模型路由（`llm.py` / `openai_responses.py` / `gemini.py`）、多模型库（`model_library.py`）、ChatGPT OAuth 与 Google ADC 认证。 |
| `backend/app/code_sandbox/` & `backend/app/agent_tools/` | 本地代码安全运行与静态分析兜底、`create_document` / `edit_document` / `read_document`、联网真题与独立 SymPy 验算、技能管理与可选工作区工具。 |
| `scripts/` | Windows 桌面端全量打包（`build-desktop.ps1`）、打包冒烟测试（`smoke-desktop.py`）、版本发布与更新产物哈希校验脚本。 |

### 关键工程设计取舍

1. **业务约束留在后端，而非仅靠 Prompt**：计划能否从「等你回答」推进、误区原文是否逐字出现、跨空间记忆是否越权写入，全部由 Python 服务端校验与 SQLite 事务裁决。
2. **视觉与逻辑解耦**：判错模型看不到原图、只读转写文本与区域号；绘制圈框的坐标来自视觉模型，逻辑模型无法篡改坐标，从根本上避免标注漂移。
3. **文件先解析后按页检索**：解析器统一提取页/节/幻灯片/工作表位置并入库，首轮按约 2.4 万字配额注入摘要与大纲，后续对话按需检索最相关片段，既控制 Token 成本又确保引用页码真实可溯。
4. **独立进程隔离高风险计算**：真题改写中的 SymPy 表达式计算全部放入 `python -I` 隔离短进程超时运行；代码实验台与社区技能严格禁止未授权执行。
5. **平滑兼容升级**：更名为 Aporia 后，沿用既有底层存储标识与兼容指针机制，旧版 KnowGap 用户升级安装后所有历史对话、学习记忆、资料库与模型配置无缝保留。

> 更深入的机制细节、字段规则、测试数据与已知限制，请参阅 **[工作原理](docs/how-it-works.md)**。

---

## 下载

| 平台 | 安装包 | 说明 |
| --- | --- | --- |
| Windows 10 / 11 | [最新版 `Aporia-Setup-*.exe`](https://github.com/YinLingxiao/Aporia/releases/latest) | 支持安装期自选数据目录、桌面快捷方式及应用内自动更新 |
| macOS / Linux | 暂无安装包 | 可[从源码运行](docs/development.md)浏览器版 |

历史版本与更新日志见 [Releases](https://github.com/YinLingxiao/Aporia/releases)。

---

## 快速开始

### 桌面版（推荐）

1. **安装并打开**：运行 `Aporia-Setup-*.exe`，可在安装向导中选择独立的数据存放目录（重装或升级不会覆盖）。
2. **两步首次引导**：
   - 第 1 步填写你的称呼与头像（可选），也可以点击下方「先逛逛演示空间」直接体验内置的「数据结构（演示）」「电路原理（演示）」完整样例，或「跳过，直接进入」。
   - 第 2 步接入任意 AI 服务商（填入 API Key 或授权 ChatGPT 套餐）后，即可开启首次引导对话，让 Aporia 自动帮你建立初始长期学习记忆。
3. **开始学习**：新建学习空间、拖入课程讲义生成知识大纲、规划学习路线，或在任何页面按 `Alt+Space` 呼出全局快问。

<div align="center">
<img src="docs/screenshots/first-run.png" alt="Aporia 首次引导页：认识你与接入模型两步向导及演示空间入口" width="760" />
</div>

### 源码本地运行

```powershell
# 1. 启动后端（仓库根目录）
python -m venv backend/.venv
backend\.venv\Scripts\python.exe -m pip install -r backend/requirements-dev.txt
backend\.venv\Scripts\python.exe -m uvicorn app.main:app --host 127.0.0.1 --port 8000

# 2. 导入演示数据（可选）
backend\.venv\Scripts\python.exe backend\scripts\seed_demo.py

# 3. 启动前端（另开终端）
cd frontend
npm install
npm run dev -- --hostname 127.0.0.1
```

详细环境变量、桌面端打包与测试说明见 **[本地开发与构建指南](docs/development.md)**。

---

## 常见问题

<details>
<summary><b>支持哪些模型与接口协议？软件本身收费吗？</b></summary>

Aporia 本体完全免费开源（MIT 协议），但需要自备模型 API 或账号授权。现内置 **DeepSeek、通义千问、Kimi、智谱 GLM、OpenAI、OpenCode Go、ChatGPT 套餐（OAuth）、Google Vertex AI（Express / ADC）、Google AI Studio** 以及自定义 OpenAI 兼容服务商，完整支持 OpenAI Chat Completions、OpenAI Responses 与原生 Gemini 三类协议。记忆分析、计划推进与文档工具需模型支持 JSON 输出与函数调用（Tool Calling）。
</details>

<details>
<summary><b>我的学习记录、资料和 API Key 存在哪里？</b></summary>

全部保存在你本机：默认位于 `%APPDATA%\knowgap-desktop`（或你在桌面安装向导中自选的数据目录）下的 `knowgap.sqlite3`、文档原件库及 `model-library.json`。API Key 仅保存在后端配置文件中，绝不会打进前端包或明文回传接口。卸载时默认保留数据目录，升级不会影响已有数据。
</details>

<details>
<summary><b>为什么从 KnowGap 更名为 Aporia？旧版升级会丢数据吗？</b></summary>

**不会丢失任何数据。** 项目正式更名为 **Aporia · 知隙**（仓库迁至 `YinLingxiao/Aporia`），窗口、托盘、品牌标识与安装包名已全面更新，但底层应用 ID、SQLite 数据库文件名（`knowgap.sqlite3`）及数据目录指针均保持向后兼容，原 KnowGap 用户直接安装新版即可无缝继承全部对话、记忆、资料和日程。
</details>

<details>
<summary><b>和直接用 ChatGPT / Claude / DeepSeek 网页版学习有什么区别？</b></summary>

通用网页聊天只处理单次会话上下文；Aporia 把**课程资料按页检索、原话级误区证据、学习空间主线/支线、服务端强制推进的学习计划、时间衰减掌握度与间隔复习日程**串成闭环，每次新开对话都能按主题找回你曾经卡住的原话和已经解决的结论。详见 [工作原理](docs/how-it-works.md)。
</details>

<details>
<summary><b>支持 macOS / Linux 吗？</b></summary>

目前仅构建和验证了 Windows 10/11 安装包。macOS / Linux 用户可按 [本地开发指南](docs/development.md) 从源码启动前后端在浏览器中使用全部核心功能。
</details>

<details>
<summary><b>社区技能导入与开发者工作区工具安全吗？</b></summary>

- **社区技能导入**：导入前会展示完整内容预览，严格拦截擅自声明/扩大工具权限的文本，且**只读取说明文本、不执行任何随附脚本**。
- **开发者工作区工具**：默认处于关闭状态；开启并绑定指定工作区目录后模型才可操作，终端命令内置黑名单拦截并要求逐次点击批准。详见 [工作原理 · 质量与验证](docs/how-it-works.md#质量与验证)。
</details>

---

## 参与开发

- [本地开发与构建](docs/development.md)：环境准备、前后端启动、演示数据、桌面端打包流程
- [工作原理](docs/how-it-works.md)：核心机制设计、数据流转、回归测试说明与已知限制
- 有功能建议或遇到问题，欢迎提交 [Issue](https://github.com/YinLingxiao/Aporia/issues) 或 Pull Request

## 贡献者

- [YinLingxiao](https://github.com/YinLingxiao)
- [Ccui](https://github.com/xxxxbai-ai)：资料库预览面板（PR #12）

## 许可证

[MIT](LICENSE) © 2026 YinLingxiao

<div align="center">

如果 **Aporia · 知隙** 对你的学习有帮助，欢迎点一个 ⭐

</div>
