"""COG service restricted to short-lived, file-bound GeoPort asset URLs."""
import base64
import importlib.metadata
import json
import os
import re
import time
from urllib.parse import parse_qs, unquote, urlsplit

import rasterio
import uvicorn
from fastapi import FastAPI, HTTPException, Query, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from rio_tiler.io import Reader
from titiler.core.errors import DEFAULT_STATUS_CODES
from titiler.core.factory import TilerFactory, TMSFactory


class GeoPortReader(Reader):
    def __attrs_post_init__(self):
        if self.dataset is None:
            self.dataset = self._ctx_stack.enter_context(rasterio.open(self.input, driver="GTiff"))
        super().__attrs_post_init__()


def create_app(asset_origin=None):
    origin = urlsplit(asset_origin or os.environ.get("TITILER_ASSET_ORIGIN", "http://localhost:3001"))
    if origin.scheme not in ("http", "https") or not origin.netloc or origin.username or origin.password or origin.query or origin.fragment:
        raise ValueError("TITILER_ASSET_ORIGIN must be an HTTP(S) backend origin")
    base_path = origin.path.rstrip("/")
    service = FastAPI(title="GeoPort COG service")
    service.add_middleware(CORSMiddleware, allow_origins=["*"], allow_methods=["GET", "POST"], allow_headers=["*"])

    def managed_path(request: Request, url: str = Query(...)) -> str:
        denied = HTTPException(403, "Only authorized GeoPort raster assets are allowed")
        try:
            source = urlsplit(url)
            if (any(ord(character) < 33 for character in url) or
                    request.query_params.getlist("url") != [url] or
                    source.scheme != origin.scheme or source.netloc != origin.netloc or
                    source.username or source.password or source.fragment):
                raise denied
            decoded = unquote(source.path, errors="strict")
            if (not decoded.startswith(base_path + "/") or
                    any(character in decoded for character in ("\\", "\x00", "%", "?", "#"))):
                raise denied
            relative = decoded[len(base_path) + 1:]
            if (not relative.startswith(("uploads/", "data/")) or
                    any(part in ("", ".", "..") for part in relative.split("/")) or
                    not relative.lower().endswith((".tif", ".tiff"))):
                raise denied
            query = parse_qs(source.query, keep_blank_values=True, strict_parsing=True)
            if set(query) != {"assetToken"} or len(query["assetToken"]) != 1:
                raise denied
            token = query["assetToken"][0]
            if len(token) > 4096 or not re.fullmatch(r"[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}", token):
                raise denied
            encoded = token.split(".")[0]
            grant = json.loads(base64.urlsafe_b64decode(encoded + "=" * (-len(encoded) % 4)))
            expires = grant.get("expires")
            now = time.time() * 1000
            if (grant.get("path") != relative or type(expires) not in (int, float) or
                    not now < expires <= now + 300000):
                raise denied
            # The fixed backend verifies HMAC, account status and credential version.
            # TiTiler never receives the application's JWT signing secret.
            return url
        except (ValueError, TypeError, KeyError, AttributeError, UnicodeError):
            raise denied from None

    cog = TilerFactory(router_prefix="/cog", reader=GeoPortReader, path_dependency=managed_path, add_viewer=False,
                       environment_dependency=lambda: {"GDAL_DISABLE_READDIR_ON_OPEN": "EMPTY_DIR",
                                                       "GDAL_HTTP_TIMEOUT": "15"})
    service.include_router(cog.router, prefix="/cog")
    service.include_router(TMSFactory().router)

    async def raster_error(_request, _error):
        return JSONResponse({"detail": "Raster asset is unavailable"}, status_code=400)

    for error_type in DEFAULT_STATUS_CODES:
        service.add_exception_handler(error_type, raster_error)

    @service.middleware("http")
    async def private_response(request, call_next):
        response = await call_next(request)
        response.headers["Cache-Control"] = "private, no-store"
        return response

    @service.get("/healthz")
    def health():
        return {"versions": {"titiler": importlib.metadata.version("titiler.core"),
                             "rasterio": rasterio.__version__, "gdal": rasterio.__gdal_version__}}

    return service


app = create_app()

if __name__ == "__main__":
    uvicorn.run(
        app,
        host="0.0.0.0",
        port=8080,
        log_level="info",
        access_log=False,
    )
