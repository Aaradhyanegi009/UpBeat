import asyncio
import os
import tempfile
import threading
import time
import types
import unittest
import warnings
from unittest.mock import MagicMock, patch
from fastapi.testclient import TestClient

import backend.main as main_mod
import backend.routers.offline as offline_mod
from backend.yt.innertube_client import _STREAM_CACHE


class _FakeUpstreamResponse:
    def __init__(self, status_code: int, chunks=None, headers=None):
        self.status_code = status_code
        self._chunks = chunks or []
        self.headers = headers or {}
        self.closed = False

    def iter_content(self, chunk_size=65536):
        for c in self._chunks:
            yield c

    def close(self):
        self.closed = True


class TestStreamingAndOffline(unittest.TestCase):
    def setUp(self):
        self.tmpdir = tempfile.TemporaryDirectory()
        self.orig_downloads_dir = offline_mod.DOWNLOADS_DIR
        self.orig_meta_file = offline_mod.DOWNLOADS_META_FILE
        offline_mod.DOWNLOADS_DIR = self.tmpdir.name
        offline_mod.DOWNLOADS_META_FILE = os.path.join(self.tmpdir.name, "downloads.json")
        offline_mod._PARTIAL_WINDOW_CACHE.clear()
        _STREAM_CACHE.clear()
        self.client = TestClient(main_mod.app)

    def tearDown(self):
        offline_mod.DOWNLOADS_DIR = self.orig_downloads_dir
        offline_mod.DOWNLOADS_META_FILE = self.orig_meta_file
        offline_mod._PARTIAL_WINDOW_CACHE.clear()
        _STREAM_CACHE.clear()
        self.tmpdir.cleanup()

    def test_openapi_emits_zero_duplicate_operation_id_warnings(self):
        main_mod.app.openapi_schema = None
        with warnings.catch_warnings(record=True) as caught:
            warnings.simplefilter("always")
            main_mod.app.openapi()
        dup_warnings = [w for w in caught if "Duplicate Operation ID" in str(w.message)]
        self.assertEqual(dup_warnings, [])

    def test_strict_video_id_blocks_path_traversal_and_invalid_ids(self):
        with self.assertRaises(Exception) as ctx:
            offline_mod._sanitize_video_id("..")
        self.assertEqual(ctx.exception.status_code, 400)

        bad_ids = ["%2e%2e", "..foo", "short", "waytoolong1234", "bad.id!1234", "abc$def_123"]
        for bad in bad_ids:
            with self.subTest(bad=bad):
                self.assertEqual(self.client.get(f"/api/audio/{bad}").status_code, 400)
                self.assertEqual(self.client.get(f"/api/audio?id={bad}").status_code, 400)
                self.assertEqual(self.client.get(f"/api/download/{bad}").status_code, 400)
                self.assertEqual(self.client.delete(f"/api/offline/tracks/{bad}").status_code, 400)
                self.assertEqual(self.client.get(f"/api/audio-info/{bad}").status_code, 400)
                self.assertEqual(self.client.get(f"/api/audio-info?id={bad}").status_code, 400)
        self.assertEqual(self.client.get("/api/audio?id=..").status_code, 400)

    def test_content_disposition_strips_crlf_and_control_chars(self):
        header = offline_mod._make_content_disposition("Track\r\nX-Injected: evil\x00Name.m4a")
        self.assertNotIn("\r", header)
        self.assertNotIn("\n", header)
        self.assertNotIn("\x00", header)
        self.assertNotIn("%0D", header)
        self.assertNotIn("%0A", header)
        self.assertIn('filename="TrackX-Injected evilName.m4a"', header)

    def test_parse_byte_range_validation_and_416_bounds(self):
        self.assertEqual(offline_mod._parse_byte_range(None, 1000), (0, 999, False))
        self.assertEqual(offline_mod._parse_byte_range("bytes=0-99", 1000), (0, 99, True))
        self.assertEqual(offline_mod._parse_byte_range("bytes=500-", 1000), (500, 999, True))
        self.assertEqual(offline_mod._parse_byte_range("bytes=-200", 1000), (800, 999, True))
        self.assertEqual(offline_mod._parse_byte_range("bytes=900-5000", 1000), (900, 999, True))

        for bad_hdr in ("items=0-10", "bytes=abc-def", "bytes=-0", "bytes=500-200", "bytes=1000-1005", "bytes=-"):
            with self.subTest(bad_hdr=bad_hdr):
                with self.assertRaises(ValueError):
                    offline_mod._parse_byte_range(bad_hdr, 1000)

    def test_local_cached_audio_200_vs_206_head_and_416(self):
        vid = "dQw4w9WgXcQ"
        payload = b"A" * 60000
        local_path = os.path.join(self.tmpdir.name, f"{vid}.m4a")
        with open(local_path, "wb") as f:
            f.write(payload)

        r_full = self.client.get(f"/api/audio/{vid}")
        self.assertEqual(r_full.status_code, 200)
        self.assertIsNone(r_full.headers.get("content-range"))
        self.assertEqual(r_full.headers.get("content-length"), str(len(payload)))
        self.assertEqual(len(r_full.content), len(payload))

        r_query = self.client.get(f"/api/audio?id={vid}")
        self.assertEqual(r_query.status_code, 200)
        self.assertEqual(len(r_query.content), len(payload))

        r_head = self.client.head(f"/api/audio/{vid}")
        self.assertEqual(r_head.status_code, 200)
        self.assertIsNone(r_head.headers.get("content-range"))
        self.assertEqual(r_head.headers.get("content-length"), str(len(payload)))
        self.assertEqual(r_head.content, b"")

        r_partial = self.client.get(f"/api/audio/{vid}", headers={"Range": "bytes=10-109"})
        self.assertEqual(r_partial.status_code, 206)
        self.assertEqual(r_partial.headers.get("content-range"), f"bytes 10-109/{len(payload)}")
        self.assertEqual(r_partial.headers.get("content-length"), "100")
        self.assertEqual(r_partial.content, b"A" * 100)

        r_416 = self.client.get(f"/api/audio/{vid}", headers={"Range": "bytes=99999-100010"})
        self.assertEqual(r_416.status_code, 416)
        self.assertEqual(r_416.headers.get("content-range"), f"bytes */{len(payload)}")

        r_bad_416 = self.client.get(f"/api/audio/{vid}", headers={"Range": "bytes=xyz-123"})
        self.assertEqual(r_bad_416.status_code, 416)

    def test_upstream_stream_single_lookup_200_vs_206_and_403_cache_invalidation(self):
        vid = "34Na4j8AVgA"
        stream_info = {
            "url": "https://redirector.googlevideo.com/videoplayback?expire=9999999999",
            "mime": "audio/mp4",
            "clen": 100,
            "ua": "IOS-UA",
            "duration": 230,
        }
        _STREAM_CACHE[vid] = dict(stream_info)

        calls = []

        def fake_get(url, headers=None, stream=True, timeout=15):
            calls.append((url, headers))
            if url.endswith("expired"):
                return _FakeUpstreamResponse(403)
            return _FakeUpstreamResponse(206, chunks=[b"Z" * 100], headers={"Content-Range": "bytes 0-99/100"})

        with patch.object(main_mod, "get_audio_stream_url", return_value=stream_info) as mock_lookup, patch.object(
            offline_mod._STREAM_HTTP_SESSION, "get", side_effect=fake_get
        ):
            r_no_range = self.client.get(f"/api/audio/{vid}")
            self.assertEqual(r_no_range.status_code, 200)
            self.assertIsNone(r_no_range.headers.get("content-range"))
            self.assertEqual(r_no_range.headers.get("x-track-duration"), "230")
            self.assertEqual(r_no_range.content, b"Z" * 100)
            # Only 1 lookup (previously called twice!)
            self.assertEqual(mock_lookup.call_count, 1)

        # Now test 403 invalidation & retry on chunk 0
        expired_info = dict(stream_info, url="https://redirector.googlevideo.com/expired")
        fresh_info = dict(stream_info, url="https://redirector.googlevideo.com/fresh")
        _STREAM_CACHE[vid] = dict(expired_info)

        with patch.object(
            main_mod, "get_audio_stream_url", side_effect=[expired_info, fresh_info]
        ), patch.object(offline_mod._STREAM_HTTP_SESSION, "get", side_effect=fake_get):
            r_retry = self.client.get(f"/api/audio/{vid}", headers={"Range": "bytes=0-99"})
            self.assertEqual(r_retry.status_code, 206)
            self.assertEqual(r_retry.content, b"Z" * 100)
            self.assertNotIn(vid, _STREAM_CACHE)

    def test_upstream_stream_refreshes_on_midstream_403_after_first_chunk(self):
        vid = "MpYy6wwqxoo"
        chunk_sz = offline_mod._STREAM_CHUNK_BYTES
        chunk_1 = b"A" * chunk_sz
        chunk_2 = b"B" * 250
        total_len = chunk_sz + len(chunk_2)

        initial_info = {
            "url": "https://redirector.googlevideo.com/chunked-throttled",
            "mime": "audio/mp4",
            "clen": total_len,
            "ua": "ANDROID-UA",
            "duration": 330,
        }
        refreshed_info = dict(initial_info, url="https://redirector.googlevideo.com/chunked-fresh")
        _STREAM_CACHE[vid] = dict(initial_info)

        def fake_get(url, headers=None, stream=True, timeout=15):
            rng = (headers or {}).get("Range", "")
            if rng == f"bytes=0-{chunk_sz - 1}":
                return _FakeUpstreamResponse(206, chunks=[chunk_1])
            if url.endswith("throttled"):
                return _FakeUpstreamResponse(403)
            return _FakeUpstreamResponse(206, chunks=[chunk_2])

        with patch.object(
            main_mod, "get_audio_stream_url", side_effect=[initial_info, refreshed_info]
        ) as mock_lookup, patch.object(
            offline_mod._STREAM_HTTP_SESSION, "get", side_effect=fake_get
        ):
            r = self.client.get(f"/api/audio/{vid}", headers={"Range": "bytes=0-"})
            self.assertEqual(r.status_code, 206)
            self.assertEqual(len(r.content), total_len)
            self.assertEqual(r.content, chunk_1 + chunk_2)
            self.assertEqual(mock_lookup.call_count, 2)

    def test_download_never_promotes_truncated_or_failed_partial_file(self):
        vid = "BddP6PYo2gs"
        chunk_1 = b"B" * offline_mod._STREAM_CHUNK_BYTES
        total_len = offline_mod._STREAM_CHUNK_BYTES + 500
        stream_info = {
            "url": "https://redirector.googlevideo.com/dl",
            "mime": "audio/mp4",
            "clen": total_len,
            "ua": "IOS-UA",
            "title": "Kesariya",
            "uploader": "Arijit Singh",
            "duration": 268,
        }

        # Chunk 1 succeeds with 206, chunk 2 fails with 403
        responses = [
            _FakeUpstreamResponse(206, chunks=[chunk_1]),
            _FakeUpstreamResponse(403),
        ]
        with patch.object(main_mod, "get_audio_stream_url", return_value=stream_info), patch.object(
            offline_mod._STREAM_HTTP_SESSION, "get", side_effect=responses
        ):
            r = self.client.get(f"/api/download/{vid}?title=Kesariya&artist=Arijit+Singh")
            self.assertEqual(r.status_code, 200)
            # Only chunk 1 was streamed before upstream broke
            self.assertEqual(len(r.content), len(chunk_1))

        # Critical assertion: truncated .part file MUST NOT be promoted or saved in downloads.json
        local_path = os.path.join(self.tmpdir.name, f"{vid}.m4a")
        self.assertFalse(os.path.exists(local_path))
        self.assertEqual(offline_mod._load_downloads_meta(), [])
        leftovers = [f for f in os.listdir(self.tmpdir.name) if ".part_" in f]
        self.assertEqual(leftovers, [])

    def test_download_complete_persists_meta_and_supports_list_and_delete(self):
        vid = "BddP6PYo2gs"
        body = b"C" * 60000
        stream_info = {
            "url": "https://redirector.googlevideo.com/dl-ok",
            "mime": "audio/mp4",
            "clen": len(body),
            "ua": "IOS-UA",
            "title": "Kesariya",
            "uploader": "Arijit Singh",
            "duration": 268,
        }
        with patch.object(main_mod, "get_audio_stream_url", return_value=stream_info), patch.object(
            offline_mod._STREAM_HTTP_SESSION,
            "get",
            return_value=_FakeUpstreamResponse(206, chunks=[body]),
        ):
            r = self.client.get(f"/api/download/{vid}?title=Kesariya&artist=Arijit+Singh")
            self.assertEqual(r.status_code, 200)
            self.assertEqual(len(r.content), len(body))

        local_path = os.path.join(self.tmpdir.name, f"{vid}.m4a")
        self.assertTrue(os.path.exists(local_path))
        listed = self.client.get("/api/offline/tracks").json()["tracks"]
        self.assertEqual(len(listed), 1)
        self.assertEqual(listed[0]["video_id"], vid)

        del_res = self.client.delete(f"/api/offline/tracks/{vid}")
        self.assertEqual(del_res.status_code, 200)
        self.assertFalse(os.path.exists(local_path))
        self.assertEqual(self.client.get("/api/offline/tracks").json()["tracks"], [])

    def test_small_range_requests_coalesce_into_single_aligned_upstream_window(self):
        vid = "vLTajJOv-s4"
        chunk_sz = offline_mod._STREAM_CHUNK_BYTES
        full_payload = bytes([i % 251 for i in range(chunk_sz + 131072)])
        stream_info = {
            "url": "https://redirector.googlevideo.com/windowed-test",
            "mime": "audio/mp4",
            "clen": len(full_payload),
            "ua": "TEST-UA",
            "duration": 230,
        }
        _STREAM_CACHE[vid] = dict(stream_info)
        upstream_ranges = []

        def fake_get(url, headers=None, stream=True, timeout=15):
            rng = (headers or {}).get("Range", "")
            upstream_ranges.append(rng)
            bounds = rng.replace("bytes=", "").split("-")
            s = int(bounds[0])
            e = min(int(bounds[1]), len(full_payload) - 1)
            return _FakeUpstreamResponse(206, chunks=[full_payload[s : e + 1]])

        with patch.object(main_mod, "get_audio_stream_url", return_value=stream_info), patch.object(
            offline_mod._STREAM_HTTP_SESSION, "get", side_effect=fake_get
        ):
            r1 = self.client.get(f"/api/audio/{vid}", headers={"Range": "bytes=0-65535"})
            r2 = self.client.get(f"/api/audio/{vid}", headers={"Range": "bytes=65536-131071"})
            r3 = self.client.get(f"/api/audio/{vid}", headers={"Range": "bytes=131072-196607"})

        self.assertEqual(r1.status_code, 206)
        self.assertEqual(r1.content, full_payload[0:65536])
        self.assertEqual(r2.content, full_payload[65536:131072])
        self.assertEqual(r3.content, full_payload[131072:196608])
        # All 3 consecutive 64KB WKWebView range requests share ONE upstream 1MB fetch
        self.assertEqual(upstream_ranges, [f"bytes=0-{chunk_sz - 1}"])

    def test_retry_query_invalidates_stream_and_window_caches(self):
        vid = "vLTajJOv-s4"
        stale_payload = b"stale" * 64
        fresh_payload = b"fresh" * 64
        _STREAM_CACHE[vid] = {
            "url": "https://redirector.googlevideo.com/stale",
            "mime": "audio/mp4",
            "clen": len(stale_payload),
            "ua": "OLD-UA",
            "duration": 180,
        }
        offline_mod._PARTIAL_WINDOW_CACHE[(vid, 0)] = (
            "https://redirector.googlevideo.com/stale",
            stale_payload,
        )
        fresh_info = {
            "url": "https://redirector.googlevideo.com/fresh",
            "mime": "audio/mp4",
            "clen": len(fresh_payload),
            "ua": "NEW-UA",
            "duration": 180,
        }
        calls = []

        def fake_lookup(video_id, title="", artist="", expected_duration=0):
            calls.append(video_id)
            _STREAM_CACHE[video_id] = dict(fresh_info)
            return dict(fresh_info)

        seen_urls = []

        def fake_get(url, headers=None, stream=True, timeout=15):
            seen_urls.append(url)
            return _FakeUpstreamResponse(206, chunks=[fresh_payload])

        with patch.object(main_mod, "get_audio_stream_url", side_effect=fake_lookup), patch.object(
            offline_mod._STREAM_HTTP_SESSION, "get", side_effect=fake_get
        ):
            res = self.client.get(
                f"/api/audio/{vid}?retry=1",
                headers={"Range": f"bytes=0-{len(fresh_payload) - 1}"},
            )

        self.assertEqual(res.status_code, 206)
        self.assertEqual(res.content, fresh_payload)
        self.assertEqual(calls, [vid])
        self.assertEqual(seen_urls, ["https://redirector.googlevideo.com/fresh"])
        self.assertNotIn((vid, 0), offline_mod._PARTIAL_WINDOW_CACHE)

    def test_multichunk_truncation_omits_content_length_and_avoids_local_protocol_error(self):
        vid = "dQw4w9WgXcQ"
        chunk_sz = offline_mod._STREAM_CHUNK_BYTES
        first_chunk = b"a" * chunk_sz
        stream_info = {
            "url": "https://redirector.googlevideo.com/truncated",
            "mime": "audio/mp4",
            "clen": chunk_sz * 2 + 12345,
            "ua": "TEST-UA",
            "duration": 212,
        }
        _STREAM_CACHE[vid] = dict(stream_info)
        call_count = 0

        def fake_get(url, headers=None, stream=True, timeout=15):
            nonlocal call_count
            call_count += 1
            if call_count == 1:
                return _FakeUpstreamResponse(206, chunks=[first_chunk])
            # Subsequent upstream chunks drop with 403/502 (mid-stream expiry)
            return _FakeUpstreamResponse(403, chunks=[])

        with patch.object(main_mod, "get_audio_stream_url", return_value=stream_info), patch.object(
            offline_mod._STREAM_HTTP_SESSION, "get", side_effect=fake_get
        ):
            res = self.client.get(
                f"/api/audio/{vid}",
                headers={"Range": f"bytes=0-{chunk_sz * 2 - 1}"},
            )

        self.assertEqual(res.status_code, 206)
        self.assertNotIn("content-length", {k.lower(): v for k, v in res.headers.items()})
        self.assertEqual(res.content, first_chunk)

    def test_stream_resolver_excludes_hls_and_webm_and_coalesces_concurrent_calls(self):
        import threading
        import backend.yt.stream_resolver as sr

        vid = "kJQP7kiw5Fk"
        _STREAM_CACHE.pop(vid, None)
        sr._RESOLVE_LOCKS.pop(vid, None)

        self.assertFalse(
            sr._is_direct_mp4_or_m4a_format(
                {"protocol": "m3u8_native", "ext": "m4a", "url": "https://manifest.googlevideo.com/api/manifest/hls_playlist/x.m3u8"}
            )
        )
        self.assertFalse(
            sr._is_direct_mp4_or_m4a_format(
                {"protocol": "https", "ext": "webm", "mimeType": "audio/webm", "url": "https://gv.test/audio.webm"}
            )
        )
        self.assertTrue(
            sr._is_direct_mp4_or_m4a_format(
                {"protocol": "https", "ext": "m4a", "mimeType": 'audio/mp4; codecs="mp4a.40.2"', "url": "https://gv.test/audio.m4a"}
            )
        )

        extract_calls = 0
        barrier = threading.Barrier(2)

        class _SlowFakeYdl:
            def extract_info(self, url, download=False):
                nonlocal extract_calls
                extract_calls += 1
                return {
                    "title": "Despacito",
                    "uploader": "Luis Fonsi",
                    "duration": 281,
                    "formats": [
                        {
                            "format_id": "251",
                            "ext": "webm",
                            "acodec": "opus",
                            "mimeType": "audio/webm",
                            "url": "https://gv.test/opus.webm",
                        },
                        {
                            "format_id": "93",
                            "protocol": "m3u8_native",
                            "ext": "mp4",
                            "acodec": "mp4a.40.2",
                            "url": "https://manifest.googlevideo.com/hls.m3u8",
                        },
                        {
                            "format_id": "140",
                            "protocol": "https",
                            "ext": "m4a",
                            "acodec": "mp4a.40.2",
                            "filesize": 4567890,
                            "url": "https://gv.test/direct140.m4a",
                        },
                    ],
                }

        results = []

        def run_worker():
            barrier.wait(timeout=3)
            results.append(sr.get_audio_stream_url(vid))

        with patch.dict(os.environ, {"VERCEL": ""}), patch.object(sr, "_get_ydl", return_value=_SlowFakeYdl()):
            t1 = threading.Thread(target=run_worker)
            t2 = threading.Thread(target=run_worker)
            t1.start()
            t2.start()
            t1.join(timeout=3)
            t2.join(timeout=3)

        self.assertEqual(len(results), 2)
        self.assertEqual(extract_calls, 1)
        self.assertEqual(results[0]["url"], "https://gv.test/direct140.m4a")
        self.assertEqual(results[1]["url"], "https://gv.test/direct140.m4a")

    def test_midchunk_request_exception_resumes_from_yielded_offset_without_duplicate_bytes(self):
        import requests as ext_requests

        vid = "dQw4w9WgXcQ"
        chunk_sz = offline_mod._STREAM_CHUNK_BYTES
        first_chunk = b"A" * chunk_sz
        total_len = chunk_sz + 8
        old_info = {
            "url": "https://redirector.googlevideo.com/old",
            "mime": "audio/mp4",
            "clen": total_len,
            "ua": "OLD-UA",
            "duration": 212,
        }
        new_info = {
            "url": "https://redirector.googlevideo.com/new",
            "mime": "audio/mp4",
            "clen": total_len,
            "ua": "NEW-UA",
            "duration": 212,
        }
        _STREAM_CACHE[vid] = dict(old_info)
        seen_ranges = []

        class _PartialErrorResp:
            status_code = 206
            headers = {}

            def iter_content(self, chunk_size=65536):
                yield b"XYZ"
                raise ext_requests.ConnectionError("mid-chunk reset")

            def close(self):
                pass

        def fake_get(url, headers=None, stream=True, timeout=15):
            rng = (headers or {}).get("Range", "")
            seen_ranges.append((url, rng))
            if len(seen_ranges) == 1:
                return _FakeUpstreamResponse(206, chunks=[first_chunk])
            if len(seen_ranges) == 2:
                return _PartialErrorResp()
            return _FakeUpstreamResponse(206, chunks=[b"VWXYZ"])

        with patch.object(main_mod, "get_audio_stream_url", return_value=new_info), patch.object(
            offline_mod._STREAM_HTTP_SESSION, "get", side_effect=fake_get
        ):
            res = self.client.get(
                f"/api/audio/{vid}",
                headers={"Range": f"bytes=0-{total_len - 1}"},
            )

        self.assertEqual(res.status_code, 206)
        self.assertEqual(res.content, first_chunk + b"XYZVWXYZ")
        self.assertEqual(
            seen_ranges[2],
            ("https://redirector.googlevideo.com/new", f"bytes={chunk_sz + 3}-{total_len - 1}"),
        )

    def test_audio_info_retry_and_innertube_malformed_context_guards(self):
        import backend.routers.music as music_mod

        vid = "vLTajJOv-s4"
        _STREAM_CACHE[vid] = {
            "url": "https://redirector.googlevideo.com/stale",
            "mime": "audio/mp4",
            "clen": 1234,
            "ua": "TEST-UA",
            "duration": 180,
        }
        fresh_info = {
            "url": "https://redirector.googlevideo.com/fresh",
            "mime": "audio/mp4",
            "clen": 1234,
            "ua": "TEST-UA",
            "duration": 180,
            "title": "Song",
            "uploader": "Artist",
        }
        calls = []

        def fake_lookup(video_id, title="", artist="", expected_duration=0):
            calls.append(video_id)
            _STREAM_CACHE[video_id] = dict(fresh_info)
            return dict(fresh_info)

        offline_mod._PARTIAL_WINDOW_CACHE[(vid, 0)] = ("https://redirector.googlevideo.com/stale", b"stale-bytes")
        offline_mod._PARTIAL_WINDOW_CACHE[("otherVid001", 0)] = ("https://redirector.googlevideo.com/other", b"other-bytes")

        with patch.object(main_mod, "get_audio_stream_url", side_effect=fake_lookup):
            r = self.client.get(f"/api/audio-info/{vid}?retry=1")

        self.assertEqual(r.status_code, 200)
        self.assertNotIn("retry=1", r.json()["url"])
        self.assertNotIn((vid, 0), offline_mod._PARTIAL_WINDOW_CACHE)
        self.assertIn(("otherVid001", 0), offline_mod._PARTIAL_WINDOW_CACHE)
        self.assertEqual(calls, [vid])

        fake_post_resp = MagicMock()
        fake_post_resp.status_code = 200
        fake_post_resp.content = b'{"ok":true}'
        with patch.object(music_mod.ext_requests, "post", return_value=fake_post_resp) as mock_post:
            r_bad_ctx = self.client.post(
                "/api/innertube",
                json={"endpoint": "player", "service": "music", "body": {"context": ["bad"]}},
            )
            self.assertEqual(r_bad_ctx.status_code, 200)

            r_vision = self.client.post(
                "/api/innertube",
                json={
                    "endpoint": "player",
                    "service": "music",
                    "body": {
                        "context": {"client": {"clientName": "VISIONOS", "clientVersion": "1.02\r\nEvil: 1"}},
                        "visitorData": "CgtBodyVisitor01",
                    },
                },
            )
            self.assertEqual(r_vision.status_code, 200)
            sent_hdrs = mock_post.call_args_list[-1].kwargs["headers"]
            self.assertEqual(sent_hdrs["Origin"], "https://www.youtube.com")
            self.assertEqual(sent_hdrs["X-Youtube-Client-Version"], "1.02")
            self.assertEqual(sent_hdrs["X-Goog-Visitor-Id"], "CgtBodyVisitor01")

    def test_clen_zero_bytes_0_1_reuses_probe_without_duplicate_upstream_get(self):
        vid = "dQw4w9WgXcQ"
        _STREAM_CACHE[vid] = {
            "url": "https://redirector.googlevideo.com/probe-reuse",
            "mime": "audio/mp4",
            "clen": 0,
            "ua": "TEST-UA",
            "duration": 200,
        }
        get_calls = 0

        def fake_get(url, headers=None, stream=True, timeout=15):
            nonlocal get_calls
            get_calls += 1
            return _FakeUpstreamResponse(
                206,
                chunks=[b"AB"],
                headers={"Content-Range": "bytes 0-1/4000000"},
            )

        with patch.object(main_mod, "get_audio_stream_url", return_value=dict(_STREAM_CACHE[vid])), patch.object(
            offline_mod._STREAM_HTTP_SESSION, "get", side_effect=fake_get
        ):
            res = self.client.get(f"/api/audio/{vid}", headers={"Range": "bytes=0-1"})

        self.assertEqual(res.status_code, 206)
        self.assertEqual(res.content, b"AB")
        self.assertEqual(get_calls, 1)

    def test_upstream_200_without_range_streams_past_1mb(self):
        vid = "vLTajJOv-s4"
        chunk_sz = offline_mod._STREAM_CHUNK_BYTES
        p1 = b"X" * 600000
        p2 = b"Y" * 600000
        p3 = b"Z" * 100000
        stream_info = {
            "url": "https://redirector.googlevideo.com/no-range-200",
            "mime": "audio/mp4",
            "clen": 0,
            "ua": "TEST-UA",
            "duration": 200,
        }
        _STREAM_CACHE[vid] = dict(stream_info)

        def fake_get(url, headers=None, stream=True, timeout=15):
            return _FakeUpstreamResponse(200, chunks=[p1, p2, p3], headers={})

        with patch.object(main_mod, "get_audio_stream_url", return_value=dict(stream_info)), patch.object(
            offline_mod._STREAM_HTTP_SESSION, "get", side_effect=fake_get
        ):
            res = self.client.get(f"/api/audio/{vid}")

        self.assertEqual(res.status_code, 200)
        self.assertGreater(len(res.content), chunk_sz)
        self.assertEqual(res.content, p1 + p2 + p3)

    def test_truncated_aligned_window_returns_502_instead_of_looping(self):
        vid = "kJQP7kiw5Fk"
        stream_info = {
            "url": "https://redirector.googlevideo.com/short-window",
            "mime": "audio/mp4",
            "clen": offline_mod._STREAM_CHUNK_BYTES * 2,
            "ua": "TEST-UA",
            "duration": 220,
        }
        _STREAM_CACHE[vid] = dict(stream_info)
        offline_mod._invalidate_window_cache(vid)

        def fake_get(url, headers=None, stream=True, timeout=15):
            # Returns only 512 bytes when a 64KB range [0..65535] was requested inside 1MB window
            return _FakeUpstreamResponse(206, chunks=[b"W" * 512])

        with patch.object(main_mod, "get_audio_stream_url", return_value=dict(stream_info)), patch.object(
            offline_mod._STREAM_HTTP_SESSION, "get", side_effect=fake_get
        ):
            res = self.client.get(f"/api/audio/{vid}", headers={"Range": "bytes=0-65535"})

        self.assertEqual(res.status_code, 502)

    def test_second_half_window_read_prefetches_next_aligned_window(self):
        vid = "M7lc1UVf-VE"
        chunk_sz = offline_mod._STREAM_CHUNK_BYTES
        full_payload = bytes((i % 251) for i in range(chunk_sz * 2))
        stream_info = {
            "url": "https://redirector.googlevideo.com/prefetch-window",
            "mime": "audio/mp4",
            "clen": len(full_payload),
            "ua": "TEST-UA",
            "duration": 240,
        }
        _STREAM_CACHE[vid] = dict(stream_info)
        offline_mod._invalidate_window_cache(vid)
        seen_ranges = []
        ranges_lock = threading.Lock()

        def fake_get(url, headers=None, stream=True, timeout=15):
            rng = (headers or {}).get("Range", "")
            with ranges_lock:
                seen_ranges.append(rng)
            bounds = rng.replace("bytes=", "").split("-")
            s = int(bounds[0])
            e = min(int(bounds[1]), len(full_payload) - 1)
            return _FakeUpstreamResponse(
                206,
                chunks=[full_payload[s : e + 1]],
                headers={"Content-Range": f"bytes {s}-{e}/{len(full_payload)}"},
            )

        with patch.object(main_mod, "get_audio_stream_url", return_value=dict(stream_info)), patch.object(
            offline_mod._STREAM_HTTP_SESSION, "get", side_effect=fake_get
        ):
            req_start = chunk_sz // 2
            req_end = req_start + 65535
            res = self.client.get(f"/api/audio/{vid}", headers={"Range": f"bytes={req_start}-{req_end}"})
            self.assertEqual(res.status_code, 206)
            self.assertEqual(res.content, full_payload[req_start : req_end + 1])

            cached = None
            deadline = time.monotonic() + 2.0
            while time.monotonic() < deadline:
                with offline_mod._WINDOW_CACHE_LOCK:
                    cached = offline_mod._PARTIAL_WINDOW_CACHE.get((vid, chunk_sz))
                    inflight = (vid, chunk_sz) in offline_mod._WINDOW_PREFETCH_INFLIGHT
                if cached is not None and not inflight:
                    break
                time.sleep(0.01)

        self.assertIsNotNone(cached)
        self.assertEqual(cached[0], stream_info["url"])
        self.assertEqual(cached[1], full_payload[chunk_sz:])
        self.assertIn(f"bytes=0-{chunk_sz - 1}", seen_ranges)
        self.assertIn(f"bytes={chunk_sz}-{chunk_sz * 2 - 1}", seen_ranges)

    def test_midstream_refresh_rejects_mismatched_content_length_splice(self):
        vid = "vLTajJOv-s4"
        chunk_sz = offline_mod._STREAM_CHUNK_BYTES
        chunk_1 = b"A" * chunk_sz
        old_info = {
            "url": "https://redirector.googlevideo.com/old-clen",
            "mime": "audio/mp4",
            "clen": chunk_sz * 2,
            "ua": "OLD-UA",
            "duration": 210,
        }
        new_info = {
            "url": "https://redirector.googlevideo.com/new-clen",
            "mime": "audio/mp4",
            "clen": chunk_sz * 2 + 4096,
            "ua": "NEW-UA",
            "duration": 210,
        }
        _STREAM_CACHE[vid] = dict(old_info)
        seen_calls = []

        def fake_get(url, headers=None, stream=True, timeout=15):
            rng = (headers or {}).get("Range", "")
            seen_calls.append((url, rng))
            if url == old_info["url"] and rng == f"bytes=0-{chunk_sz - 1}":
                return _FakeUpstreamResponse(206, chunks=[chunk_1])
            if url == old_info["url"]:
                return _FakeUpstreamResponse(403, chunks=[])
            return _FakeUpstreamResponse(206, chunks=[b"Z" * chunk_sz])

        fake_req = types.SimpleNamespace(
            method="GET",
            headers={"Range": f"bytes=0-{chunk_sz * 2 - 1}"},
        )
        received = []

        async def _consume(resp):
            async for piece in resp.body_iterator:
                received.append(piece)

        with patch.object(
            main_mod, "get_audio_stream_url", side_effect=[dict(old_info), dict(new_info)]
        ), patch.object(offline_mod._STREAM_HTTP_SESSION, "get", side_effect=fake_get):
            resp = offline_mod.stream_audio_endpoint(vid, request=fake_req)
            with self.assertRaisesRegex(RuntimeError, "format changed mid-transfer"):
                asyncio.run(_consume(resp))

        self.assertEqual(b"".join(received), chunk_1)
        self.assertEqual(
            seen_calls,
            [
                (old_info["url"], f"bytes=0-{chunk_sz - 1}"),
                (old_info["url"], f"bytes={chunk_sz}-{chunk_sz * 2 - 1}"),
            ],
        )


if __name__ == "__main__":
    unittest.main()
