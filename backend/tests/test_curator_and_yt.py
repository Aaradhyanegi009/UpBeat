import concurrent.futures
import http.cookiejar
import os
import threading
import time
import unittest
from unittest.mock import MagicMock, patch
import requests as ext_requests
from fastapi.testclient import TestClient

import backend.curator as curator
import backend.main as main_mod
import backend.routers.offline as offline_mod
from backend.yt import innertube_client as ic
from backend.yt import stream_resolver as sr


class TestCuratorAndYt(unittest.TestCase):
    def setUp(self):
        curator.clear_model_cooldowns()
        ic._STREAM_CACHE.clear()
        ic._SEARCH_CACHE.clear()
        ic._SEARCH_CACHE_TS.clear()
        main_mod._SOCIAL_MAILBOX.clear()
        main_mod._SOCIAL_PRESENCE.clear()
        main_mod._JAM_ROOMS.clear()

    def tearDown(self):
        curator.clear_model_cooldowns()
        ic._STREAM_CACHE.clear()
        ic._SEARCH_CACHE.clear()
        ic._SEARCH_CACHE_TS.clear()

    def test_gemini_rest_uses_x_goog_api_key_header_not_query_param(self):
        mock_resp = MagicMock()
        mock_resp.status_code = 200
        mock_resp.json.return_value = {
            "candidates": [{"content": {"parts": [{"text": '{"tracks": []}'}]}}]
        }
        with patch.dict(os.environ, {"GEMINI_API_KEY": "secret-test-key"}), patch.object(
            curator._HTTP, "post", return_value=mock_resp
        ) as mock_post:
            res = curator._call_gemini_rest("gemini-2.5-flash", "prompt")
            self.assertEqual(res["tracks"], [])
            called_url = mock_post.call_args[0][0]
            called_headers = mock_post.call_args[1]["headers"]
            self.assertNotIn("?key=", called_url)
            self.assertNotIn("secret-test-key", called_url)
            self.assertEqual(called_headers.get("x-goog-api-key"), "secret-test-key")

    def test_missing_gemini_key_fails_fast_without_http_requests(self):
        with patch.dict(os.environ, {"GEMINI_API_KEY": "", "GROQ_API_KEY": "", "OPENROUTER_API_KEY": ""}), patch.object(
            curator, "GEMINI_API_KEY", ""
        ), patch.object(curator, "GROQ_API_KEY", ""), patch.object(
            curator, "OPENROUTER_API_KEY", ""
        ), patch.object(curator._HTTP, "post") as mock_post:
            with self.assertRaises(RuntimeError) as ctx:
                curator.generate_fast_with_fallback("test prompt")
            self.assertIn("GEMINI_API_KEY", str(ctx.exception))
            mock_post.assert_not_called()

    def test_429_cooldown_skips_exhausted_model_for_60_seconds(self):
        calls = []

        def fake_rest(model_id, prompt, timeout=14.0):
            calls.append(model_id)
            if model_id == "gemini-4-argon":
                raise RuntimeError("HTTP 429")
            return {"playlist_title": "Healthy Mix", "tracks": []}

        with patch.object(curator, "_call_gemini_rest", side_effect=fake_rest):
            self.assertEqual(curator.MODEL_429_COOLDOWN_SEC, 60.0)
            r1 = curator.generate_fast_with_fallback("p1", preferred_model="gemini-4-argon")
            self.assertEqual(r1["used_model"], "gemini-flash-lite-latest")
            self.assertEqual(calls, ["gemini-4-argon", "gemini-flash-lite-latest"])

            # Second call within 60s should skip gemini-4-argon AND its alias gemini-2.5-flash-lite
            calls.clear()
            r2 = curator.generate_fast_with_fallback("p2", preferred_model="gemini-4-argon")
            self.assertEqual(r2["used_model"], "gemini-flash-lite-latest")
            self.assertEqual(calls, ["gemini-flash-lite-latest"])

            calls.clear()
            r3 = curator.generate_fast_with_fallback("p3", preferred_model="gemini-2.5-flash-lite")
            self.assertEqual(r3["used_model"], "gemini-flash-lite-latest")
            self.assertEqual(calls, ["gemini-flash-lite-latest"])

    def test_verified_gemini_aliases_and_no_speculative_fallback_ids(self):
        mock_resp = MagicMock()
        mock_resp.status_code = 200
        mock_resp.json.return_value = {
            "candidates": [{"content": {"parts": [{"text": '{"tracks": []}'}]}}]
        }
        with patch.dict(os.environ, {"GEMINI_API_KEY": "k-test"}), patch.object(
            curator._HTTP, "post", return_value=mock_resp
        ) as mock_post:
            curator._call_gemini_rest("gemini-4-argon", "prompt")
            called_url = mock_post.call_args[0][0]
            self.assertIn("/models/gemini-2.5-flash-lite:generateContent", called_url)

        seen_models = []

        def fail_all(model_id, prompt, timeout=14.0):
            seen_models.append(model_id)
            raise RuntimeError("HTTP 404")

        with patch.dict(os.environ, {"GROQ_API_KEY": "", "OPENROUTER_API_KEY": ""}), patch.object(
            curator, "GROQ_API_KEY", ""
        ), patch.object(curator, "OPENROUTER_API_KEY", ""), patch.object(
            curator, "_call_gemini_rest", side_effect=fail_all
        ):
            with self.assertRaises(RuntimeError):
                curator.generate_fast_with_fallback("prompt")

        dead_ids = {
            "gemini-3.1-flash-lite",
            "gemini-3.5-flash-lite",
            "gemini-3-flash-preview",
            "gemma-4-26b-a4b-it",
            "gemini-3.8-flash",
        }
        self.assertTrue(dead_ids.isdisjoint(set(seen_models)))
        self.assertEqual(
            seen_models,
            ["gemini-4-argon", "gemini-flash-lite-latest", "gemini-2.5-flash", "gemini-2.0-flash"],
        )

    def test_clean_json_response_handles_prose_and_markdown(self):
        prose = 'Here is your playlist:\n```json\n{"playlist_title": "Night", "tracks": []}\n```\nEnjoy!'
        self.assertEqual(curator.clean_json_response(prose)["playlist_title"], "Night")

        bare_prose = 'Sure! {"tracks": [{"title": "Starboy"}]} Hope you like it.'
        self.assertEqual(curator.clean_json_response(bare_prose)["tracks"][0]["title"], "Starboy")

    def test_is_specific_entity_query_avoids_substring_and_mood_misfires(self):
        self.assertFalse(curator._is_specific_entity_query("floating ambient beats"))  # contains 'aot'
        self.assertFalse(curator._is_specific_entity_query("sunnier morning vibes"))   # contains 'nier'
        self.assertFalse(curator._is_specific_entity_query("chill late night"))
        self.assertFalse(curator._is_specific_entity_query("best study songs"))

        self.assertTrue(curator._is_specific_entity_query("attack on titan"))
        self.assertTrue(curator._is_specific_entity_query("aot ost"))
        self.assertTrue(curator._is_specific_entity_query("monogatari bests"))
        self.assertTrue(curator._is_specific_entity_query("daft punk"))

    def test_curate_playlist_hydrates_video_id_and_duration_from_yt_catalog(self):
        catalog = [
            {
                "title": "Renai Circulation",
                "artist": "Kana Hanazawa",
                "video_id": "uKxyi7m0001",
                "duration_text": "4:12",
            }
        ]
        llm_output = {
            "playlist_title": "Monogatari Mix",
            "tracks": [
                {
                    "title": "Renai Circulation",
                    "artist": "Kana Hanazawa",
                    "match_tier": "Direct Match",
                    "reason": "Bouncy acoustic guitars and sweet whispered vocal hook.",
                }
            ],
        }
        with patch.object(curator, "search_youtube_music_catalog", return_value=catalog), patch.object(
            curator, "generate_fast_with_fallback", return_value=llm_output
        ):
            out = curator.curate_playlist([], mood_prompt="monogatari", count=5)
            self.assertEqual(out["tracks"][0]["video_id"], "uKxyi7m0001")
            self.assertEqual(out["tracks"][0]["duration_text"], "4:12")

    def test_stream_resolver_prefers_yt_dlp_locally_falls_back_to_innertube_and_respects_expire(self):
        future_exp = int(time.time()) + 120
        ydl_url = f"https://rr1---sn.googlevideo.com/videoplayback?itag=140&clen=5347962&expire={future_exp}"
        fast_entry = {
            "url": f"https://redirector.googlevideo.com/videoplayback?expire={future_exp}",
            "mime": "audio/mp4",
            "clen": 123456,
            "ua": "IOS-UA",
            "duration": 200,
            "ts": time.time(),
        }
        fake_ydl = MagicMock()
        fake_ydl.extract_info.return_value = {
            "url": ydl_url,
            "ext": "m4a",
            "filesize": 5347962,
            "duration": 331,
            "title": "LiSA - Gurenge",
        }
        with patch.dict(os.environ, {}, clear=False), patch.object(
            sr, "_get_ydl", return_value=fake_ydl
        ) as mock_ydl, patch.object(
            sr, "_fast_innertube_audio", return_value=dict(fast_entry)
        ) as mock_fast:
            os.environ.pop("VERCEL", None)
            got = sr.get_audio_stream_url("dQw4w9WgXcQ")
            self.assertIsNotNone(got)
            self.assertEqual(got["url"], ydl_url)
            self.assertEqual(got["mime"], "audio/mp4")
            mock_ydl.assert_called_once()
            mock_fast.assert_not_called()

        # Verify fallback to _fast_innertube_audio when yt-dlp raises
        ic._STREAM_CACHE.clear()
        with patch.dict(os.environ, {}, clear=False), patch.object(
            sr, "_get_ydl", side_effect=RuntimeError("yt-dlp unavailable")
        ), patch.object(
            sr, "_fast_innertube_audio", return_value=dict(fast_entry)
        ) as mock_fast_fb:
            os.environ.pop("VERCEL", None)
            got_fb = sr.get_audio_stream_url("dQw4w9WgXcQ")
            self.assertIsNotNone(got_fb)
            self.assertEqual(got_fb["url"], fast_entry["url"])
            mock_fast_fb.assert_called_once()

        # Verify expired URLs are not served from cache
        past_exp = int(time.time()) - 10
        ic._stream_cache_set(
            "expired1234",
            {"url": f"https://redirector.googlevideo.com/videoplayback?expire={past_exp}", "ts": time.time()},
        )
        self.assertIsNone(ic._stream_cache_get("expired1234"))

    def test_search_youtube_single_allows_long_mix_when_mix_query(self):
        fake_yt_resp = MagicMock()
        fake_yt_resp.status_code = 200
        fake_yt_resp.json.return_value = {
            "contents": {
                "videoRenderer": {
                    "videoId": "mix12345678",
                    "title": {"simpleText": "1 Hour Ambient Space Mix"},
                    "ownerText": {"simpleText": "Ambient Channel"},
                    "lengthText": {"simpleText": "1:02:15"},
                }
            }
        }
        with patch.object(ic._SESSION, "post", return_value=fake_yt_resp), patch.object(
            ic, "_fast_innertube_audio", return_value={"url": "https://x", "duration": 3735}
        ):
            res = ic.search_youtube_single("1 hour ambient mix")
            self.assertIsNotNone(res)
            self.assertEqual(res["video_id"], "mix12345678")
            self.assertEqual(res["duration_text"], "1:02:15")

    def test_social_normalization_and_since_cursor_parity(self):
        client = TestClient(main_mod.app)
        p1 = client.post(
            "/api/social",
            json={
                "action": "push",
                "toId": "abc123",
                "packet": {"msgId": "m1", "type": "PING", "from": {"friendCode": "xyz789", "name": "A"}},
            },
        ).json()
        self.assertTrue(p1["ok"])

        poll1 = client.get("/api/social?id=ABC123&friends=UP-XYZ789&since=0").json()
        self.assertEqual(len(poll1["inbox"]), 1)
        self.assertEqual(poll1["friends"][0]["friendCode"], "UP-XYZ789")

        # Subsequent poll with same since=0 retains packet; with since=poll1.serverTs returns empty
        self.assertEqual(len(client.get("/api/social?id=UP-ABC123&since=0").json()["inbox"]), 1)
        self.assertEqual(
            len(client.get(f"/api/social?id=UP-ABC123&since={poll1['serverTs']}").json()["inbox"]),
            0,
        )

        # New push in the same millisecond is still visible after poll1.serverTs
        p2 = client.post(
            "/api/social",
            json={"action": "push", "toId": "UP-ABC123", "packet": {"msgId": "m2", "type": "PONG"}},
        ).json()
        self.assertGreater(p2["serverTs"], poll1["serverTs"])
        poll2 = client.get(f"/api/social?id=UP-ABC123&since={poll1['serverTs']}").json()
        self.assertEqual([m["msgId"] for m in poll2["inbox"]], ["m2"])

    def test_fast_innertube_audio_skips_1mb_throttled_adaptive_and_picks_full_range_stream(self):
        fake_player_resp = MagicMock()
        fake_player_resp.status_code = 200
        fake_player_resp.json.return_value = {
            "playabilityStatus": {"status": "OK"},
            "videoDetails": {"lengthSeconds": "330", "title": "Gurenge", "author": "LiSA"},
            "streamingData": {
                "formats": [
                    {
                        "itag": 18,
                        "mimeType": 'video/mp4; codecs="avc1.42001E, mp4a.40.2"',
                        "url": "https://gv.test/prog18",
                    }
                ],
                "adaptiveFormats": [
                    {
                        "itag": 140,
                        "mimeType": 'audio/mp4; codecs="mp4a.40.2"',
                        "contentLength": "5347962",
                        "url": "https://gv.test/adaptive140",
                    }
                ],
            },
        }

        def fake_range_probe(url, headers=None, stream=True, timeout=4.0):
            rng = (headers or {}).get("Range", "")
            r = MagicMock()
            if url == "https://gv.test/adaptive140" and "1048576" in rng:
                r.status_code = 403
                r.headers = {}
                return r
            r.status_code = 206
            r.headers = {"Content-Range": "bytes 0-0/11682069"}
            return r

        with patch.object(ic._SESSION, "post", return_value=fake_player_resp), patch.object(
            ic._SESSION, "get", side_effect=fake_range_probe
        ):
            out = ic._fast_innertube_audio("MpYy6wwqxoo")
            self.assertIsNotNone(out)
            self.assertEqual(out["url"], "https://gv.test/prog18")
            self.assertEqual(out["clen"], 11682069)
            self.assertEqual(out["mime"], "audio/mp4")

    def test_fast_innertube_audio_uses_visionos_with_visitor_data_and_refreshes_on_login_required(self):
        post_calls = []

        def fake_post(url, json=None, headers=None, timeout=4.0):
            post_calls.append({"json": json, "headers": dict(headers or {})})
            resp = MagicMock()
            resp.status_code = 200
            if len(post_calls) == 1:
                resp.json.return_value = {"playabilityStatus": {"status": "LOGIN_REQUIRED"}}
            else:
                resp.json.return_value = {
                    "playabilityStatus": {"status": "OK"},
                    "videoDetails": {"lengthSeconds": "210", "title": "Afterglow", "author": "Artist"},
                    "streamingData": {
                        "adaptiveFormats": [
                            {
                                "itag": 140,
                                "mimeType": 'audio/mp4; codecs="mp4a.40.2"',
                                "contentLength": "3456789",
                                "bitrate": 128000,
                                "url": "https://gv.test/visionos140",
                            }
                        ]
                    },
                }
            return resp

        def fake_get(url, headers=None, stream=True, timeout=4.0):
            r = MagicMock()
            r.status_code = 206
            r.headers = {"Content-Range": "bytes 0-0/3456789"}
            return r

        with patch.object(
            ic, "_get_visitor_data", side_effect=["stale-visitor", "fresh-visitor"]
        ) as mock_vd, patch.object(ic._SESSION, "post", side_effect=fake_post), patch.object(
            ic._SESSION, "get", side_effect=fake_get
        ):
            out = ic._fast_innertube_audio("fJ9rUzIMcZQ")

        self.assertIsNotNone(out)
        self.assertEqual(out["url"], "https://gv.test/visionos140")
        self.assertEqual(len(post_calls), 2)
        self.assertEqual(post_calls[0]["json"]["context"]["client"]["clientName"], "VISIONOS")
        self.assertEqual(post_calls[0]["headers"].get("X-Goog-Visitor-Id"), "stale-visitor")
        self.assertEqual(post_calls[1]["headers"].get("X-Goog-Visitor-Id"), "fresh-visitor")
        self.assertEqual(post_calls[1]["headers"].get("Origin"), "https://www.youtube.com")
        self.assertEqual(mock_vd.call_args_list[0].kwargs.get("force_refresh"), False)
        self.assertEqual(mock_vd.call_args_list[1].kwargs.get("force_refresh"), True)

    def test_probe_stream_full_range_rejects_near_eof_403(self):
        seen_ranges = []
        mid_done = threading.Event()

        def fake_get(url, headers=None, stream=True, timeout=4.0):
            rng = (headers or {}).get("Range", "")
            r = MagicMock()
            if rng == "bytes=4998976-4999999":
                mid_done.wait(timeout=1.0)
                seen_ranges.append(rng)
                r.status_code = 403
                r.headers = {}
            else:
                seen_ranges.append(rng)
                if rng == "bytes=1048576-1048576":
                    mid_done.set()
                r.status_code = 206
                r.headers = {"Content-Range": "bytes 0-0/5000000"}
            return r

        with patch.object(ic._SESSION, "get", side_effect=fake_get):
            verified = ic._probe_stream_full_range("https://gv.test/trunc", ic._VISIONOS_UA, declared_clen=5000000)

        self.assertIsNone(verified)
        self.assertEqual(seen_ranges[0], "bytes=0-0")
        self.assertEqual(
            set(seen_ranges),
            {"bytes=0-0", "bytes=1048576-1048576", "bytes=4998976-4999999"},
        )

    def test_probe_stream_full_range_returns_none_on_exception(self):
        with patch.object(ic._SESSION, "get", side_effect=ext_requests.Timeout("timed out")):
            self.assertIsNone(ic._probe_stream_full_range("https://gv.test/down", ic._VISIONOS_UA, declared_clen=5000000))

    def test_thread_local_sessions_isolated_across_threads_and_reused_per_thread(self):
        for proxy in (ic._SESSION, offline_mod._STREAM_HTTP_SESSION):
            results = {}
            barrier = threading.Barrier(2)

            def worker(idx: int):
                first = proxy._session()
                second = proxy._session()
                barrier.wait(timeout=5.0)
                results[idx] = (first, second)

            t1 = threading.Thread(target=worker, args=(1,))
            t2 = threading.Thread(target=worker, args=(2,))
            t1.start()
            t2.start()
            t1.join(timeout=5.0)
            t2.join(timeout=5.0)

            self.assertEqual(set(results.keys()), {1, 2})
            s1_a, s1_b = results[1]
            s2_a, s2_b = results[2]
            self.assertIsInstance(s1_a, ext_requests.Session)
            self.assertIsInstance(s2_a, ext_requests.Session)
            self.assertIs(s1_a, s1_b)
            self.assertIs(s2_a, s2_b)
            self.assertIsNot(s1_a, s2_a)
            self.assertIsNot(s1_a.cookies, s2_a.cookies)

        stream_sess = offline_mod._STREAM_HTTP_SESSION._session()
        self.assertIn("https://", stream_sess.adapters)
        self.assertIn("http://", stream_sess.adapters)
        self.assertIsInstance(stream_sess.cookies._policy, http.cookiejar.DefaultCookiePolicy)
        self.assertEqual(stream_sess.cookies._policy.allowed_domains(), ())

    def test_probe_stream_full_range_cancels_pending_and_returns_none_on_timeout(self):
        r0 = MagicMock()
        r0.status_code = 206
        r0.headers = {"Content-Range": "bytes 0-0/5000000"}

        pending_futures = [concurrent.futures.Future(), concurrent.futures.Future()]
        with patch.object(ic._SESSION, "get", return_value=r0), patch.object(
            ic._PROBE_POOL, "submit", side_effect=pending_futures
        ), patch.object(
            concurrent.futures,
            "as_completed",
            side_effect=concurrent.futures.TimeoutError("probe timed out"),
        ):
            out = ic._probe_stream_full_range("https://gv.test/slow", ic._VISIONOS_UA, declared_clen=5000000)

        self.assertIsNone(out)
        self.assertTrue(all(f.cancelled() for f in pending_futures))

        err_fut = concurrent.futures.Future()
        err_fut.set_exception(concurrent.futures.TimeoutError("worker timeout"))
        idle_fut = concurrent.futures.Future()
        with patch.object(ic._SESSION, "get", return_value=r0), patch.object(
            ic._PROBE_POOL, "submit", side_effect=[err_fut, idle_fut]
        ):
            out_worker_err = ic._probe_stream_full_range(
                "https://gv.test/slow-worker", ic._VISIONOS_UA, declared_clen=5000000
            )

        self.assertIsNone(out_worker_err)
        self.assertTrue(idle_fut.cancelled())

    def test_probe_stream_full_range_early_false_cancels_pending_without_blocking(self):
        r0 = MagicMock()
        r0.status_code = 206
        r0.headers = {"Content-Range": "bytes 0-0/5000000"}

        fast_false = concurrent.futures.Future()
        fast_false.set_result(False)
        still_pending = concurrent.futures.Future()
        with patch.object(ic._SESSION, "get", return_value=r0), patch.object(
            ic._PROBE_POOL, "submit", side_effect=[still_pending, fast_false]
        ):
            out = ic._probe_stream_full_range("https://gv.test/early-false", ic._VISIONOS_UA, declared_clen=5000000)

        self.assertIsNone(out)
        self.assertTrue(still_pending.cancelled())

        slow_gate = threading.Event()

        def fake_get(url, headers=None, stream=True, timeout=4.0):
            rng = (headers or {}).get("Range", "")
            r = MagicMock()
            if rng == "bytes=0-0":
                r.status_code = 206
                r.headers = {"Content-Range": "bytes 0-0/5000000"}
                return r
            if rng == "bytes=1048576-1048576":
                slow_gate.wait(timeout=3.0)
                r.status_code = 206
                r.headers = {"Content-Range": "bytes 1048576-1048576/5000000"}
                return r
            r.status_code = 403
            r.headers = {}
            return r

        with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
            with patch.object(ic, "_PROBE_POOL", pool), patch.object(ic._SESSION, "get", side_effect=fake_get):
                try:
                    t0 = time.monotonic()
                    out_fast = ic._probe_stream_full_range(
                        "https://gv.test/slow-mid", ic._VISIONOS_UA, declared_clen=5000000
                    )
                    elapsed = time.monotonic() - t0
                finally:
                    slow_gate.set()

        self.assertIsNone(out_fast)
        self.assertLess(elapsed, 1.0)

    def test_get_materialize_lock_lru_eviction_and_locked_retention(self):
        with offline_mod._MATERIALIZE_LOCKS_GUARD:
            saved = list(offline_mod._MATERIALIZE_LOCKS.items())
            offline_mod._MATERIALIZE_LOCKS.clear()
        try:
            locks = {f"v{i}": offline_mod._get_materialize_lock(f"v{i}") for i in range(256)}
            self.assertIs(offline_mod._get_materialize_lock("v0"), locks["v0"])
            locks["v1"].acquire()
            try:
                lk_new = offline_mod._get_materialize_lock("v256")
                self.assertIsNotNone(lk_new)
                self.assertEqual(len(offline_mod._MATERIALIZE_LOCKS), 256)
                self.assertIn("v0", offline_mod._MATERIALIZE_LOCKS)
                self.assertIn("v1", offline_mod._MATERIALIZE_LOCKS)
                self.assertNotIn("v2", offline_mod._MATERIALIZE_LOCKS)
                self.assertIn("v256", offline_mod._MATERIALIZE_LOCKS)
            finally:
                locks["v1"].release()
        finally:
            with offline_mod._MATERIALIZE_LOCKS_GUARD:
                offline_mod._MATERIALIZE_LOCKS.clear()
                offline_mod._MATERIALIZE_LOCKS.update(saved)

    def test_fast_innertube_audio_prefers_itag_140_over_itag_18_and_supports_android_vr_fallback(self):
        # 1. When both itag 140 and itag 18 pass 3-point probing, itag 140 is preferred
        resp_both = MagicMock()
        resp_both.status_code = 200
        resp_both.json.return_value = {
            "playabilityStatus": {"status": "OK"},
            "videoDetails": {"lengthSeconds": "205", "title": "Prefer140", "author": "Tester"},
            "streamingData": {
                "formats": [
                    {
                        "itag": 18,
                        "mimeType": 'video/mp4; codecs="avc1.42001E, mp4a.40.2"',
                        "contentLength": "9000000",
                        "url": "https://gv.test/prog18",
                    }
                ],
                "adaptiveFormats": [
                    {
                        "itag": 140,
                        "mimeType": 'audio/mp4; codecs="mp4a.40.2"',
                        "bitrate": 128000,
                        "contentLength": "3200000",
                        "url": "https://gv.test/aac140",
                    }
                ],
            },
        }

        def fake_probe_ok(url, headers=None, stream=True, timeout=4.0):
            r = MagicMock()
            r.status_code = 206
            if url.endswith("vr-aac140"):
                total = "3400000"
            elif url.endswith("vr-prog18"):
                total = "8000000"
            elif url.endswith("prog18"):
                total = "9000000"
            else:
                total = "3200000"
            r.headers = {"Content-Range": f"bytes 0-0/{total}"}
            return r

        with patch.object(ic, "_get_visitor_data", return_value="visitor-ok"), patch.object(
            ic._SESSION, "post", return_value=resp_both
        ), patch.object(ic._SESSION, "get", side_effect=fake_probe_ok):
            out1 = ic._fast_innertube_audio("dQw4w9WgXcQ")

        self.assertIsNotNone(out1)
        self.assertEqual(out1["url"], "https://gv.test/aac140")
        self.assertEqual(out1["clen"], 3200000)
        self.assertEqual(out1["mime"], "audio/mp4")

        # 2. When VISIONOS fails, ANDROID_VR resolves cleanly
        seen_clients = []

        def fake_post_fallback(url, json=None, headers=None, timeout=4.0):
            client_name = ((json or {}).get("context") or {}).get("client", {}).get("clientName")
            seen_clients.append(client_name)
            resp = MagicMock()
            if client_name == "VISIONOS":
                resp.status_code = 403
                return resp
            resp.status_code = 200
            resp.json.return_value = {
                "playabilityStatus": {"status": "OK"},
                "videoDetails": {"lengthSeconds": "215", "title": "VRTrack", "author": "VRArtist"},
                "streamingData": {
                    "formats": [
                        {
                            "itag": 18,
                            "mimeType": 'video/mp4; codecs="avc1.42001E, mp4a.40.2"',
                            "contentLength": "8000000",
                            "url": "https://gv.test/vr-prog18",
                        }
                    ],
                    "adaptiveFormats": [
                        {
                            "itag": 140,
                            "mimeType": 'audio/mp4; codecs="mp4a.40.2"',
                            "bitrate": 128000,
                            "contentLength": "3400000",
                            "url": "https://gv.test/vr-aac140",
                        }
                    ],
                },
            }
            return resp

        with patch.object(ic, "_get_visitor_data", return_value="visitor-ok"), patch.object(
            ic._SESSION, "post", side_effect=fake_post_fallback
        ), patch.object(ic._SESSION, "get", side_effect=fake_probe_ok):
            out2 = ic._fast_innertube_audio("kJQP7kiw5Fk")

        self.assertIsNotNone(out2)
        self.assertEqual(seen_clients, ["VISIONOS", "ANDROID_VR"])
        self.assertEqual(out2["url"], "https://gv.test/vr-aac140")
        self.assertEqual(out2["ua"], ic._ANDROID_VR_UA)
        self.assertEqual(out2["clen"], 3400000)


if __name__ == "__main__":
    unittest.main()
