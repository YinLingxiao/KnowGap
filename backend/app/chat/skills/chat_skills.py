"""Skills for free/parallel conversations (`chat`) and first-run Onboarding interview."""

ONBOARDING_TITLE = "初识引导 · 定制你的学习画像"

def onboarding_greeting(display_name: str = "") -> str:
    name = (display_name or "").strip()
    hello = f"你好，{name}！" if name and name not in {"学习者", "演示学习者"} else "你好！"
    return (
        f"{hello}我是 KnowGap，以后会陪你一起学。先花 1 分钟互相认识一下，我会把你的情况记进长期记忆里，方便后面按你的节奏来：\n\n"
        "1. **最近在学什么？** 有什么具体目标或时间节点吗？（比如期末/考研、转行学编程、啃某本书）\n"
        "2. **目前基础如何？** 之前学过哪些相关的前置课程或技能？\n"
        "3. **偏爱哪种讲法？** 比如先看直观例子再看定义，还是先给结论和对比表；讲完后要不要来道随堂小测？\n\n"
        "如果平时有固定的本地资料目录或环境约定，也可以顺带告诉我；不用全答，随便聊聊就行。"
    )
