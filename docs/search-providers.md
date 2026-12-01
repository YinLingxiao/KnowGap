# 配置联网搜索

支线和研究模式使用相同的联网搜索设置。全新安装可以匿名使用 AnySearch。配置其他搜索源后，知隙按优先级选择供应商。

## 选择搜索源

| 默认顺序 | 搜索源 | 适用场景 | 环境变量 |
| --- | --- | --- | --- |
| 1 | SearXNG（`searxng`） | 自己部署，可选上游搜索引擎，适合希望自己管理入口的用户 | `SEARXNG_BASE_URL` |
| 2 | DeepSeek 搜索（`deepseek`） | 中文资料，提供权威度和重排分数 | `DEEPSEEK_SEARCH_API_KEY` |
| 3 | 博查（`bocha`） | 中文网页、新闻、政策和本地资料 | `BOCHA_API_KEY` |
| 4 | 火山引擎（`volcengine`） | 中文网页、知识资料，需要同时取得正文时可优先试用 | `VOLC_SEARCH_API_KEY` |
| 5 | Tavily（`tavily`） | 英文资料、技术文档和正文检索，也支持中文关键词 | `TAVILY_API_KEY` |
| 6 | Exa（`exa`） | 英文技术资料、研究文章和自然语言检索 | `EXA_API_KEY` |
| 7 | Brave（`brave`） | 英文及多语言网页，适合查公开文档与时效资料 | `BRAVE_SEARCH_API_KEY` |
| 8 | AnySearch（`anysearch`） | 通用网页搜索，默认启用，可用匿名额度兜底 | `ANYSEARCH_API_KEY`（可选） |

默认顺序先用自己部署的实例，再尝试中文搜索源、其他已配置的服务和匿名兜底。AnySearch 默认启用。保存密钥、设置环境变量或填入 SearXNG 地址可默认启用对应搜索源。用户可以调整顺序，或停用任意一项。

## 配置方式

**设置页。** 打开「联网搜索」，填写供应商的密钥，或填写 SearXNG 的 HTTP/HTTPS 根地址，例如 `http://127.0.0.1:8080`。可以先测试再保存。测试使用临时输入或当前配置，测试本身不会保存。清除已保存的密钥后，应用会回到该供应商的环境配置。已停用的供应商仍可以手动测试。

**环境变量。** 在启动后端的进程中设置上表变量，或填入 `backend/.env` 或仓库根目录的 `.env`，再重启后端。设置值的读取优先级由高到低为设置页保存值、进程环境变量、`backend/.env`、仓库根目录的 `.env`。

## 搜索如何切换

通用搜索从当前优先级最高且可用的搜索源开始。遇到限流、额度不足、超时、网络故障、5xx、无效密钥或格式异常时，自动尝试下一家。一次成功请求即结束切换，空结果会提示换关键词。全部尝试失败时，结果列出各家中文错误。没有可用的搜索源时，研究模式会用本地资料或已有知识作答。

搜真题会同时使用所有启用且可用的搜索源，以及当前范围内的本地讲义。它对各路结果做 RRF 融合，再获取原文、抽题和核验。

## DeepSeek 搜索与抓取

DeepSeek 搜索适用于中文网页和资料检索。研究模式在站点分布、分题覆盖和检索得分相同时，会优先读取权威度较高的页面，再参考重排分数。对已通过公网地址检查的网页，直接读取失败后会先用已启用的 DeepSeek Fetch 读取 Markdown 正文，再尝试可用的 AnySearch 正文提取。[DeepSeek 网页搜索与抓取](https://api-docs.deepseek.com/zh-cn/guides/search/)

密钥按设置页保存值、`DEEPSEEK_SEARCH_API_KEY`、已启用的 DeepSeek 模型服务商的密钥依次读取。模型服务商可使用 `deepseek` 预设，或使用主机名为 `api.deepseek.com` 的地址。仅从模型库借用密钥时，搜索默认关闭，需在联网搜索设置中显式启用。独立 Search 和 Fetch 均从 DeepSeek 账户余额扣费，各为每 1,000 次成功且有结果的请求 5 元。失败、无结果和超时免费。[DeepSeek 网页搜索与抓取计费](https://api-docs.deepseek.com/zh-cn/guides/search/#计费)

## 用 Docker 自建 SearXNG

在当前目录创建 `searxng` 子目录，将下列内容保存为 `searxng/settings.yml`。保留 `html` 供浏览器使用，并在 `search.formats` 中启用 `json`。已有配置时，把 `json` 加至现有列表。

```yaml
use_default_settings: true
search:
  formats:
    - html
    - json
```

启动容器。以下一行命令适用于 PowerShell，端口只绑定到本机。

```powershell
docker run -d --name searxng -p 127.0.0.1:8080:8080 -v "${PWD}/searxng:/etc/searxng" docker.io/searxng/searxng:latest
```

在知隙填入 `http://127.0.0.1:8080` 后点测试。SearXNG 在未启用 JSON 格式时会返回 403。修改现有配置后，用 `docker restart searxng` 载入。局域网部署时，填写知隙电脑可以访问的实例根地址。[SearXNG 容器安装](https://docs.searxng.org/admin/installation-docker.html) · [SearXNG Search API](https://docs.searxng.org/dev/search_api.html)

## 隐私

知隙将设置页保存的密钥存于本机后端数据目录的 `search-settings.json`。配置 API 只返回密钥是否存在和来源。搜索请求会把该供应商的密钥作为身份凭证发送给它。自建 SearXNG 无需第三方搜索账号，知隙直接连接自建实例。实例仍可能把检索词发送给你在 SearXNG 中启用的上游引擎。[SearXNG Search API](https://docs.searxng.org/dev/search_api.html)

DeepSeek 搜索会接收检索词和可用的用户原问题，两者各最多 128 个字符。DeepSeek 抓取会接收请求读取的网页地址。[DeepSeek 网页搜索与抓取](https://api-docs.deepseek.com/zh-cn/guides/search/)

## 比较搜索源

在 `backend` 目录运行以下命令。评估用隔离数据目录，从进程环境获取搜索源配置，记录每次通用搜索的实际供应商。

```powershell
python -m app.evals.run --mode research --label exa --search exa
```
