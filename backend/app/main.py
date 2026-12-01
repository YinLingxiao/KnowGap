"""Aporia local-demo API. Run with uvicorn app.main:app --reload."""

import asyncio
import logging
import sqlite3
from contextlib import asynccontextmanager
from urllib.parse import urlsplit

from fastapi import FastAPI, HTTPException, Request, Response
from fastapi.exceptions import RequestValidationError
from fastapi.exception_handlers import request_validation_exception_handler
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from starlette.concurrency import run_in_threadpool

from app.agents.llm import shared_ssl_context, ChatCompletionsChat, ChatCompletionsTutor, ChatModel, ProviderError
from app.config import Settings
from app.memory.store import StateConflict, Store
from app.models.schemas import Problem
from app.services.problems import PROBLEMS
from app.services.ai_settings import AISettings
from app.services.chatgpt_auth import ChatGPTAuth
from app.services.search_settings import SearchSettings
from app.services.materials import MaterialStore
from app.api.materials import material_router
from app.api.validation import validation_detail
from app.auth.deps import reset_student, set_student
from app.services.file_store import FileStore
from app.profile.router import profile_router
from app.profile.store import ProfileStore
from app.chat.router import chat_router
from app.chat.subjects import subject_router
from app.chat.service import ChatService
from app.chat.store import ChatStore
from app.agenda.router import agenda_router
from app.code_sandbox.router import sandbox_router
from app.demo.router import demo_router
from app.vision.router import vision_router
from app.vision.settings import ServiceModels
from app.vision.store import VisionStore

logger = logging.getLogger(__name__)


def _local_page(origin: str) -> bool:
    host = urlsplit(origin).hostname
    return host in {"127.0.0.1", "localhost", "::1"}


def create_app(settings: Settings | None = None, chat_model: ChatModel | None = None, *,
               search_provider: str | None = None) -> FastAPI:
    settings = settings or Settings()
    store = Store(settings.resolved_database_path())
    library = MaterialStore(store)
    file_store = FileStore(store)
    library.originals = file_store
    ai_settings = AISettings(settings)
    chatgpt_auth = ChatGPTAuth(settings)
    ai_settings.chatgpt = chatgpt_auth
    ai_settings.library.chatgpt = chatgpt_auth
    model = ChatCompletionsTutor(ai_settings.current, chatgpt_auth=chatgpt_auth)
    search_settings = SearchSettings(settings, only=search_provider, model_library=ai_settings.library)
    chat = chat_model if chat_model is not None else ChatCompletionsChat(
        ai_settings.current, chatgpt_auth=chatgpt_auth)
    model_library = None if chat_model is not None else ai_settings.library
    chat_store = ChatStore(store)
    chat_service = ChatService(
        chat_store, lambda: chat, library, ai_settings,
        model_library=model_library, chatgpt_auth=chatgpt_auth, search_settings=search_settings,
    )
    chat_service.files = file_store
    profile_store = ProfileStore(store)

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        store.initialize()
        library.initialize()
        file_store.initialize()
        chat_store.initialize()
        profile_store.ensure()
        library.migrate_legacy_owner(profile_store.student_id())
        await run_in_threadpool(shared_ssl_context)
        chat_service.recover()
        milestone_watch = asyncio.create_task(chat_service.daily.watch_milestones())
        try:
            yield
        finally:
            milestone_watch.cancel()
            await asyncio.gather(milestone_watch, return_exceptions=True)
            await chat_service.close()
            chatgpt_auth.close()

    app = FastAPI(title="Aporia API", version="0.2.0", lifespan=lifespan)
    app.state.store = store
    app.state.tutor = model
    app.state.materials = library
    app.state.chat_service = chat_service
    app.state.profile = profile_store
    vision_store = VisionStore.for_app(settings)
    service_models = ServiceModels(ai_settings, library=ai_settings.library)
    app.state.vision_store = vision_store
    app.state.service_models = service_models
    # 对话里发图片时，先走视觉模型转写 / 判错，再交给对话模型
    chat_service.vision = (vision_store, service_models)

    async def read_scanned_pdf(data: bytes):
        from app.services.pdf_ocr import ocr_pdf
        return await ocr_pdf(data, service_models)
    library.ocr = read_scanned_pdf

    async def read_slide_pictures(kind: str, data: bytes, reading):
        from app.services.slide_images import add_picture_text
        return await add_picture_text(kind, data, reading, service_models)
    library.slide_ocr = read_slide_pictures
    app.include_router(material_router(library, lambda subject_id, student_id: chat_store.subject(subject_id, student_id) is not None))
    app.include_router(chat_router(chat_store, chat_service, get_display_name=lambda: profile_store.get()["display_name"],
                                   sandbox_origins=settings.cors_origins))
    from app.chat.attachments import attachment_router; app.include_router(attachment_router(chat_store, library))
    from app.chat.files_router import files_router; app.include_router(files_router(file_store))
    from app.chat.plan_router import plan_router; app.include_router(plan_router(chat_store))
    from app.chat.quizzes import quiz_router; app.include_router(quiz_router(chat_store, chat_service))
    from app.chat.playgrounds import playground_router; app.include_router(playground_router(chat_store))
    app.include_router(agenda_router(chat_store, chat))
    app.include_router(subject_router(chat_store, chat_service, library=library))
    app.include_router(profile_router(profile_store, chat_store, chat_service.write_curated))
    app.include_router(sandbox_router(allowed_origins=settings.cors_origins))
    app.include_router(vision_router(vision_store, service_models, cors_origins=settings.cors_origins))
    app.include_router(demo_router(chat_store))

    # 纯 ASGI 中间件（不用 @app.middleware("http")）：BaseHTTPMiddleware 会包一层 receive，
    # 接口里就检测不到客户端断开，取消上传时后端会继续解析并存下资料
    class BindStudent:
        def __init__(self, inner):
            self.inner = inner

        async def __call__(self, scope, receive, send):
            if scope["type"] != "http":
                await self.inner(scope, receive, send)
                return
            token = set_student(profile_store.student_id())
            try:
                await self.inner(scope, receive, send)
            finally:
                reset_student(token)

    app.add_middleware(BindStudent)

    app.add_middleware(
        CORSMiddleware, allow_origins=settings.cors_origins,
        allow_credentials=False, allow_methods=["GET", "POST", "PUT", "PATCH", "DELETE"],
        allow_headers=["Content-Type", "Authorization"],
    )

    @app.exception_handler(ProviderError)
    async def provider_error(request: Request, exc: ProviderError):
        return JSONResponse(status_code=exc.status_code, content={"detail": exc.detail})

    @app.exception_handler(RequestValidationError)
    async def validation_error(request: Request, exc: RequestValidationError):
        if request.url.path.startswith("/api/models"):
            return JSONResponse(status_code=422, content={"detail": "模型库请求格式无效。"})
        if request.url.path in {"/api/ai/config", "/api/ai/test"}:
            # FastAPI's default validation details include the rejected input, possibly a key.
            return JSONResponse(status_code=422, content={"detail": "AI 配置请求格式无效，请提交 JSON 对象。"})
        if request.url.path in {"/api/search/config", "/api/search/test"}:
            return JSONResponse(status_code=422, content={"detail": "搜索配置请求格式无效，请提交 JSON 对象。"})
        if (request.url.path == "/api/materials/search"
                or request.url.path == "/api/subjects"
                or request.url.path.startswith(("/api/subjects/", "/api/agenda/"))):
            return JSONResponse(status_code=422, content={"detail": validation_detail(exc)})
        return await request_validation_exception_handler(request, exc)

    @app.exception_handler(StateConflict)
    async def conflict_error(request: Request, exc: StateConflict):
        return JSONResponse(status_code=409, content={"detail": str(exc)})

    @app.exception_handler(sqlite3.Error)
    async def storage_error(request: Request, exc: sqlite3.Error):
        logger.error("SQLite request failed (%s)", type(exc).__name__)
        return JSONResponse(status_code=503, content={"detail": "学习记录暂时无法保存或读取，请稍后重试。"})

    @app.get("/health")
    def health() -> dict[str, str]:
        return {"status": "ok"}

    def require_local_configuration(request: Request):
        # Configuration is a local-demo facility, not an unauthenticated deployment API.
        if not request.client or request.client.host not in {"127.0.0.1", "::1", "testclient"}:
            raise HTTPException(403, "AI 配置仅允许从本机访问。")
        origin = request.headers.get("origin")
        if origin and not _local_page(origin) and origin not in settings.cors_origins:
            raise HTTPException(403, "此页面无权访问 AI 配置。")

    from app.api.chatgpt import chatgpt_router
    from app.api.models import models_router
    app.state.model_library = ai_settings.library
    app.include_router(chatgpt_router(chatgpt_auth, ai_settings, require_local_configuration))
    app.include_router(models_router(ai_settings.library, require_local_configuration, chatgpt_auth))
    from app.api.search_settings import search_settings_router
    app.include_router(search_settings_router(search_settings, settings, require_local_configuration))

    @app.get("/api/ai/config")
    def get_ai_config(request: Request, response: Response):
        require_local_configuration(request)
        response.headers["Cache-Control"] = "no-store"
        return ai_settings.status()

    @app.put("/api/ai/config")
    def save_ai_config(request: Request, body: dict):
        require_local_configuration(request)
        status = ai_settings.save(body)
        model.settings = ai_settings.current
        if chat_model is None:
            chat.settings = ai_settings.current
        return status

    @app.get("/api/agent/settings")
    def get_agent_settings(request: Request):
        require_local_configuration(request)
        return ai_settings.agent_config()

    @app.put("/api/agent/settings")
    def save_agent_settings(request: Request, body: dict):
        require_local_configuration(request)
        return ai_settings.save_agent(body)

    @app.post("/api/ai/test")
    async def test_ai_config(request: Request, body: dict | None = None):
        require_local_configuration(request)
        candidate = ai_settings.candidate(body) if body is not None else ai_settings.current
        # Exercise the actual structured tutor output, without saving a session or memory.
        await ChatCompletionsTutor(candidate, chatgpt_auth=chatgpt_auth).generate({
            "phase": "initial", "current_answer": "栈遵循后进先出。",
            "problem": {"prompt": "说明栈的出入顺序。"},
            "reference": {"explanation": "栈遵循后进先出。"},
            "history": [], "memories": [],
        })
        return {"status": "ok", "model": candidate.llm_model, "structured_output": True}

    @app.get("/api/problems", response_model=list[Problem])
    def problems():
        return list(PROBLEMS.values())

    return app


def __getattr__(name: str):
    if name == "app":
        # Importing the factory alone must not load the desktop app's local configuration.
        app = create_app()
        globals()["app"] = app
        return app
    raise AttributeError(name)
