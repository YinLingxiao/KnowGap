import argparse
import logging
import os
from logging.handlers import RotatingFileHandler
from pathlib import Path

import uvicorn
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from starlette.exceptions import HTTPException

from app.config import Settings
from app.main import create_app


class ExportStaticFiles(StaticFiles):
    """托管 Next.js `output: "export"` 的产物。

    导出结果是 `quick.html` 而不是 `quick/index.html`，而 `StaticFiles(html=True)`
    只会补目录下的 index.html，`/quick` 这类无扩展名路由会直接 404。
    桌面壳请求的是 `/quick.html`，但浏览器里访问 `/quick`、或以后新增导出路由时
    仍需要一个回退，所以这里把无扩展名路径映射到同名 `.html` 文件。
    """

    def file_response(self, full_path, stat_result, scope, status_code=200):
        if Path(full_path).suffix == ".html":
            # Entry pages refer to one export's hashed assets. Always serve the installed page.
            return FileResponse(full_path, stat_result=stat_result, status_code=status_code,
                                headers={"Cache-Control": "no-store"})
        response = super().file_response(full_path, stat_result, scope, status_code)
        # Unhashed public assets (e.g. /brand/*.svg) share URLs across upgrades on the reused local port.
        # Force revalidation so Chromium does not keep stale assets via heuristic Last-Modified caching.
        if "/_next/static/" not in str(full_path).replace("\\", "/"):
            response.headers["Cache-Control"] = "no-cache"
        # Windows can register .mjs as text/plain, which browsers refuse to execute.
        media_type = {".js": "text/javascript; charset=utf-8",
                      ".mjs": "text/javascript; charset=utf-8", ".wasm": "application/wasm"}.get(
                          Path(full_path).suffix.lower())
        if media_type and response.status_code != 304:
            response.headers["Content-Type"] = media_type
        return response

    async def get_response(self, path, scope):
        try:
            response = await super().get_response(path, scope)
        except HTTPException as exc:
            # Depending on 404.html, StaticFiles can either raise or return a 404.
            candidate = f"{path.rstrip('/')}.html"
            if exc.status_code == 404 and path and not Path(path).suffix and (Path(self.directory) / candidate).is_file():
                return await super().get_response(candidate, scope)
            raise
        if response.status_code != 404 or not path or Path(path).suffix:
            return response
        candidate = f"{path.rstrip('/')}.html"
        if (Path(self.directory) / candidate).is_file():
            return await super().get_response(candidate, scope)
        return response


def configure_logging(directory: Path) -> None:
    directory.mkdir(parents=True, exist_ok=True)
    handler = RotatingFileHandler(directory / "backend.log", maxBytes=2_000_000,
                                  backupCount=3, encoding="utf-8")
    handler.setFormatter(logging.Formatter("%(asctime)s %(levelname)s %(name)s: %(message)s"))
    logging.basicConfig(level=logging.INFO, handlers=[handler], force=True)
    for name in ("uvicorn", "uvicorn.error", "uvicorn.access"):
        log = logging.getLogger(name)
        log.handlers.clear()
        log.propagate = True


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, default=8000)
    parser.add_argument("--static", default="")
    args = parser.parse_args()
    data = os.environ.get("KNOWGAP_DATA_DIR", "").strip()
    user_env = Path(data) / ".env" if data else None
    settings = Settings(_env_file=user_env) if user_env and user_env.is_file() else Settings()
    if data:
        settings = settings.model_copy(update={"database_path": Path(data) / "knowgap.sqlite3"})
    configure_logging(settings.resolved_database_path().parent / "logs")
    logging.getLogger("knowgap.desktop").info(
        "启动：端口=%s 数据目录=%s 静态资源=%s", args.port, data or "<默认>", args.static or "<无>"
    )
    app = create_app(settings)
    static = Path(args.static) if args.static else None
    if static and static.is_dir():
        app.mount("/", ExportStaticFiles(directory=static, html=True), name="frontend")
    uvicorn.run(app, host="127.0.0.1", port=args.port, log_level="info", log_config=None)


if __name__ == "__main__":
    main()
