"""Run the read-only Slurm collector on a controller or trusted login node."""

from __future__ import annotations

import argparse
import asyncio
import hmac
import ipaddress
import os
import tomllib
from contextlib import asynccontextmanager, suppress
from pathlib import Path

import uvicorn
from fastapi import FastAPI, Request, Response

from .source import SlurmSource, SourceConfig

TOKEN_ENV = "GPUMON_SLURM_SOURCE_TOKEN"


def create_app(source: SlurmSource, bearer: str | None = None) -> FastAPI:
    authorization = f"Bearer {bearer}".encode() if bearer else None

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        collector = asyncio.create_task(source.run())
        try:
            yield
        finally:
            collector.cancel()
            with suppress(asyncio.CancelledError):
                await collector

    app = FastAPI(lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)

    @app.get("/v1/snapshot", include_in_schema=False)
    async def get_snapshot(request: Request) -> Response:
        headers = {"Cache-Control": "no-store"}
        supplied = request.headers.get("authorization", "").encode()
        if authorization is not None and not hmac.compare_digest(supplied, authorization):
            return Response(status_code=401, headers={**headers, "WWW-Authenticate": "Bearer"})
        body = source.body
        if body is None:
            return Response('{"detail":"Slurm snapshot unavailable"}', status_code=503,
                            media_type="application/json", headers=headers)
        return Response(body, media_type="application/json", headers=headers)

    return app


def _is_loopback(host: str) -> bool:
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return False


def main(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, required=True, help="controller source TOML file")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=9896)
    parser.add_argument("--ssl-certfile", type=Path)
    parser.add_argument("--ssl-keyfile", type=Path)
    args = parser.parse_args(argv)
    bearer = os.environ.get(TOKEN_ENV) or None
    if args.host.lower() == "localhost":
        args.host = "127.0.0.1"
    loopback = _is_loopback(args.host)
    if bearer is None and not loopback:
        parser.error(f"set {TOKEN_ENV} to listen outside loopback")
    if bearer and (len(bearer) > 1024 or not all(33 <= ord(char) <= 126 for char in bearer)):
        parser.error(f"{TOKEN_ENV} must contain printable ASCII without spaces")
    if not 1 <= args.port <= 65535:
        parser.error("--port must be between 1 and 65535")
    if bool(args.ssl_certfile) != bool(args.ssl_keyfile):
        parser.error("provide both TLS files")
    if not loopback and not args.ssl_certfile:
        parser.error("provide --ssl-certfile and --ssl-keyfile to listen outside loopback")
    try:
        with args.config.open("rb") as file:
            config = SourceConfig.model_validate(tomllib.load(file))
    except (OSError, ValueError):
        parser.error("invalid or unreadable controller source configuration")
    app = create_app(SlurmSource(config), bearer)
    uvicorn.run(app, host=args.host, port=args.port, access_log=False, proxy_headers=False,
                ssl_certfile=os.fspath(args.ssl_certfile) if args.ssl_certfile else None,
                ssl_keyfile=os.fspath(args.ssl_keyfile) if args.ssl_keyfile else None)


if __name__ == "__main__":
    main()
