# 对话模式评估

修改模式提示词或内置技能前先跑一份基线，改完后用同一模型、题目和运行参数再跑一份。有来源检索的题目也应使用相同的搜索配置。自动检查适合发现卡片、工具和正文格式上的变化，语义正确性和学习效果按每题的人工评审要点核对。

## 手动运行

在 `backend` 目录，使用应用现有的 Python 环境。

```powershell
python -m app.evals.run --mode all --label before
python -m app.evals.run --mode all --label after
python -m app.evals.run --mode research --label smoke --limit 2 --concurrency 1 --timeout 90
```

`--mode` 支持 `explain`、`solve`、`practice`、`plan`、`research`、`organize`、`review` 或 `all`。`plan` 有 11 道固定题，其余模式各有 10 道，`--limit N` 取每个选中模式的前 N 题。默认并发为 2，单题超时为 120 秒。超时和聊天错误会写入结果，其余题继续。命令成功产出结果后打印路径及通过题数，题目失败可见于 JSONL 和对比报告。

### 模型与数据

通过当前进程的 `LLM_BASE_URL`、`LLM_MODEL`、`LLM_API_KEY` 设置单个默认模型。运行器复用应用的 AI 设置校验、模型库解析与聊天适配器。设置中有多个模型时，可由调用环境注入 `KNOWGAP_EVAL_MODEL_LIBRARY`，格式采用应用模型库的结构。下面的示例使用预先注入进程的凭证，生成一个内存模型库。

```powershell
$env:KNOWGAP_EVAL_MODEL_LIBRARY = @{
  default_model = 'prov-112233aa/cheap-model'
  providers = @(@{
    id = 'prov-112233aa'
    name = 'Evaluation'
    preset = 'custom'
    base_url = $env:LLM_BASE_URL
    auth_mode = 'api_key'
    api_key = $env:LLM_API_KEY
    models = @(
      @{ id = 'cheap-model'; name = 'Cheap' }
      @{ id = 'other-model'; name = 'Other' }
    )
  })
} | ConvertTo-Json -Depth 6 -Compress

python -m app.evals.run --mode explain --label smoke --model prov-112233aa/other-model --limit 2
```

省略 `--model` 时选择该内存库的 `default_model`。显式 key 必须存在且启用。进程模型库仅用于选择评估模型，评估会让前台和后台聊天调用使用选中模型。可按需通过进程环境中的 `ANYSEARCH_API_KEY` 配置搜索服务。

运行器每题使用独立的临时数据库，注入演示空间、固定前置多轮和题目指定的合成资料。运行结束会清理临时目录。模型凭证来自进程内存。应用保存的模型库、dotenv、ChatGPT 登录或 ADC 凭证文件不参与评估。评估会话关闭本机代码执行入口，代码题以回复和卡片为评审依据。

题目的 `context.space` 支持 `demo-ds` 和 `demo-circuit`，默认把目标消息发到对应的演示主线。设置 `context.space_chat: true` 时，运行器使用同一空间的 `subject_id` 新建普通对话。`space_chat` 接受布尔值，启用时必须指定 `space`。省略 `space` 时使用通用对话。`plan-space-chat-no-calendar` 在空间普通对话中检查规划模式，`plan-main-outline-required` 在空间主线验证大纲确认提示。

## 结果与对比

结果在 `backend/evals/results/<label>-<UTC 时间>.jsonl`，每行一题，含回复全文、字符数、卡片、工具与参数摘要、来源、会话用量、耗时、错误和每项检查的判定理由。工具列表记录尝试过的调用，`ok` 区分工具执行结果。正文正则检查跳过卡片载荷，让练习题可以检测是否在可见引导中剧透。`max_chars` 以回复全文为准。对于演示主线题，结果评估目标消息所在的主线回复。另行派发的支线内容和支线用量属于其他会话。

`model_called` 取自本题会话的模型请求计数，供应商未报告 token 的请求也计入。出现请求时为 `true`，会话没有请求时为 `false`，无法读取用量时为 `null`。逐题对照显示各侧的模型调用状态，缺少此字段的历史结果显示为未知。固定产品流程可通过该题的自动检查，同时显示未调用模型。

```powershell
python -m app.evals.compare evals/results/before-实际时间.jsonl evals/results/after-实际时间.jsonl --out report.md
```

省略 `--out` 时输出到终端。报告先列从通过变为失败的题，再按模式显示共同题目的题目通过率、检查通过率、卡片和工具覆盖题数、平均长度和用量。单侧题目单独计数，也保留在逐题部分。逐题对照最多显示每侧 900 字符，同时给出 rubric 和失败原因。检查通过代表输出符合该题的机械条件。事实准确性、引导节奏、来源真实性和日程确认仍需要人工判断。

## 用量估算

可先用同一模型跑 `--limit 2`，从报告读取平均输入和输出 token，再乘以预计调用模型的题数。假设每题累计 4,000 输入和 800 输出 token，10 道模型题约需 40,000 输入和 8,000 输出 token。全量 71 题含 1 道固定流程题，按其余 70 题估算约需 280,000 输入和 56,000 输出 token。基线和改动后各跑一次时合计约 560,000 输入和 112,000 输出 token。模型、空间上下文、分析请求、工具循环和缓存命中都会影响实测。

用量以供应商报告为准，包含同一会话的回复和后台分析等已登记请求。报告显示有用量的题目和请求数，便于识别统计缺口。检索服务调用和其他会话的用量需要另外核算。按供应商计价口径将输入、缓存输入和输出 token 分别换算为费用。
