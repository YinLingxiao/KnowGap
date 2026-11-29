"""Isolated fixtures and the application model resolver for manual evaluations."""

import os
from collections.abc import Iterator
from contextlib import contextmanager
from unittest.mock import patch

import httpx
from fastapi import FastAPI
from pydantic import ValidationError

from app.agent_tools import problem_search
from app.agents.llm import ProviderError
from app.code_sandbox.router import ALLOW_REMOTE_ENV
from app.config import Settings
from app.demo.seed import CIRCUIT_MAIN, DS_MAIN, seed_store
from app.evals.cases import EvalCase
from app.models.model_library_schemas import ModelLibraryFile, make_model_key, parse_model_key
from app.services import search_settings
from app.services.model_library import ModelLibrary
from app.vision.settings import _VisionEnv

LIBRARY_ENV = "KNOWGAP_EVAL_MODEL_LIBRARY"
SPACE_MAIN = {"demo-ds": DS_MAIN, "demo-circuit": CIRCUIT_MAIN}
MATERIAL_SEEDS = {
    "demo-ds-queue": (
        "循环队列实验讲义.md",
        "# 循环队列实验\n\n采用预留一格的下标约定，front 指向队首，rear 指向下一写入位置。"
        "容量为 N-1，队满条件是 (rear + 1) % N == front。入队递增 rear，出队递增 front。"
        "若额外保存元素个数，则可以用满 N 格，两种约定的判满规则不能混用。\n",
    ),
    "demo-circuit-divider": (
        "分压实验记录.md",
        "# 分压实验\n\n电源 12 V，上臂 2 kΩ，下臂 4 kΩ。空载输出实测 8.0 V。"
        "接入 4 kΩ 负载后，下臂等效 2 kΩ，输出实测 6.0 V。"
        "记录尚未测量仪表输入电阻，不能由这两组数据推断仪表内阻。\n",
    ),
}


class ModelConfigError(ValueError):
    pass


@contextmanager
def isolated_environment() -> Iterator[None]:
    # App-owned tools can instantiate Settings again during a turn.
    with (patch.dict(Settings.model_config, {"env_file": None}),
          patch.dict(_VisionEnv.model_config, {"env_file": None}),
          patch.dict(os.environ, {ALLOW_REMOTE_ENV: "0"}),
          patch.object(problem_search, "_env", lambda name: os.environ.get(name, "").strip()),
          patch.object(search_settings, "_active", None)):
        yield


class InMemoryModelLibrary(ModelLibrary):
    def __init__(self, settings: Settings, data: ModelLibraryFile | None):
        self.initial_data = data
        super().__init__(settings)

    def _load_or_migrate(self) -> ModelLibraryFile:
        if self.initial_data is not None:
            return self.initial_data
        data = ModelLibraryFile()
        source = self._from_env()
        if source is not None:
            provider = self._provider_from_settings(source, data)
            provider.models[0].context_window = self.env.llm_context_window
            data.providers.append(provider)
            data.default_model = make_model_key(provider.id, source.llm_model)
        return data


def resolve_model(settings: Settings, key: str | None) -> tuple[Settings, tuple[str, ...]]:
    try:
        raw = os.environ.get(LIBRARY_ENV)
        data = ModelLibraryFile.model_validate_json(raw) if raw is not None else None
        library = InMemoryModelLibrary(settings, data)
        if key is not None:
            key = make_model_key(*parse_model_key(key))
            if library.effective_key(key) != key:
                raise ModelConfigError("指定的模型 key 不可用。请检查进程模型库的服务商、模型和启用状态。")
        selected = library.resolve(key)
    except ValidationError:
        raise ModelConfigError("进程模型库配置格式无效。") from None
    except ProviderError:
        raise ModelConfigError("未配置可用的评估模型。请设置进程 LLM_* 环境变量或进程模型库。") from None
    except ModelConfigError:
        raise
    except ValueError:
        raise ModelConfigError("模型 key 或环境模型配置无效。") from None
    if selected.llm_auth_mode != "api_key" or not selected.llm_configured:
        raise ModelConfigError("评估需要在进程环境中配置 API Key、模型和服务地址。")
    secrets = (tuple(provider.api_key.get_secret_value() for provider in data.providers) if data else ())
    return selected, (*secrets, selected.llm_api_key.get_secret_value())


async def prepare_case(app: FastAPI, client: httpx.AsyncClient, case: EvalCase) -> tuple[str, str]:
    store = app.state.chat_service.store
    student_id = app.state.profile.student_id()
    seed_store(store, student_id)

    conversation_id, subject_id = None, None
    if case.context.space:
        with store.connection() as db:
            main = db.execute(
                "SELECT id, subject_id FROM conversations WHERE student_id = ? AND client_request_id = ?",
                (student_id, SPACE_MAIN[case.context.space]),
            ).fetchone()
        if main is None:
            raise RuntimeError("演示空间主线未初始化")
        subject_id = main["subject_id"]
        if not case.context.space_chat:
            conversation_id = main["id"]
    if conversation_id is None:
        response = await client.post("/api/conversations", json={"subject_id": subject_id})
        response.raise_for_status()
        conversation_id = response.json()["id"]

    for index, turn in enumerate(case.context.history):
        user_id = store.add_user_message(conversation_id, turn.user, f"eval-history-{index:03}")
        reply_id = store.start_reply(conversation_id, user_id, [])
        store.finish_reply(reply_id, content=turn.assistant, status="complete")

    prompt = case.prompt
    if case.context.material:
        title, content = MATERIAL_SEEDS[case.context.material]
        material = app.state.materials.add(student_id, title, content.encode("utf-8"), subject_id)
        prompt += f"\n\n（引用资料：《{material.title}》，file_id={material.id}）"
    return conversation_id, prompt
