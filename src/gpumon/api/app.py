"""FastAPI 应用：挂载 /api 路由 + 把 web/ 作为静态站点 serve。

只监听 127.0.0.1（见 settings/web）。对外访问经 Caddy 反代；可仅为近期摘要配置匿名例外，其余路径使用 Basic Auth。
"""
from __future__ import annotations

import logging

from fastapi import FastAPI

from .. import __version__
from ..config import CODE_ROOT, ROOT
from . import diagnostics
from .frontend import FrontendFiles
from .routes import router
from ..modules import MODULES
from .public_summary import router as public_router, SummaryService

log = logging.getLogger(__name__)


def create_app(*, enable_docs: bool = False, enable_query_stats: bool = False) -> FastAPI:
    docs_url = "/docs" if enable_docs else None
    openapi_url = "/openapi.json" if enable_docs else None
    redoc_url = "/redoc" if enable_docs else None
    application = FastAPI(
        title="GPU 集群占用监控",
        version=__version__,
        docs_url=docs_url,
        redoc_url=redoc_url,
        openapi_url=openapi_url,
    )
    application.state.gpu_summary = SummaryService()
    application.include_router(public_router)
    application.include_router(router)
    if enable_query_stats:
        diagnostics.install(application)
    # 模块默认关闭：未在各自配置中明确启用时不注册它的任何路由（一律 404），启用后需重启 Web 生效。
    for module in MODULES:
        try:
            if module.enabled():
                application.include_router(module.router)
        except Exception:
            # 模块自己的问题不能让整个站点起不来。
            log.exception("Module %s could not be mounted; it stays off", module.__name__)

    # web/ 目录作为静态站点；html=True 让 / 返回 index.html。必须在 API 路由之后挂载。
    web_dir = CODE_ROOT / "web"
    if web_dir.exists():
        frontend = FrontendFiles(CODE_ROOT, ROOT / "frontend")
        application.add_api_route("/api/frontend-release", frontend.status, methods=["GET"])
        application.mount(
            "/", frontend, name="static"
        )
    return application


# 模块级 app 保持安全默认，供测试和通用 ASGI 导入；CLI 会按 settings 创建实例。
app = create_app()
