import importlib.metadata
import base64
import hashlib
import hmac
import json
import sys
import tempfile
import threading
import time
import unittest
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

import numpy as np
import rasterio
from fastapi.testclient import TestClient
from rasterio.transform import from_origin

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from titiler_server import app, create_app


class TiTilerRuntimeTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.directory = tempfile.TemporaryDirectory(prefix="geoport-titiler-")
        source = Path(cls.directory.name) / 'uploads/test_cog.tif'
        source.parent.mkdir()
        pixels = np.full((3, 256, 256), 100, dtype='uint8')
        pixels[1] = 180
        with rasterio.open(source, 'w', driver='COG', width=256, height=256,
                           count=3, dtype='uint8', crs='EPSG:4326',
                           transform=from_origin(121, 25, 0.004, 0.004)) as dataset:
            dataset.write(pixels)
        cls.requests = []

        class Assets(SimpleHTTPRequestHandler):
            def authorized(self):
                cls.requests.append(self.path)
                token = parse_qs(urlsplit(self.path).query).get('assetToken', [''])[0]
                try:
                    payload, signature = token.split('.')
                    expected = cls.signature(payload)
                    grant = json.loads(base64.urlsafe_b64decode(payload + '=' * (-len(payload) % 4)))
                    return (hmac.compare_digest(signature, expected) and grant['path'] == 'uploads/test_cog.tif'
                            and grant['expires'] > time.time() * 1000)
                except (ValueError, KeyError):
                    return False

            def do_HEAD(self):
                if not self.authorized():
                    self.send_error(403)
                    return
                super().do_HEAD()

            def do_GET(self):
                if not self.authorized():
                    self.send_error(403)
                    return
                super().do_GET()

            def log_message(self, *_args):
                pass

        cls.server = ThreadingHTTPServer(('127.0.0.1', 0), partial(Assets, directory=cls.directory.name))
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()
        cls.origin = f'http://127.0.0.1:{cls.server.server_port}'
        cls.service = create_app(cls.origin)

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()
        cls.thread.join()
        cls.directory.cleanup()

    @staticmethod
    def signature(payload):
        digest = hmac.new(b'isolated-test-secret', f'geoport-asset-v1:{payload}'.encode(), hashlib.sha256).digest()
        return base64.urlsafe_b64encode(digest).decode().rstrip('=')

    @classmethod
    def asset_url(cls, path='uploads/test_cog.tif', expires=None, signature=None):
        payload = base64.urlsafe_b64encode(json.dumps({'path': path, 'expires': expires or time.time() * 1000 + 240000}).encode()).decode().rstrip('=')
        return f'{cls.origin}/{path}?assetToken={payload}.{signature or cls.signature(payload)}'

    def test_untrusted_sources_are_rejected_before_io(self):
        with TestClient(app) as client:
            for source in ['/tmp/private.tif', 'file:///tmp/private.tif',
                           'http://127.0.0.1:9/private.tif', 'https://example.invalid/a.tif',
                           '/vsicurl/http://127.0.0.1:9/private.tif']:
                with self.subTest(source=source):
                    response = client.get('/cog/bounds', params={'url': source})
                    self.assertEqual(response.status_code, 403)

    def test_installed_dependencies_match_the_lock(self):
        requirements = Path(__file__).resolve().parents[1] / "requirements-titiler.txt"
        for line in requirements.read_text().splitlines():
            if not line or line.startswith("#"):
                continue
            name, version = line.split("==")
            with self.subTest(package=name):
                self.assertEqual(importlib.metadata.version(name), version)

    def test_health_bounds_and_nonblank_png_tiles(self):
        source = self.asset_url()
        with TestClient(self.service) as client:
                health = client.get("/healthz")
                self.assertEqual(health.status_code, 200)
                self.assertEqual(health.json()["versions"]["titiler"], "0.24.2")
                bounds = client.get("/cog/bounds", params={"url": source})
                self.assertEqual(bounds.status_code, 200)
                self.assertAlmostEqual(bounds.json()["bounds"][0], 121)
                tile = client.get("/cog/tiles/WebMercatorQuad/8/214/109.png",
                                  params={"url": source})
                self.assertEqual(tile.status_code, 200)
                self.assertTrue(tile.content.startswith(b"\x89PNG\r\n\x1a\n"))
                with rasterio.MemoryFile(tile.content) as image:
                    with image.open() as dataset:
                        self.assertEqual((dataset.width, dataset.height), (256, 256))
                        self.assertTrue(np.any(dataset.read()[:3] > 0))

    def test_invalid_grants_and_paths_never_contact_backend(self):
        urls = [f'{self.origin}/uploads/test_cog.tif',
                self.asset_url(expires=time.time() * 1000 - 1000),
                self.asset_url(expires=time.time() * 1000 + 600000),
                self.asset_url(path='uploads/../private.tif'),
                self.asset_url(path='uploads/%252e%252e/private.tif'),
                self.asset_url(path='uploads/test.json'),
                self.asset_url() + '&assetToken=duplicate',
                self.asset_url().replace('uploads/test_cog.tif?', 'data/other.tif?')]
        before = len(self.requests)
        with TestClient(self.service) as client:
            for url in urls:
                self.assertEqual(client.get('/cog/bounds', params={'url': url}).status_code, 403)
            url = self.asset_url()
            self.assertEqual(client.get('/cog/bounds', params=[('url', url), ('url', url)]).status_code, 403)
        self.assertEqual(len(self.requests), before)

    def test_forged_signature_is_denied_by_backend_without_leaking_url(self):
        with TestClient(self.service) as client:
            result = client.get('/cog/bounds', params={'url': self.asset_url(signature='A' * 43)})
            self.assertEqual(result.status_code, 400)
            self.assertNotIn('assetToken', result.text)
            self.assertEqual(result.headers['cache-control'], 'private, no-store')

    def test_alternate_source_routers_are_not_exposed(self):
        with TestClient(self.service) as client:
            for route in ['/stac/bounds', '/mosaicjson/bounds']:
                self.assertEqual(client.get(route, params={'url': '/tmp/private.tif'}).status_code, 404)

    def test_authorized_tiff_name_cannot_hide_a_vrt(self):
        source = Path(self.directory.name) / 'uploads/test_cog.tif'
        original = source.read_bytes()
        try:
            source.write_text('<VRTDataset rasterXSize="2" rasterYSize="2"><SRS>EPSG:4326</SRS>'
                              '<GeoTransform>121,0.004,0,25,0,-0.004</GeoTransform>'
                              '<VRTRasterBand dataType="Byte" band="1"/></VRTDataset>')
            with TestClient(self.service) as client:
                self.assertEqual(client.get('/cog/bounds', params={'url': self.asset_url()}).status_code, 400)
        finally:
            source.write_bytes(original)


if __name__ == "__main__":
    unittest.main()
