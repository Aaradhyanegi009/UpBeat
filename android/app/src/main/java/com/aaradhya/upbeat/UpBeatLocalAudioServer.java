package com.aaradhya.upbeat;

import java.io.BufferedInputStream;
import java.io.BufferedOutputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.io.RandomAccessFile;
import java.net.HttpURLConnection;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.URL;
import java.net.URLDecoder;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.security.SecureRandom;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.ThreadFactory;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Local loopback HTTP/1.1 range-caching audio proxy server for UpBeat.
 * Eliminates YouTube throttle/403 mid-song drops by fetching aligned 512 KB windows,
 * prefetching the next window, and auto-healing expired upstream URLs mid-stream.
 */
public final class UpBeatLocalAudioServer {

    public static final int CHUNK_SIZE = 512 * 1024;
    private static final int MAX_CACHED_WINDOWS = 16;
    private static final long RETRY_TOKEN_DEDUP_MS = 4000L;
    private static final int LOCAL_FILE_CHUNK_BYTES = 32 * 1024;
    private static final int[] PREFERRED_PORTS = {48174, 48175, 48176, 48177, 48178, 0};
    private static final long RESOLVED_CACHE_FALLBACK_TTL_MS = 20 * 60 * 1000L;
    private static final String DEFAULT_UA =
        "com.google.android.youtube/20.10.38 (Linux; U; Android 14) gzip";

    public interface StreamBridge {
        ResolvedStream resolveStream(
            String videoId,
            String title,
            String artist,
            long expectedDurationSec,
            boolean bypassCache
        );

        void invalidateStream(String videoId);
    }

    public static final class ResolvedStream {
        public final String url;
        public final String userAgent;
        public final String resolvedVideoId;
        public final String mimeType;
        public final long durationSec;
        public final long contentLength;
        public final long expiresAtMs;
        public final boolean isLocal;
        public final File localFile;

        public ResolvedStream(
            String url,
            String userAgent,
            String resolvedVideoId,
            String mimeType,
            long durationSec,
            long contentLength,
            long expiresAtMs,
            boolean isLocal,
            File localFile
        ) {
            this.url = url != null ? url : "";
            this.userAgent = (userAgent != null && !userAgent.trim().isEmpty())
                ? userAgent.trim()
                : DEFAULT_UA;
            this.resolvedVideoId = resolvedVideoId != null ? resolvedVideoId : "";
            this.mimeType = (mimeType != null && !mimeType.trim().isEmpty())
                ? mimeType.trim()
                : "audio/mp4";
            this.durationSec = Math.max(0L, durationSec);
            this.contentLength = contentLength;
            this.expiresAtMs = expiresAtMs;
            this.isLocal = isLocal;
            this.localFile = localFile;
        }

        public boolean isExpired() {
            return expiresAtMs > 0L && System.currentTimeMillis() >= expiresAtMs;
        }
    }

    private static final class CachedResolvedEntry {
        final ResolvedStream stream;
        final long cachedAtMs;

        CachedResolvedEntry(ResolvedStream stream) {
            this.stream = stream;
            this.cachedAtMs = System.currentTimeMillis();
        }

        boolean isExpired() {
            if (stream == null || stream.isExpired()) {
                return true;
            }
            if (stream.expiresAtMs <= 0L) {
                return (System.currentTimeMillis() - cachedAtMs) >= RESOLVED_CACHE_FALLBACK_TTL_MS;
            }
            return false;
        }
    }

    private static final class CachedWindow {
        final String streamUrl;
        final byte[] data;

        CachedWindow(String streamUrl, byte[] data) {
            this.streamUrl = streamUrl;
            this.data = data;
        }
    }

    private static final class WindowFetchResult {
        final byte[] data;

        WindowFetchResult(byte[] data) {
            this.data = data;
        }
    }

    private static final class ProbeOutcome {
        final boolean isPassthrough;
        final long totalLength;
        final HttpURLConnection passthroughConn;
        final int statusCode;

        ProbeOutcome(boolean isPassthrough, long totalLength, HttpURLConnection passthroughConn, int statusCode) {
            this.isPassthrough = isPassthrough;
            this.totalLength = totalLength;
            this.passthroughConn = passthroughConn;
            this.statusCode = statusCode;
        }
    }

    private static final UpBeatLocalAudioServer INSTANCE = new UpBeatLocalAudioServer();

    public static UpBeatLocalAudioServer getInstance() {
        return INSTANCE;
    }

    private final String mAuthPrefix;
    private volatile StreamBridge mBridge = null;
    private volatile boolean mRunning = false;
    private volatile int mPort = 0;
    private volatile boolean mAllowInsecureLoopbackForTesting = false;
    private ServerSocket mServerSocket = null;
    private Thread mAcceptThread = null;
    private ThreadPoolExecutor mRequestExecutor = null;
    private ExecutorService mPrefetchExecutor = null;

    private static final class RetryTokenRecord {
        final String token;
        final long handledAtMs;

        RetryTokenRecord(String token, long handledAtMs) {
            this.token = token;
            this.handledAtMs = handledAtMs;
        }
    }

    private final Map<String, CachedResolvedEntry> mResolvedCache = new ConcurrentHashMap<>();
    private final Map<String, CompletableFuture<ResolvedStream>> mResolveInFlight = new ConcurrentHashMap<>();
    private final Map<String, Object> mWindowLocks = new ConcurrentHashMap<>();
    private final Map<String, RetryTokenRecord> mLastRetryParam = new ConcurrentHashMap<>();
    private final Set<String> mPrefetchInFlight = ConcurrentHashMap.newKeySet();

    private final Map<String, CachedWindow> mWindowCache =
        Collections.synchronizedMap(new LinkedHashMap<String, CachedWindow>(16, 0.75f, true) {
            @Override
            protected boolean removeEldestEntry(Map.Entry<String, CachedWindow> eldest) {
                return size() > MAX_CACHED_WINDOWS;
            }
        });

    private UpBeatLocalAudioServer() {
        byte[] token = new byte[16];
        new SecureRandom().nextBytes(token);
        StringBuilder sb = new StringBuilder("/_ub_");
        for (byte b : token) {
            int v = b & 0xFF;
            if (v < 16) sb.append('0');
            sb.append(Integer.toHexString(v));
        }
        this.mAuthPrefix = sb.toString();
    }

    void setAllowInsecureLoopbackForTesting(boolean allow) {
        this.mAllowInsecureLoopbackForTesting = allow;
    }

    public String getAuthPrefix() {
        return mAuthPrefix;
    }

    public String getBaseUrl() {
        int port = mPort;
        if (!mRunning || port <= 0) {
            return "";
        }
        return "http://127.0.0.1:" + port + mAuthPrefix;
    }

    public synchronized String startIfNeeded(StreamBridge bridge) {
        if (bridge != null) {
            this.mBridge = bridge;
        }
        if (mRunning && mServerSocket != null && !mServerSocket.isClosed() && mPort > 0) {
            return "http://127.0.0.1:" + mPort + mAuthPrefix;
        }

        ServerSocket boundSocket = null;
        try {
            InetAddress loopback = InetAddress.getByName("127.0.0.1");
            for (int candidatePort : PREFERRED_PORTS) {
                try {
                    boundSocket = new ServerSocket(candidatePort, 64, loopback);
                    break;
                } catch (IOException ignored) {
                    if (boundSocket != null) {
                        try {
                            boundSocket.close();
                        } catch (IOException ignoredClose) {}
                        boundSocket = null;
                    }
                }
            }
        } catch (IOException ignored) {
            return "";
        }

        if (boundSocket == null) {
            return "";
        }

        mServerSocket = boundSocket;
        mPort = boundSocket.getLocalPort();
        mRunning = true;

        mRequestExecutor = new ThreadPoolExecutor(
            16,
            32,
            30L,
            TimeUnit.SECONDS,
            new LinkedBlockingQueue<>(64),
            daemonThreadFactory("upbeat-audio-req-")
        );
        mRequestExecutor.allowCoreThreadTimeOut(true);
        mPrefetchExecutor = Executors.newFixedThreadPool(
            2,
            daemonThreadFactory("upbeat-audio-prefetch-")
        );

        final ServerSocket acceptSocket = boundSocket;
        mAcceptThread = new Thread(() -> acceptLoop(acceptSocket), "upbeat-audio-accept");
        mAcceptThread.setDaemon(true);
        mAcceptThread.start();

        return "http://127.0.0.1:" + mPort + mAuthPrefix;
    }

    public synchronized void shutdown() {
        mRunning = false;
        mPort = 0;
        if (mServerSocket != null) {
            try {
                mServerSocket.close();
            } catch (IOException ignored) {}
            mServerSocket = null;
        }
        if (mAcceptThread != null) {
            mAcceptThread.interrupt();
            mAcceptThread = null;
        }
        if (mRequestExecutor != null) {
            mRequestExecutor.shutdownNow();
            mRequestExecutor = null;
        }
        if (mPrefetchExecutor != null) {
            mPrefetchExecutor.shutdownNow();
            mPrefetchExecutor = null;
        }
        mWindowCache.clear();
        mResolvedCache.clear();
        mResolveInFlight.clear();
        mWindowLocks.clear();
        mLastRetryParam.clear();
        mPrefetchInFlight.clear();
    }

    public void evictTrackWindows(String vid) {
        if (vid == null || vid.isEmpty()) return;
        String prefix = vid + ":";
        synchronized (mWindowCache) {
            Iterator<Map.Entry<String, CachedWindow>> it = mWindowCache.entrySet().iterator();
            while (it.hasNext()) {
                Map.Entry<String, CachedWindow> entry = it.next();
                if (entry.getKey().startsWith(prefix)) {
                    it.remove();
                }
            }
        }
        Iterator<String> lockIt = mWindowLocks.keySet().iterator();
        while (lockIt.hasNext()) {
            if (lockIt.next().startsWith(prefix)) {
                lockIt.remove();
            }
        }
        mResolvedCache.remove(vid);
    }

    private static ThreadFactory daemonThreadFactory(final String prefix) {
        return new ThreadFactory() {
            private int mCount = 0;

            @Override
            public Thread newThread(Runnable r) {
                int id;
                synchronized (this) {
                    id = ++mCount;
                }
                Thread t = new Thread(r, prefix + id);
                t.setDaemon(true);
                return t;
            }
        };
    }

    private void acceptLoop(ServerSocket serverSocket) {
        while (mRunning && !serverSocket.isClosed()) {
            Socket client = null;
            try {
                client = serverSocket.accept();
                final Socket accepted = client;
                ThreadPoolExecutor exec = mRequestExecutor;
                if (exec == null || exec.isShutdown()) {
                    closeQuietly(accepted);
                    continue;
                }
                try {
                    exec.execute(() -> handleClientSocket(accepted));
                } catch (RejectedExecutionException rejected) {
                    try (OutputStream out = new BufferedOutputStream(accepted.getOutputStream())) {
                        sendJsonError(out, "503 Service Unavailable", "server_busy", false);
                    } catch (IOException ignored) {}
                    closeQuietly(accepted);
                }
            } catch (IOException e) {
                closeQuietly(client);
                if (!mRunning || serverSocket.isClosed()) {
                    break;
                }
            }
        }
    }

    private void handleClientSocket(Socket socket) {
        try {
            socket.setSoTimeout(30000);
            socket.setTcpNoDelay(true);
            BufferedInputStream in = new BufferedInputStream(socket.getInputStream(), 8192);
            BufferedOutputStream out = new BufferedOutputStream(socket.getOutputStream(), 32768);

            List<String> lines = readHeaderLines(in);
            if (lines.isEmpty()) {
                return;
            }

            String requestLine = lines.get(0);
            String[] parts = requestLine.split(" ");
            if (parts.length < 2) {
                sendJsonError(out, "400 Bad Request", "bad_request", false);
                return;
            }

            String method = parts[0].trim().toUpperCase(Locale.ROOT);
            String target = parts[1].trim();

            Map<String, String> headers = new HashMap<>();
            for (int i = 1; i < lines.size(); i++) {
                String line = lines.get(i);
                int colon = line.indexOf(':');
                if (colon > 0) {
                    String name = line.substring(0, colon).trim().toLowerCase(Locale.ROOT);
                    String value = line.substring(colon + 1).trim();
                    headers.put(name, value);
                }
            }

            String rawPath = target;
            String rawQuery = "";
            int qIdx = target.indexOf('?');
            if (qIdx >= 0) {
                rawPath = target.substring(0, qIdx);
                rawQuery = target.substring(qIdx + 1);
            }

            if (rawPath.startsWith("http://") || rawPath.startsWith("https://")) {
                try {
                    rawPath = new URL(rawPath).getPath();
                } catch (Exception ignored) {
                    sendJsonError(out, "400 Bad Request", "invalid_uri", "HEAD".equals(method));
                    return;
                }
            }

            if (!rawPath.equals(mAuthPrefix) && !rawPath.startsWith(mAuthPrefix + "/")) {
                sendJsonError(out, "403 Forbidden", "forbidden", "HEAD".equals(method));
                return;
            }

            if ("OPTIONS".equals(method)) {
                sendOptionsNoContent(out);
                return;
            }

            boolean isHead = "HEAD".equals(method);
            if (!"GET".equals(method) && !isHead) {
                sendMethodNotAllowed(out);
                return;
            }

            String relPath = rawPath.substring(mAuthPrefix.length());
            if (relPath.startsWith("/api/audio-info/")) {
                String vid = relPath.substring("/api/audio-info/".length());
                handleAudioInfo(out, vid, rawQuery, isHead);
            } else if (relPath.startsWith("/api/audio/")) {
                String vid = relPath.substring("/api/audio/".length());
                handleAudioStream(out, vid, rawQuery, headers, isHead);
            } else {
                sendJsonError(out, "404 Not Found", "not_found", isHead);
            }
        } catch (IOException ignored) {
        } catch (Throwable t) {
            // Protect worker thread from unexpected runtime errors
        } finally {
            closeQuietly(socket);
        }
    }

    private void handleAudioInfo(OutputStream out, String vid, String rawQuery, boolean isHead) throws IOException {
        if (!isValidVideoId(vid)) {
            sendJsonError(out, "400 Bad Request", "invalid_video_id", isHead);
            return;
        }

        Map<String, String> params = parseQueryParams(rawQuery);
        String title = params.get("title");
        String artist = params.get("artist");
        long expDur = parseLongSafe(params.get("expected_duration"), 0L);
        String retryToken = extractRetryToken(params);
        boolean retry = !retryToken.isEmpty();

        if (retry) {
            capRetryParamCacheIfNeeded(System.currentTimeMillis());
            mLastRetryParam.put(vid, new RetryTokenRecord(retryToken, System.currentTimeMillis()));
            evictTrackWindows(vid);
        }

        ResolvedStream entry = resolveWithSingleflight(vid, title, artist, expDur, retry);
        if (entry == null || (!entry.isLocal && !isAllowedUpstreamUrl(entry.url))) {
            if (retry) {
                mLastRetryParam.remove(vid);
            }
            sendJsonError(out, "502 Bad Gateway", "stream_unavailable", isHead);
            return;
        }

        String baseUrl = getBaseUrl();
        String querySuffix = buildQueryWithoutRetry(params);
        String audioUrl = baseUrl + "/api/audio/" + vid + querySuffix;
        String resolvedVid = !entry.resolvedVideoId.isEmpty() ? entry.resolvedVideoId : vid;

        String json = "{\"url\":\"" + escapeJsonString(audioUrl) + "\""
            + ",\"video_id\":\"" + escapeJsonString(resolvedVid) + "\""
            + ",\"duration\":" + entry.durationSec
            + ",\"contentLength\":" + entry.contentLength
            + "}";

        byte[] body = json.getBytes(StandardCharsets.UTF_8);
        StringBuilder hdr = new StringBuilder();
        appendStatusAndCors(hdr, "200 OK");
        hdr.append("Content-Type: application/json; charset=utf-8\r\n");
        hdr.append("Content-Length: ").append(body.length).append("\r\n");
        hdr.append("Cache-Control: no-store\r\n");
        hdr.append("Connection: close\r\n\r\n");
        out.write(hdr.toString().getBytes(StandardCharsets.US_ASCII));
        if (!isHead) {
            out.write(body);
        }
        out.flush();
    }

    private void handleAudioStream(
        OutputStream out,
        String vid,
        String rawQuery,
        Map<String, String> headers,
        boolean isHead
    ) throws IOException {
        if (!isValidVideoId(vid)) {
            sendJsonError(out, "400 Bad Request", "invalid_video_id", isHead);
            return;
        }

        Map<String, String> params = parseQueryParams(rawQuery);
        String title = params.get("title");
        String artist = params.get("artist");
        long expDur = parseLongSafe(params.get("expected_duration"), 0L);
        String retryToken = extractRetryToken(params);
        boolean effectiveRetry = false;
        if (!retryToken.isEmpty()) {
            final long now = System.currentTimeMillis();
            capRetryParamCacheIfNeeded(now);
            final AtomicBoolean shouldBypass = new AtomicBoolean(false);
            mLastRetryParam.compute(vid, (k, prev) -> {
                if (prev == null || !retryToken.equals(prev.token) || (now - prev.handledAtMs) >= RETRY_TOKEN_DEDUP_MS) {
                    shouldBypass.set(true);
                    return new RetryTokenRecord(retryToken, now);
                }
                shouldBypass.set(false);
                return prev;
            });
            effectiveRetry = shouldBypass.get();
            if (effectiveRetry) {
                evictTrackWindows(vid);
            }
        }

        ResolvedStream entry = resolveWithSingleflight(vid, title, artist, expDur, effectiveRetry);
        if (entry == null) {
            if (effectiveRetry) {
                mLastRetryParam.remove(vid);
            }
            sendJsonError(out, "502 Bad Gateway", "stream_unavailable", isHead);
            return;
        }

        if (entry.isLocal && entry.localFile != null && entry.localFile.exists() && entry.localFile.isFile()) {
            serveLocalFile(out, entry, headers.get("range"), isHead);
            return;
        }

        if (!isAllowedUpstreamUrl(entry.url)) {
            sendJsonError(out, "502 Bad Gateway", "invalid_upstream_url", isHead);
            return;
        }

        ResolvedStream activeEntry = entry;
        long total = activeEntry.contentLength;
        boolean healedDuringProbe = false;

        if (total <= 0L) {
            ProbeOutcome probe = probeUpstreamRangeOrPassthrough(activeEntry);
            if (probe == null || probe.statusCode >= 400) {
                if (mBridge != null) {
                    healedDuringProbe = true;
                    evictTrackWindows(vid);
                    mBridge.invalidateStream(vid);
                    ResolvedStream fresh = resolveWithSingleflight(vid, title, artist, expDur, true);
                    if (fresh != null && !fresh.isLocal && isAllowedUpstreamUrl(fresh.url)) {
                        activeEntry = fresh;
                        total = activeEntry.contentLength;
                        if (total <= 0L) {
                            probe = probeUpstreamRangeOrPassthrough(activeEntry);
                        } else {
                            probe = null;
                        }
                    } else {
                        probe = null;
                    }
                }
            }

            if (total <= 0L) {
                if (probe != null && probe.isPassthrough && probe.passthroughConn != null) {
                    servePassthrough(out, probe.passthroughConn, activeEntry, isHead);
                    return;
                }
                if (probe != null && probe.totalLength > 0L) {
                    total = probe.totalLength;
                    activeEntry = withContentLength(activeEntry, total);
                    mResolvedCache.put(vid, new CachedResolvedEntry(activeEntry));
                } else {
                    sendJsonError(out, "502 Bad Gateway", "upstream_probe_failed", isHead);
                    return;
                }
            }
        }

        String rangeHeader = headers.get("range");
        boolean hasRange = rangeHeader != null && !rangeHeader.trim().isEmpty();
        long reqStart = 0L;
        long reqEnd = total - 1L;

        if (hasRange) {
            long[] parsedRange = parseByteRange(rangeHeader, total);
            if (parsedRange == null) {
                sendRangeNotSatisfiable(out, total);
                return;
            }
            reqStart = parsedRange[0];
            reqEnd = parsedRange[1];
        }

        long contentLength = reqEnd - reqStart + 1L;
        StringBuilder hdr = new StringBuilder();
        appendStatusAndCors(hdr, hasRange ? "206 Partial Content" : "200 OK");
        hdr.append("Content-Type: ").append(activeEntry.mimeType).append("\r\n");
        hdr.append("Accept-Ranges: bytes\r\n");
        hdr.append("Content-Length: ").append(contentLength).append("\r\n");
        if (hasRange) {
            hdr.append("Content-Range: bytes ")
                .append(reqStart).append('-').append(reqEnd).append('/').append(total).append("\r\n");
        }
        hdr.append("X-Track-Duration: ").append(activeEntry.durationSec).append("\r\n");
        hdr.append("Cache-Control: no-store\r\n");
        hdr.append("Connection: close\r\n\r\n");

        out.write(hdr.toString().getBytes(StandardCharsets.US_ASCII));
        out.flush();

        if (isHead) {
            return;
        }

        long pos = reqStart;
        boolean healedThisRequest = healedDuringProbe;
        while (pos <= reqEnd) {
            int winIdx = (int) (pos / CHUNK_SIZE);
            long winStart = (long) winIdx * CHUNK_SIZE;
            long streamTotal = (activeEntry.contentLength > 0L)
                ? Math.min(total, activeEntry.contentLength)
                : total;
            long winEnd = Math.min(streamTotal - 1L, winStart + CHUNK_SIZE - 1L);
            int expectedWinLen = (int) (winEnd - winStart + 1L);
            if (expectedWinLen <= 0) {
                break;
            }

            byte[] winData = getCachedWindow(vid, winIdx, activeEntry.url);
            if (winData == null) {
                WindowFetchResult res = fetchAndCacheWindow(
                    vid, winIdx, winStart, winEnd, expectedWinLen, streamTotal, activeEntry
                );
                if (res.data != null) {
                    winData = res.data;
                } else if (!healedThisRequest && mBridge != null) {
                    healedThisRequest = true;
                    evictTrackWindows(vid);
                    mBridge.invalidateStream(vid);
                    ResolvedStream fresh = resolveWithSingleflight(vid, title, artist, expDur, true);
                    if (fresh != null && !fresh.isLocal && isAllowedUpstreamUrl(fresh.url)) {
                        if (fresh.contentLength > 0L && fresh.contentLength != total) {
                            break;
                        }
                        activeEntry = fresh;
                        streamTotal = (activeEntry.contentLength > 0L)
                            ? Math.min(total, activeEntry.contentLength)
                            : total;
                        long retryWinEnd = Math.min(streamTotal - 1L, winStart + CHUNK_SIZE - 1L);
                        int retryExpected = (int) (retryWinEnd - winStart + 1L);
                        if (retryExpected <= 0) {
                            break;
                        }
                        winEnd = retryWinEnd;
                        WindowFetchResult retryRes = fetchAndCacheWindow(
                            vid, winIdx, winStart, retryWinEnd, retryExpected, streamTotal, activeEntry
                        );
                        winData = retryRes.data;
                    }
                }
            }

            if (winData == null) {
                break;
            }

            if (winEnd + 1L < streamTotal) {
                schedulePrefetchIfNeeded(vid, winIdx + 1, streamTotal, activeEntry);
            }

            int offsetInWin = (int) (pos - winStart);
            if (offsetInWin >= winData.length) {
                break;
            }
            int toWrite = (int) Math.min((long) (winData.length - offsetInWin), reqEnd - pos + 1L);
            try {
                out.write(winData, offsetInWin, toWrite);
                out.flush();
            } catch (IOException clientAbort) {
                return;
            }
            pos += toWrite;
        }
    }

    private void serveLocalFile(
        OutputStream out,
        ResolvedStream entry,
        String rangeHeader,
        boolean isHead
    ) throws IOException {
        File file = entry.localFile;
        long total = file.length();
        if (total <= 0L) {
            sendJsonError(out, "404 Not Found", "empty_local_file", isHead);
            return;
        }

        boolean hasRange = rangeHeader != null && !rangeHeader.trim().isEmpty();
        long reqStart = 0L;
        long reqEnd = total - 1L;
        if (hasRange) {
            long[] parsed = parseByteRange(rangeHeader, total);
            if (parsed == null) {
                sendRangeNotSatisfiable(out, total);
                return;
            }
            reqStart = parsed[0];
            reqEnd = parsed[1];
        }

        long contentLength = reqEnd - reqStart + 1L;
        StringBuilder hdr = new StringBuilder();
        appendStatusAndCors(hdr, hasRange ? "206 Partial Content" : "200 OK");
        hdr.append("Content-Type: ").append(entry.mimeType).append("\r\n");
        hdr.append("Accept-Ranges: bytes\r\n");
        hdr.append("Content-Length: ").append(contentLength).append("\r\n");
        if (hasRange) {
            hdr.append("Content-Range: bytes ")
                .append(reqStart).append('-').append(reqEnd).append('/').append(total).append("\r\n");
        }
        hdr.append("X-Track-Duration: ").append(entry.durationSec).append("\r\n");
        hdr.append("Cache-Control: no-store\r\n");
        hdr.append("Connection: close\r\n\r\n");

        out.write(hdr.toString().getBytes(StandardCharsets.US_ASCII));
        out.flush();

        if (isHead) {
            return;
        }

        try (RandomAccessFile raf = new RandomAccessFile(file, "r")) {
            raf.seek(reqStart);
            byte[] buf = new byte[LOCAL_FILE_CHUNK_BYTES];
            long remaining = contentLength;
            while (remaining > 0L) {
                int toRead = (int) Math.min(buf.length, remaining);
                int read = raf.read(buf, 0, toRead);
                if (read == -1) {
                    break;
                }
                try {
                    out.write(buf, 0, read);
                } catch (IOException clientAbort) {
                    return;
                }
                remaining -= read;
            }
            try {
                out.flush();
            } catch (IOException ignored) {}
        }
    }

    private void servePassthrough(
        OutputStream out,
        HttpURLConnection conn,
        ResolvedStream entry,
        boolean isHead
    ) throws IOException {
        try {
            long connLen = conn.getContentLengthLong();
            StringBuilder hdr = new StringBuilder();
            appendStatusAndCors(hdr, "200 OK");
            hdr.append("Content-Type: ").append(entry.mimeType).append("\r\n");
            if (connLen > 0L) {
                hdr.append("Content-Length: ").append(connLen).append("\r\n");
            }
            hdr.append("X-Track-Duration: ").append(entry.durationSec).append("\r\n");
            hdr.append("Cache-Control: no-store\r\n");
            hdr.append("Connection: close\r\n\r\n");
            out.write(hdr.toString().getBytes(StandardCharsets.US_ASCII));
            out.flush();

            if (isHead) {
                return;
            }

            try (InputStream is = conn.getInputStream()) {
                byte[] buf = new byte[LOCAL_FILE_CHUNK_BYTES];
                int n;
                while ((n = is.read(buf)) != -1) {
                    try {
                        out.write(buf, 0, n);
                    } catch (IOException clientAbort) {
                        return;
                    }
                }
                try {
                    out.flush();
                } catch (IOException ignored) {}
            }
        } finally {
            try {
                conn.disconnect();
            } catch (Exception ignored) {}
        }
    }

    private ProbeOutcome probeUpstreamRangeOrPassthrough(ResolvedStream entry) {
        HttpURLConnection conn = null;
        try {
            conn = openUpstreamGetWithRedirects(entry.url, entry.userAgent, "bytes=0-1");
            if (conn == null) {
                return null;
            }
            int code = conn.getResponseCode();
            if (code == 206) {
                String contentRange = conn.getHeaderField("Content-Range");
                long total = parseContentRangeTotal(contentRange);
                conn.disconnect();
                conn = null;
                if (total > 0L) {
                    return new ProbeOutcome(false, total, null, code);
                }
                conn = openUpstreamGetWithRedirects(entry.url, entry.userAgent, null);
                if (conn == null) {
                    return null;
                }
                int fullCode = conn.getResponseCode();
                if (fullCode == HttpURLConnection.HTTP_OK) {
                    HttpURLConnection passthrough = conn;
                    conn = null;
                    return new ProbeOutcome(true, -1L, passthrough, fullCode);
                }
                if (fullCode == 206) {
                    long fullTotal = parseContentRangeTotal(conn.getHeaderField("Content-Range"));
                    conn.disconnect();
                    conn = null;
                    return new ProbeOutcome(false, fullTotal, null, fullCode);
                }
                return new ProbeOutcome(false, -1L, null, fullCode);
            }
            if (code == HttpURLConnection.HTTP_OK) {
                HttpURLConnection passthrough = conn;
                conn = null;
                return new ProbeOutcome(true, -1L, passthrough, code);
            }
            return new ProbeOutcome(false, -1L, null, code);
        } catch (IOException e) {
            return null;
        } finally {
            if (conn != null) {
                try {
                    conn.disconnect();
                } catch (Exception ignored) {}
            }
        }
    }

    private byte[] getCachedWindow(String vid, int winIdx, String streamUrl) {
        CachedWindow cached = mWindowCache.get(vid + ":" + winIdx);
        if (cached != null && cached.streamUrl.equals(streamUrl)) {
            return cached.data;
        }
        return null;
    }

    private void capRetryParamCacheIfNeeded(long nowMs) {
        if (mLastRetryParam.size() > 128) {
            mLastRetryParam.entrySet().removeIf(e -> (nowMs - e.getValue().handledAtMs) >= RETRY_TOKEN_DEDUP_MS);
            if (mLastRetryParam.size() > 128) {
                mLastRetryParam.clear();
            }
        }
    }

    private WindowFetchResult fetchAndCacheWindow(
        String vid,
        int winIdx,
        long winStart,
        long winEnd,
        int expectedWinLen,
        long committedTotal,
        ResolvedStream entry
    ) {
        String winKey = vid + ":" + winIdx;
        Object lock = mWindowLocks.computeIfAbsent(winKey, k -> new Object());
        synchronized (lock) {
            byte[] existing = getCachedWindow(vid, winIdx, entry.url);
            if (existing != null) {
                return new WindowFetchResult(existing);
            }

            for (int attempt = 0; attempt < 2; attempt++) {
                HttpURLConnection conn = null;
                try {
                    String rangeVal = "bytes=" + winStart + "-" + winEnd;
                    conn = openUpstreamGetWithRedirects(entry.url, entry.userAgent, rangeVal);
                    if (conn == null) {
                        return new WindowFetchResult(null);
                    }

                    int code = conn.getResponseCode();
                    if (code >= 400) {
                        return new WindowFetchResult(null);
                    }
                    if (code != 206 && !(code == HttpURLConnection.HTTP_OK && winStart == 0L)) {
                        return new WindowFetchResult(null);
                    }
                    if (code == 206 && committedTotal > 0L) {
                        long parsedTotal = parseContentRangeTotal(conn.getHeaderField("Content-Range"));
                        if (parsedTotal > 0L && parsedTotal != committedTotal) {
                            return new WindowFetchResult(null);
                        }
                    }

                    byte[] buf = new byte[expectedWinLen];
                    int readTotal = 0;
                    try (InputStream is = conn.getInputStream()) {
                        while (readTotal < expectedWinLen) {
                            int n = is.read(buf, readTotal, expectedWinLen - readTotal);
                            if (n == -1) {
                                break;
                            }
                            readTotal += n;
                        }
                    }

                    if (readTotal < expectedWinLen) {
                        continue;
                    }

                    mWindowCache.put(winKey, new CachedWindow(entry.url, buf));
                    return new WindowFetchResult(buf);
                } catch (IOException e) {
                    // Retry transient I/O errors up to attempt < 2
                } finally {
                    if (conn != null) {
                        try {
                            conn.disconnect();
                        } catch (Exception ignored) {}
                    }
                }
            }
            return new WindowFetchResult(null);
        }
    }

    private void schedulePrefetchIfNeeded(
        final String vid,
        final int nextWinIdx,
        final long total,
        final ResolvedStream entry
    ) {
        ExecutorService exec = mPrefetchExecutor;
        if (exec == null || exec.isShutdown()) {
            return;
        }
        if (getCachedWindow(vid, nextWinIdx, entry.url) != null) {
            return;
        }
        final String winKey = vid + ":" + nextWinIdx;
        if (!mPrefetchInFlight.add(winKey)) {
            return;
        }
        try {
            exec.execute(() -> {
                try {
                    if (getCachedWindow(vid, nextWinIdx, entry.url) != null) {
                        return;
                    }
                    long winStart = (long) nextWinIdx * CHUNK_SIZE;
                    if (winStart >= total) {
                        return;
                    }
                    long winEnd = Math.min(total - 1L, winStart + CHUNK_SIZE - 1L);
                    int expectedLen = (int) (winEnd - winStart + 1L);
                    if (expectedLen > 0) {
                        fetchAndCacheWindow(vid, nextWinIdx, winStart, winEnd, expectedLen, total, entry);
                    }
                } finally {
                    mPrefetchInFlight.remove(winKey);
                }
            });
        } catch (RejectedExecutionException ignored) {
            mPrefetchInFlight.remove(winKey);
        }
    }

    private HttpURLConnection openUpstreamGetWithRedirects(
        String urlStr,
        String userAgent,
        String rangeHeader
    ) throws IOException {
        String currentUrl = urlStr;
        String effectiveUa = (userAgent != null && !userAgent.trim().isEmpty()) ? userAgent.trim() : DEFAULT_UA;
        for (int hop = 0; hop <= 3; hop++) {
            if (!isAllowedUpstreamUrl(currentUrl)) {
                return null;
            }
            URL url = new URL(currentUrl);
            HttpURLConnection conn = (HttpURLConnection) url.openConnection();
            conn.setRequestMethod("GET");
            conn.setInstanceFollowRedirects(false);
            conn.setUseCaches(false);
            conn.setConnectTimeout(6000);
            conn.setReadTimeout(12000);
            conn.setRequestProperty("User-Agent", effectiveUa);
            conn.setRequestProperty("Accept-Encoding", "identity");
            if (rangeHeader != null && !rangeHeader.isEmpty()) {
                conn.setRequestProperty("Range", rangeHeader);
            }

            int code;
            try {
                code = conn.getResponseCode();
            } catch (IOException e) {
                try {
                    conn.disconnect();
                } catch (Exception ignored) {}
                throw e;
            }

            if (code == HttpURLConnection.HTTP_MOVED_PERM
                || code == HttpURLConnection.HTTP_MOVED_TEMP
                || code == HttpURLConnection.HTTP_SEE_OTHER
                || code == 307
                || code == 308) {
                if (hop == 3) {
                    conn.disconnect();
                    return null;
                }
                String location = conn.getHeaderField("Location");
                conn.disconnect();
                if (location == null || location.trim().isEmpty()) {
                    return null;
                }
                currentUrl = new URL(url, location.trim()).toString();
                continue;
            }
            return conn;
        }
        return null;
    }

    private ResolvedStream resolveWithSingleflight(
        final String vid,
        final String title,
        final String artist,
        final long expectedDurationSec,
        final boolean bypassCache
    ) {
        StreamBridge bridge = mBridge;
        if (bridge == null) {
            return null;
        }

        if (bypassCache) {
            mResolvedCache.remove(vid);
        } else {
            CachedResolvedEntry cached = mResolvedCache.get(vid);
            if (cached != null) {
                if (!cached.isExpired()) {
                    return cached.stream;
                }
                mResolvedCache.remove(vid);
            }
        }

        final String sfKey = vid + (bypassCache ? ":bypass" : ":normal");
        CompletableFuture<ResolvedStream> created = new CompletableFuture<>();
        CompletableFuture<ResolvedStream> existing = mResolveInFlight.putIfAbsent(sfKey, created);
        if (existing != null) {
            try {
                return existing.get(20L, TimeUnit.SECONDS);
            } catch (Exception ignored) {
                return null;
            }
        }

        try {
            ResolvedStream resolved = bridge.resolveStream(vid, title, artist, expectedDurationSec, bypassCache);
            if (resolved != null && !resolved.isExpired()) {
                mResolvedCache.put(vid, new CachedResolvedEntry(resolved));
            }
            created.complete(resolved);
            return resolved;
        } catch (Throwable t) {
            created.complete(null);
            return null;
        } finally {
            mResolveInFlight.remove(sfKey, created);
        }
    }

    private boolean isAllowedUpstreamUrl(String urlStr) {
        if (urlStr == null) return false;
        String trimmed = urlStr.trim();
        if (trimmed.isEmpty()) return false;
        try {
            URL url = new URL(trimmed);
            if (url.getUserInfo() != null) return false;
            String proto = url.getProtocol();
            String host = url.getHost();
            if (host == null || host.trim().isEmpty()) return false;
            String lowerHost = host.toLowerCase(Locale.ROOT);
            int port = url.getPort();

            if (mAllowInsecureLoopbackForTesting
                && "http".equalsIgnoreCase(proto)
                && ("127.0.0.1".equals(lowerHost) || "localhost".equals(lowerHost))) {
                return port > 0;
            }

            if (!"https".equalsIgnoreCase(proto)) return false;
            if (port != -1 && port != 443) return false;
            return !"localhost".equals(lowerHost)
                && !"127.0.0.1".equals(lowerHost)
                && !"::1".equals(lowerHost)
                && !"[::1]".equals(lowerHost);
        } catch (Exception e) {
            return false;
        }
    }

    private static ResolvedStream withContentLength(ResolvedStream src, long total) {
        return new ResolvedStream(
            src.url,
            src.userAgent,
            src.resolvedVideoId,
            src.mimeType,
            src.durationSec,
            total,
            src.expiresAtMs,
            src.isLocal,
            src.localFile
        );
    }

    private static boolean isValidVideoId(String vid) {
        if (vid == null || vid.length() != 11) return false;
        for (int i = 0; i < 11; i++) {
            char c = vid.charAt(i);
            boolean ok = (c >= 'a' && c <= 'z')
                || (c >= 'A' && c <= 'Z')
                || (c >= '0' && c <= '9')
                || c == '_'
                || c == '-';
            if (!ok) return false;
        }
        return true;
    }

    private static long parseContentRangeTotal(String contentRange) {
        if (contentRange == null) return -1L;
        int slash = contentRange.lastIndexOf('/');
        if (slash < 0 || slash + 1 >= contentRange.length()) return -1L;
        String tail = contentRange.substring(slash + 1).trim();
        if ("*".equals(tail)) return -1L;
        try {
            long val = Long.parseLong(tail);
            return val > 0L ? val : -1L;
        } catch (NumberFormatException e) {
            return -1L;
        }
    }

    private static long[] parseByteRange(String rangeHeader, long total) {
        if (rangeHeader == null || total <= 0L) return null;
        String trimmed = rangeHeader.trim();
        if (!trimmed.toLowerCase(Locale.ROOT).startsWith("bytes=")) {
            return null;
        }
        String spec = trimmed.substring(6).trim();
        int comma = spec.indexOf(',');
        if (comma >= 0) {
            spec = spec.substring(0, comma).trim();
        }
        int dash = spec.indexOf('-');
        if (dash < 0) {
            return null;
        }
        String startStr = spec.substring(0, dash).trim();
        String endStr = spec.substring(dash + 1).trim();
        try {
            long start;
            long end;
            if (startStr.isEmpty()) {
                if (endStr.isEmpty()) return null;
                long suffix = Long.parseLong(endStr);
                if (suffix <= 0L) return null;
                start = Math.max(0L, total - suffix);
                end = total - 1L;
            } else {
                start = Long.parseLong(startStr);
                end = endStr.isEmpty() ? (total - 1L) : Math.min(total - 1L, Long.parseLong(endStr));
            }
            if (start < 0L || start >= total || end < start) {
                return null;
            }
            return new long[] {start, end};
        } catch (NumberFormatException e) {
            return null;
        }
    }

    private static String extractRetryToken(Map<String, String> params) {
        String raw = params.get("retry");
        if (raw == null) return "";
        String trimmed = raw.trim();
        if (trimmed.isEmpty() || "0".equals(trimmed) || "false".equalsIgnoreCase(trimmed)) {
            return "";
        }
        return trimmed;
    }

    private static Map<String, String> parseQueryParams(String rawQuery) {
        Map<String, String> params = new LinkedHashMap<>();
        if (rawQuery == null || rawQuery.isEmpty()) {
            return params;
        }
        String[] pairs = rawQuery.split("&");
        for (String pair : pairs) {
            if (pair.isEmpty()) continue;
            int eq = pair.indexOf('=');
            try {
                if (eq >= 0) {
                    String k = URLDecoder.decode(pair.substring(0, eq), "UTF-8");
                    String v = URLDecoder.decode(pair.substring(eq + 1), "UTF-8");
                    params.put(k, v);
                } else {
                    String k = URLDecoder.decode(pair, "UTF-8");
                    params.put(k, "");
                }
            } catch (Exception ignored) {}
        }
        return params;
    }

    private static String buildQueryWithoutRetry(Map<String, String> params) {
        if (params.isEmpty()) {
            return "";
        }
        StringBuilder sb = new StringBuilder();
        for (Map.Entry<String, String> e : params.entrySet()) {
            if ("retry".equals(e.getKey())) continue;
            try {
                if (sb.length() == 0) sb.append('?');
                else sb.append('&');
                sb.append(URLEncoder.encode(e.getKey(), "UTF-8"));
                sb.append('=');
                sb.append(URLEncoder.encode(e.getValue() != null ? e.getValue() : "", "UTF-8"));
            } catch (Exception ignored) {}
        }
        return sb.toString();
    }

    private static long parseLongSafe(String val, long fallback) {
        if (val == null || val.trim().isEmpty()) return fallback;
        try {
            return Long.parseLong(val.trim());
        } catch (NumberFormatException e) {
            return fallback;
        }
    }

    private static String escapeJsonString(String s) {
        if (s == null) return "";
        StringBuilder sb = new StringBuilder(s.length() + 16);
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            switch (c) {
                case '"':
                    sb.append("\\\"");
                    break;
                case '\\':
                    sb.append("\\\\");
                    break;
                case '\b':
                    sb.append("\\b");
                    break;
                case '\f':
                    sb.append("\\f");
                    break;
                case '\n':
                    sb.append("\\n");
                    break;
                case '\r':
                    sb.append("\\r");
                    break;
                case '\t':
                    sb.append("\\t");
                    break;
                default:
                    if (c < 0x20) {
                        sb.append("\\u00");
                        if (c < 0x10) sb.append('0');
                        sb.append(Integer.toHexString(c));
                    } else {
                        sb.append(c);
                    }
            }
        }
        return sb.toString();
    }

    private static List<String> readHeaderLines(InputStream in) throws IOException {
        List<String> lines = new ArrayList<>();
        ByteArrayOutputStream baos = new ByteArrayOutputStream(128);
        while (lines.size() < 64) {
            baos.reset();
            int b;
            boolean sawAny = false;
            while ((b = in.read()) != -1) {
                sawAny = true;
                if (b == '\n') {
                    break;
                }
                if (b != '\r') {
                    if (baos.size() >= 8192) {
                        throw new IOException("Header line too long");
                    }
                    baos.write(b);
                }
            }
            if (!sawAny && baos.size() == 0) {
                break;
            }
            String line = new String(baos.toByteArray(), StandardCharsets.ISO_8859_1);
            if (line.isEmpty()) {
                break;
            }
            lines.add(line);
        }
        return lines;
    }

    private static void appendStatusAndCors(StringBuilder hdr, String statusLine) {
        hdr.append("HTTP/1.1 ").append(statusLine).append("\r\n");
        hdr.append("Access-Control-Allow-Origin: *\r\n");
        hdr.append("Access-Control-Allow-Methods: GET, HEAD, OPTIONS\r\n");
        hdr.append("Access-Control-Allow-Headers: Range, Content-Type, Accept\r\n");
        hdr.append("Access-Control-Expose-Headers: Content-Range, Content-Length, Accept-Ranges, X-Track-Duration\r\n");
    }

    private static void sendOptionsNoContent(OutputStream out) throws IOException {
        StringBuilder hdr = new StringBuilder();
        appendStatusAndCors(hdr, "204 No Content");
        hdr.append("Content-Length: 0\r\n");
        hdr.append("Connection: close\r\n\r\n");
        out.write(hdr.toString().getBytes(StandardCharsets.US_ASCII));
        out.flush();
    }

    private static void sendMethodNotAllowed(OutputStream out) throws IOException {
        StringBuilder hdr = new StringBuilder();
        appendStatusAndCors(hdr, "405 Method Not Allowed");
        hdr.append("Allow: GET, HEAD, OPTIONS\r\n");
        hdr.append("Content-Length: 0\r\n");
        hdr.append("Connection: close\r\n\r\n");
        out.write(hdr.toString().getBytes(StandardCharsets.US_ASCII));
        out.flush();
    }

    private static void sendRangeNotSatisfiable(OutputStream out, long total) throws IOException {
        StringBuilder hdr = new StringBuilder();
        appendStatusAndCors(hdr, "416 Range Not Satisfiable");
        hdr.append("Accept-Ranges: bytes\r\n");
        hdr.append("Content-Range: bytes */").append(total).append("\r\n");
        hdr.append("Content-Length: 0\r\n");
        hdr.append("Connection: close\r\n\r\n");
        out.write(hdr.toString().getBytes(StandardCharsets.US_ASCII));
        out.flush();
    }

    private static void sendJsonError(OutputStream out, String statusLine, String errorCode, boolean isHead) throws IOException {
        byte[] body = ("{\"error\":\"" + escapeJsonString(errorCode) + "\"}").getBytes(StandardCharsets.UTF_8);
        StringBuilder hdr = new StringBuilder();
        appendStatusAndCors(hdr, statusLine);
        hdr.append("Content-Type: application/json; charset=utf-8\r\n");
        hdr.append("Content-Length: ").append(body.length).append("\r\n");
        hdr.append("Cache-Control: no-store\r\n");
        hdr.append("Connection: close\r\n\r\n");
        out.write(hdr.toString().getBytes(StandardCharsets.US_ASCII));
        if (!isHead) {
            out.write(body);
        }
        out.flush();
    }

    private static void closeQuietly(Socket socket) {
        if (socket != null) {
            try {
                socket.close();
            } catch (IOException ignored) {}
        }
    }

    private static void closeQuietly(ServerSocket serverSocket) {
        if (serverSocket != null) {
            try {
                serverSocket.close();
            } catch (IOException ignored) {}
        }
    }
}
