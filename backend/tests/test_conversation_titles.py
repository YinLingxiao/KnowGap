"""Tests for conversation auto-titles with image, file, and netlist markers."""

import json

import app.chat.service as service_module
from fastapi.testclient import TestClient

from app.agents.llm import ProviderError
from app.chat.store import ChatStore, default_title
from app.main import create_app
from app.memory.store import Store, new_id
from app.models.schemas import DEMO_STUDENT
from tests.test_acceptance_support import isolated_settings
from tests.test_chat import FakeChat, send

IMG_ID = "img_" + "a" * 20
NET_ID = "net_" + "b" * 20


def test_default_title_strips_markers_and_applies_fallbacks():
    assert default_title(f"[[kg-image:{IMG_ID}]]") == "图片提问"
    assert default_title(f"[[kg-image:{IMG_ID}]]\n[[kg-image:img_{'c' * 20}]]") == "图片提问"
    assert default_title(f"[[kg-image:{IMG_ID}]]\n帮我看看这道微积分错题") == "帮我看看这道微积分错题"
    assert default_title(f"这道线代题怎么做 [[kg-image:{IMG_ID}]]") == "这道线代题怎么做"

    assert default_title("[[file:doc-123|高等数学笔记.pdf]]") == "高等数学笔记.pdf"
    assert default_title("[[file:doc-123|一份特别特别特别长的数据结构与算法期末复习讲义完整版.pdf]]") == "一份特别特别特别长的数据结构与算法期末复…"
    assert default_title("[[file:doc-123|高等数学笔记.pdf]]\n请总结第三章重点") == "请总结第三章重点"

    assert default_title(f"[[kg-netlist:{NET_ID}@1]]\n请用节点电压法求解") == "请用节点电压法求解"
    assert default_title(f"[[kg-netlist:{NET_ID}@2]]") == "电路分析"

    assert default_title(f"[[kg-image:{IMG_ID}]]\n[[file:doc-1|错题本.md]]") == "错题本.md"
    assert default_title("```python\nprint(1)\n```") == "代码讨论"


def test_image_conversation_initial_title_and_first_turn_topic_title(tmp_path, monkeypatch):
    async def fake_analyze(request, settings, *, store, student_id):
        large_widget = {
            "type": "image_annotator",
            "title": "错题批注",
            "image_id": request.image_id,
            "annotations": [{"id": f"r{i}", "bbox": [10, 20, 30, 40], "label": "符号错误" * 50} for i in range(12)],
        }
        return {
            "relay_prompt": f"[[kg-image:{request.image_id}]]\n【题目与已知条件】求函数 f(x)=x^2 的导数",
            "widget_markdown": "```knowgap-widget\n" + json.dumps(large_widget, ensure_ascii=False) + "\n```",
        }

    monkeypatch.setattr(service_module, "analyze_image_for_relay", fake_analyze)
    model = FakeChat(
        replies=["第一步先求导，结果为 2x。"],
        analyses=[{"topic_title": "二次函数求导解析"}],
    )
    with TestClient(create_app(isolated_settings(tmp_path), chat_model=model)) as client:
        cid = client.post("/api/conversations", json={}).json()["id"]
        events = send(client, cid, f"[[kg-image:{IMG_ID}]]", "img-turn-1")

        start_event = next(data for name, data in events if name == "start")
        assert start_event["conversation"]["title"] == "图片提问"

        analysis_event = next(data for name, data in events if name == "analysis")
        assert analysis_event["conversation"]["title"] == "二次函数求导解析"

        conv = client.get(f"/api/conversations/{cid}").json()
        assert conv["title"] == "二次函数求导解析"
        listed = client.get("/api/conversations").json()
        assert listed[0]["title"] == "二次函数求导解析"


def test_initial_titles_without_ai_naming_and_second_turn_recovery(tmp_path, monkeypatch):
    async def fake_analyze(request, settings, *, store, student_id):
        return {"relay_prompt": f"[[kg-image:{request.image_id}]]\n【题目与已知条件】电路求节点电压", "widget_markdown": ""}

    monkeypatch.setattr(service_module, "analyze_image_for_relay", fake_analyze)
    model = FakeChat(
        replies=["好的", "节点电压如下", "好的", "好的", "好的", "好的"],
        analyses=[
            ProviderError(502, "临时解析失败"),
            {"topic_title": "节点电压法求电路"},
            {"topic_title": "后续不应覆盖"},
            {},
            {},
            {},
        ],
    )
    with TestClient(create_app(isolated_settings(tmp_path), chat_model=model)) as client:
        # 1. Pure image where turn 1 analysis fails -> falls back to 图片提问, recovered on turn 2.
        img_only = client.post("/api/conversations", json={}).json()["id"]
        send(client, img_only, f"[[kg-image:{IMG_ID}]]", "title-rec-01")
        assert client.get(f"/api/conversations/{img_only}").json()["title"] == "图片提问"
        send(client, img_only, "第二步怎么列方程", "title-rec-02")
        assert client.get(f"/api/conversations/{img_only}").json()["title"] == "节点电压法求电路"
        send(client, img_only, "再验算一遍", "title-rec-03")
        assert client.get(f"/api/conversations/{img_only}").json()["title"] == "节点电压法求电路"

        # 2. Image + text with empty analysis -> uses user text, never marker.
        img_text = client.post("/api/conversations", json={}).json()["id"]
        send(client, img_text, f"[[kg-image:{IMG_ID}]]\n为什么这里符号变了", "title-rec-04")
        assert client.get(f"/api/conversations/{img_text}").json()["title"] == "为什么这里符号变了"

        # 3. File only & File + text with empty analysis -> uses filename / text.
        file_only = client.post("/api/conversations", json={}).json()["id"]
        info = client.post(f"/api/conversations/{file_only}/attachments", files={"file": ("算法导论笔记.md", b"# DP")}).json()
        send(client, file_only, f"[[file:{info['id']}|算法导论笔记.md]]", "title-rec-05")
        assert client.get(f"/api/conversations/{file_only}").json()["title"] == "算法导论笔记.md"

        file_text = client.post("/api/conversations", json={}).json()["id"]
        info2 = client.post(f"/api/conversations/{file_text}/attachments", files={"file": ("线性代数.md", b"# Matrix")}).json()
        send(client, file_text, f"[[file:{info2['id']}|线性代数.md]]\n梳理特征值概念", "title-rec-06")
        assert client.get(f"/api/conversations/{file_text}").json()["title"] == "梳理特征值概念"


def test_netlist_marker_and_user_rename_protection(tmp_path):
    model = FakeChat(
        replies=["方程已列好", "好的", "好的"],
        analyses=[
            {"topic_title": "网孔电流法求解回路"},
            {"topic_title": "不该覆盖用户改名"},
            {"topic_title": f"[[kg-image:{IMG_ID}]]"},
        ],
    )
    with TestClient(create_app(isolated_settings(tmp_path), chat_model=model)) as client:
        # Netlist + text: initial title strips marker, then topic_title replaces it.
        net_conv = client.post("/api/conversations", json={}).json()["id"]
        send(client, net_conv, f"[[kg-netlist:{NET_ID}@1]]\n请列出网孔电流方程", "title-net-01")
        assert client.get(f"/api/conversations/{net_conv}").json()["title"] == "网孔电流法求解回路"

        # User manually renames conversation (even to fallback text): AI topic_title must not overwrite it.
        manual = client.post("/api/conversations", json={}).json()["id"]
        client.patch(f"/api/conversations/{manual}", json={"title": "图片提问"})
        send(client, manual, f"[[kg-image:{IMG_ID}]]", "title-man-01")
        assert client.get(f"/api/conversations/{manual}").json()["title"] == "图片提问"

        # set_auto_title ignores titles that only contain markers.
        store = client.app.state.chat_service.store
        assert store.set_auto_title(net_conv, f"[[kg-image:{IMG_ID}]]") is False
        assert store.set_auto_title(net_conv, "kg-image:img_12345") is False
        assert client.get(f"/api/conversations/{net_conv}").json()["title"] == "网孔电流法求解回路"


def test_repair_existing_bad_marker_titles_on_startup_and_read(tmp_path):
    settings = isolated_settings(tmp_path)
    db_store = Store(settings.resolved_database_path())
    db_store.initialize()
    chat_store = ChatStore(db_store)
    chat_store.initialize()

    ts = "2026-01-01T00:00:00+00:00"
    seed_cases = [
        ("conv-img-only", f"kg-image:{IMG_ID[:16]}…", "auto", f"[[kg-image:{IMG_ID}]]"),
        ("conv-img-text", f"kg-image:{IMG_ID[:16]}…", "auto", f"[[kg-image:{IMG_ID}]]\n求极坐标二重积分"),
        ("conv-file-only", "file:doc-1|操作系统讲义.p…", "auto", "[[file:doc-1|操作系统讲义.pdf]]"),
        ("conv-file-text", "file:doc-2|编译原理.pdf…", "auto", "[[file:doc-2|编译原理.pdf]]\n解释 LR 分析表"),
        ("conv-net-text", f"kg-netlist:{NET_ID[:14]}…", "auto", f"[[kg-netlist:{NET_ID}@1]]\n求戴维南等效电阻"),
        ("conv-user-kept", "kg-image:用户自己起的名字", "user", f"[[kg-image:{IMG_ID}]]"),
    ]
    with db_store.connection() as db:
        for cid, bad_title, source, content in seed_cases:
            db.execute(
                "INSERT INTO conversations(id, student_id, title, title_source, created_at, updated_at) "
                "VALUES (?, ?, ?, ?, ?, ?)",
                (cid, DEMO_STUDENT, bad_title, source, ts, ts),
            )
            db.execute(
                "INSERT INTO conversation_messages(id, conversation_id, seq, role, kind, content, status, meta_json, created_at, updated_at) "
                "VALUES (?, ?, 1, 'user', 'text', ?, 'complete', '{}', ?, ?)",
                (new_id("cmsg"), cid, content, ts, ts),
            )

    # 1. Startup repair via initialize()
    chat_store.initialize()
    by_id = {c.id: c for c in chat_store.list_conversations(DEMO_STUDENT)}
    assert by_id["conv-img-only"].title == "图片提问"
    assert by_id["conv-img-text"].title == "求极坐标二重积分"
    assert by_id["conv-file-only"].title == "操作系统讲义.pdf"
    assert by_id["conv-file-text"].title == "解释 LR 分析表"
    assert by_id["conv-net-text"].title == "求戴维南等效电阻"
    assert by_id["conv-user-kept"].title == "kg-image:用户自己起的名字"
    assert by_id["conv-img-only"].updated_at == ts

    # 2. Read-time repair when a legacy row appears after initialize()
    with db_store.connection() as db:
        db.execute(
            "INSERT INTO conversations(id, student_id, title, title_source, created_at, updated_at) "
            "VALUES ('conv-late-read', ?, 'file:doc-9|概率论复习.pdf', 'auto', ?, ?)",
            (DEMO_STUDENT, ts, ts),
        )
        db.execute(
            "INSERT INTO conversation_messages(id, conversation_id, seq, role, kind, content, status, meta_json, created_at, updated_at) "
            "VALUES (?, 'conv-late-read', 1, 'user', 'text', '[[file:doc-9|概率论复习.pdf]]', 'complete', '{}', ?, ?)",
            (new_id("cmsg"), ts, ts),
        )

    fetched = chat_store.conversation("conv-late-read", DEMO_STUDENT)
    assert fetched is not None and fetched.title == "概率论复习.pdf"
    listed = {c.id: c for c in chat_store.list_conversations(DEMO_STUDENT)}
    assert listed["conv-late-read"].title == "概率论复习.pdf"
