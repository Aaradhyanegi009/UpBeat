package com.aaradhya.upbeat;

import org.junit.After;
import org.junit.Before;
import org.junit.Test;

import java.io.BufferedInputStream;
import java.io.BufferedOutputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertTrue;

public class UpBeatLocalAudioServerTest {

    private static final int TOTAL_BYTES = (2 * 1024 * 1024) + (512 * 1024); // 2.5 MB
    private static final String TEST_VID = "dQw4w9WgXcQ";

    private byte[] mPayload;
    private FakeUpstreamServer mUpstream;
    private UpBeatLocalAudioServer mProxy;

    @Before
    public void setUp() throws Exception {
        mPayload = new byte[TOTAL_BYTES];
        for (int i = 0; i < TOTAL_BYTES; i++) {
            mPayload[i] = (byte) ((i * 31 + 17) & 0xFF);
        }
        mUpstream = new FakeUpstreamServer(mPayload);
        mUpstream.start();

        mProxy = UpBeatLocalAudioServer.getInstance();
        mProxy.shutdown();
        mProxy.setAllowInsecureLoopbackForTesting(true);
    }

    @After
    public void tearDown() throws Exception {
        if (mProxy != null) {
            mProxy.shutdown();
            mProxy.setAllowInsecureLoopbackForTesting(false);
        }
        if (mUpstream != null) {
            mUpstream.close();
        }
    }

    @Test
    public void unauthorizedPathWithoutCapabilityPrefixReturns403() throws Exception {
        String baseUrl = mProxy.startIfNeeded(new SimpleBridge(mUpstream.url("/v2.m4a"), TOTAL_BYTES, 213L));
        URL base = new URL(baseUrl);
        int port = base.getPort();

        HttpURLConnection noPrefix = (HttpURLConnection) new URL("http://127.0.0.1:" + port + "/api/audio-info/" + TEST_VID).openConnection();
        noPrefix.setRequestMethod("GET");
        assertEquals(403, noPrefix.getResponseCode());
        noPrefix.disconnect();

        HttpURLConnection wrongPrefix = (HttpURLConnection) new URL("http://127.0.0.1:" + port + "/_ub_00000000000000000000000000000000/api/audio/" + TEST_VID).openConnection();
        wrongPrefix.setRequestMethod("GET");
        assertEquals(403, wrongPrefix.getResponseCode());
        wrongPrefix.disconnect();
    }

    @Test
    public void audioInfoReturnsJsonWithExpectedDurationAndAudioUrl() throws Exception {
        final AtomicBoolean sawBypass = new AtomicBoolean(false);
        UpBeatLocalAudioServer.StreamBridge bridge = new UpBeatLocalAudioServer.StreamBridge() {
            @Override
            public UpBeatLocalAudioServer.ResolvedStream resolveStream(
                String videoId,
                String title,
                String artist,
                long expectedDurationSec,
                boolean bypassCache
            ) {
                if (bypassCache) {
                    sawBypass.set(true);
                }
                return new UpBeatLocalAudioServer.ResolvedStream(
                    mUpstream.url("/v2.m4a"),
                    "TestAgent/1.0",
                    videoId,
                    "audio/mp4",
                    expectedDurationSec > 0 ? expectedDurationSec : 213L,
                    TOTAL_BYTES,
                    System.currentTimeMillis() + 600_000L,
                    false,
                    null
                );
            }

            @Override
            public void invalidateStream(String videoId) {}
        };

        String baseUrl = mProxy.startIfNeeded(bridge);
        HttpURLConnection conn = (HttpURLConnection) new URL(
            baseUrl + "/api/audio-info/" + TEST_VID + "?title=Test%20Song&artist=Artist&expected_duration=213&retry=1"
        ).openConnection();
        conn.setRequestMethod("GET");

        assertEquals(200, conn.getResponseCode());
        String body = readUtf8(conn.getInputStream());
        conn.disconnect();

        assertTrue(sawBypass.get());
        assertTrue(body.contains("\"video_id\":\"" + TEST_VID + "\""));
        assertTrue(body.contains("\"duration\":213"));
        assertTrue(body.contains("\"contentLength\":" + TOTAL_BYTES));
        assertTrue(body.contains("\"url\":\"" + baseUrl + "/api/audio/" + TEST_VID));
        assertTrue(!body.contains("retry=1"));
    }

    @Test
    public void audioStreamFetchesAlignedWindowsAndHealsMidStream403() throws Exception {
        mUpstream.setInject403OnV1Window1(true);

        final AtomicInteger resolveNormalCount = new AtomicInteger(0);
        final AtomicInteger resolveBypassCount = new AtomicInteger(0);
        final AtomicInteger invalidateCount = new AtomicInteger(0);

        UpBeatLocalAudioServer.StreamBridge bridge = new UpBeatLocalAudioServer.StreamBridge() {
            @Override
            public UpBeatLocalAudioServer.ResolvedStream resolveStream(
                String videoId,
                String title,
                String artist,
                long expectedDurationSec,
                boolean bypassCache
            ) {
                if (bypassCache) {
                    resolveBypassCount.incrementAndGet();
                    return new UpBeatLocalAudioServer.ResolvedStream(
                        mUpstream.url("/v2.m4a"),
                        "TestAgent/1.0",
                        videoId,
                        "audio/mp4",
                        213L,
                        TOTAL_BYTES,
                        System.currentTimeMillis() + 600_000L,
                        false,
                        null
                    );
                }
                resolveNormalCount.incrementAndGet();
                return new UpBeatLocalAudioServer.ResolvedStream(
                    mUpstream.url("/v1.m4a"),
                    "TestAgent/1.0",
                    videoId,
                    "audio/mp4",
                    213L,
                    TOTAL_BYTES,
                    System.currentTimeMillis() + 600_000L,
                    false,
                    null
                );
            }

            @Override
            public void invalidateStream(String videoId) {
                invalidateCount.incrementAndGet();
            }
        };

        String baseUrl = mProxy.startIfNeeded(bridge);
        HttpURLConnection conn = (HttpURLConnection) new URL(baseUrl + "/api/audio/" + TEST_VID).openConnection();
        conn.setRequestMethod("GET");

        assertEquals(200, conn.getResponseCode());
        assertEquals("bytes", conn.getHeaderField("Accept-Ranges"));
        assertEquals("213", conn.getHeaderField("X-Track-Duration"));
        assertEquals(String.valueOf(TOTAL_BYTES), conn.getHeaderField("Content-Length"));

        byte[] received = readBytes(conn.getInputStream());
        conn.disconnect();

        assertEquals(TOTAL_BYTES, received.length);
        assertArrayEquals(mPayload, received);
        assertEquals(1, resolveNormalCount.get());
        assertEquals(1, invalidateCount.get());
        assertEquals(1, resolveBypassCount.get());

        List<String> v1Ranges = mUpstream.getV1Ranges();
        List<String> v2Ranges = mUpstream.getV2Ranges();
        assertTrue("Expected window 0 request on v1", v1Ranges.contains("bytes=0-1048575"));
        assertTrue("Expected window 1 request on v1", v1Ranges.contains("bytes=1048576-2097151"));
        assertTrue("Expected healed window 1 request on v2", v2Ranges.contains("bytes=1048576-2097151"));
        assertTrue("Expected window 2 request on v2", v2Ranges.contains("bytes=2097152-2621439"));
    }

    @Test
    public void unknownContentLengthProbesRangeAndStreamsFullTrack() throws Exception {
        String baseUrl = mProxy.startIfNeeded(new SimpleBridge(mUpstream.url("/v2.m4a"), -1L, 180L));

        HttpURLConnection conn = (HttpURLConnection) new URL(baseUrl + "/api/audio/" + TEST_VID).openConnection();
        conn.setRequestMethod("GET");

        assertEquals(200, conn.getResponseCode());
        byte[] received = readBytes(conn.getInputStream());
        conn.disconnect();

        assertArrayEquals(mPayload, received);
        assertTrue("Expected initial bytes=0-1 probe", mUpstream.getV2Ranges().contains("bytes=0-1"));
        assertTrue("Expected aligned 1MB window 0", mUpstream.getV2Ranges().contains("bytes=0-1048575"));
    }

    @Test
    public void rangeCrossingWindowBoundaryOptionsAndLocalFileWork() throws Exception {
        String baseUrl = mProxy.startIfNeeded(new SimpleBridge(mUpstream.url("/v2.m4a"), TOTAL_BYTES, 200L));

        // OPTIONS preflight
        HttpURLConnection opt = (HttpURLConnection) new URL(baseUrl + "/api/audio/" + TEST_VID).openConnection();
        opt.setRequestMethod("OPTIONS");
        assertEquals(204, opt.getResponseCode());
        assertEquals("*", opt.getHeaderField("Access-Control-Allow-Origin"));
        opt.disconnect();

        // Range straddling window 0 (..1048575) and window 1 (1048576..)
        int start = 1000000;
        int end = 1100000;
        HttpURLConnection partial = (HttpURLConnection) new URL(baseUrl + "/api/audio/" + TEST_VID).openConnection();
        partial.setRequestMethod("GET");
        partial.setRequestProperty("Range", "bytes=" + start + "-" + end);
        assertEquals(206, partial.getResponseCode());
        assertEquals("bytes " + start + "-" + end + "/" + TOTAL_BYTES, partial.getHeaderField("Content-Range"));
        byte[] slice = readBytes(partial.getInputStream());
        partial.disconnect();

        byte[] expectedSlice = new byte[end - start + 1];
        System.arraycopy(mPayload, start, expectedSlice, 0, expectedSlice.length);
        assertArrayEquals(expectedSlice, slice);

        // 416 Range Not Satisfiable
        HttpURLConnection badRange = (HttpURLConnection) new URL(baseUrl + "/api/audio/" + TEST_VID).openConnection();
        badRange.setRequestMethod("GET");
        badRange.setRequestProperty("Range", "bytes=" + (TOTAL_BYTES + 100) + "-");
        assertEquals(416, badRange.getResponseCode());
        assertEquals("bytes */" + TOTAL_BYTES, badRange.getHeaderField("Content-Range"));
        badRange.disconnect();

        // Local file serving
        File tmpFile = File.createTempFile("upbeat_test_", ".m4a");
        tmpFile.deleteOnExit();
        byte[] localBytes = "LOCAL_AUDIO_PAYLOAD_0123456789".getBytes(StandardCharsets.UTF_8);
        try (FileOutputStream fos = new FileOutputStream(tmpFile)) {
            fos.write(localBytes);
        }
        String localVid = "LocalFile01";
        mProxy.startIfNeeded(new UpBeatLocalAudioServer.StreamBridge() {
            @Override
            public UpBeatLocalAudioServer.ResolvedStream resolveStream(
                String videoId,
                String title,
                String artist,
                long expectedDurationSec,
                boolean bypassCache
            ) {
                return new UpBeatLocalAudioServer.ResolvedStream(
                    tmpFile.toURI().toString(),
                    "TestAgent/1.0",
                    localVid,
                    "audio/mp4",
                    12L,
                    localBytes.length,
                    0L,
                    true,
                    tmpFile
                );
            }

            @Override
            public void invalidateStream(String videoId) {}
        });

        HttpURLConnection localConn = (HttpURLConnection) new URL(baseUrl + "/api/audio/" + localVid).openConnection();
        localConn.setRequestMethod("GET");
        assertEquals(200, localConn.getResponseCode());
        assertArrayEquals(localBytes, readBytes(localConn.getInputStream()));
        localConn.disconnect();
    }

    private static byte[] readBytes(InputStream is) throws IOException {
        ByteArrayOutputStream baos = new ByteArrayOutputStream();
        byte[] buf = new byte[16384];
        int n;
        while ((n = is.read(buf)) != -1) {
            baos.write(buf, 0, n);
        }
        return baos.toByteArray();
    }

    private static String readUtf8(InputStream is) throws IOException {
        return new String(readBytes(is), StandardCharsets.UTF_8);
    }

    private static final class SimpleBridge implements UpBeatLocalAudioServer.StreamBridge {
        private final String mUrl;
        private final long mContentLength;
        private final long mDurationSec;

        SimpleBridge(String url, long contentLength, long durationSec) {
            mUrl = url;
            mContentLength = contentLength;
            mDurationSec = durationSec;
        }

        @Override
        public UpBeatLocalAudioServer.ResolvedStream resolveStream(
            String videoId,
            String title,
            String artist,
            long expectedDurationSec,
            boolean bypassCache
        ) {
            return new UpBeatLocalAudioServer.ResolvedStream(
                mUrl,
                "TestAgent/1.0",
                videoId,
                "audio/mp4",
                mDurationSec,
                mContentLength,
                System.currentTimeMillis() + 600_000L,
                false,
                null
            );
        }

        @Override
        public void invalidateStream(String videoId) {}
    }

    private static final class FakeUpstreamServer {
        private final byte[] mData;
        private final List<String> mV1Ranges = Collections.synchronizedList(new ArrayList<>());
        private final List<String> mV2Ranges = Collections.synchronizedList(new ArrayList<>());
        private volatile boolean mInject403OnV1Window1 = false;
        private volatile boolean mRunning = false;
        private ServerSocket mServerSocket;
        private Thread mAcceptThread;

        FakeUpstreamServer(byte[] data) {
            mData = data;
        }

        void setInject403OnV1Window1(boolean inject) {
            mInject403OnV1Window1 = inject;
        }

        void start() throws IOException {
            mServerSocket = new ServerSocket(0, 64, InetAddress.getByName("127.0.0.1"));
            mRunning = true;
            mAcceptThread = new Thread(() -> {
                while (mRunning && !mServerSocket.isClosed()) {
                    try {
                        final Socket s = mServerSocket.accept();
                        Thread worker = new Thread(() -> handle(s), "fake-upstream-worker");
                        worker.setDaemon(true);
                        worker.start();
                    } catch (IOException e) {
                        if (!mRunning || mServerSocket.isClosed()) break;
                    }
                }
            }, "fake-upstream-accept");
            mAcceptThread.setDaemon(true);
            mAcceptThread.start();
        }

        String url(String path) {
            return "http://127.0.0.1:" + mServerSocket.getLocalPort() + path;
        }

        List<String> getV1Ranges() {
            synchronized (mV1Ranges) {
                return new ArrayList<>(mV1Ranges);
            }
        }

        List<String> getV2Ranges() {
            synchronized (mV2Ranges) {
                return new ArrayList<>(mV2Ranges);
            }
        }

        private void handle(Socket socket) {
            try (Socket s = socket) {
                BufferedInputStream in = new BufferedInputStream(s.getInputStream());
                BufferedOutputStream out = new BufferedOutputStream(s.getOutputStream());
                String requestLine = readLine(in);
                if (requestLine == null || requestLine.isEmpty()) return;
                String[] parts = requestLine.split(" ");
                String path = parts.length >= 2 ? parts[1] : "/";

                String rangeHeader = null;
                String line;
                while ((line = readLine(in)) != null && !line.isEmpty()) {
                    int colon = line.indexOf(':');
                    if (colon > 0) {
                        String name = line.substring(0, colon).trim().toLowerCase(Locale.ROOT);
                        if ("range".equals(name)) {
                            rangeHeader = line.substring(colon + 1).trim();
                        }
                    }
                }

                if ("/v1.m4a".equals(path) && rangeHeader != null) {
                    mV1Ranges.add(rangeHeader);
                } else if ("/v2.m4a".equals(path) && rangeHeader != null) {
                    mV2Ranges.add(rangeHeader);
                }

                long start = 0L;
                long end = mData.length - 1L;
                boolean hasRange = rangeHeader != null && rangeHeader.toLowerCase(Locale.ROOT).startsWith("bytes=");
                if (hasRange) {
                    String spec = rangeHeader.substring(6).trim();
                    int dash = spec.indexOf('-');
                    if (dash >= 0) {
                        String sStr = spec.substring(0, dash).trim();
                        String eStr = spec.substring(dash + 1).trim();
                        start = sStr.isEmpty() ? 0L : Long.parseLong(sStr);
                        end = eStr.isEmpty() ? (mData.length - 1L) : Math.min(mData.length - 1L, Long.parseLong(eStr));
                    }
                }

                if (mInject403OnV1Window1 && "/v1.m4a".equals(path) && start == 1048576L) {
                    byte[] resp = ("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                        .getBytes(StandardCharsets.US_ASCII);
                    out.write(resp);
                    out.flush();
                    return;
                }

                int len = (int) (end - start + 1L);
                StringBuilder hdr = new StringBuilder();
                hdr.append(hasRange ? "HTTP/1.1 206 Partial Content\r\n" : "HTTP/1.1 200 OK\r\n");
                hdr.append("Content-Type: audio/mp4\r\n");
                hdr.append("Content-Length: ").append(len).append("\r\n");
                if (hasRange) {
                    hdr.append("Content-Range: bytes ").append(start).append('-').append(end)
                        .append('/').append(mData.length).append("\r\n");
                }
                hdr.append("Connection: close\r\n\r\n");
                out.write(hdr.toString().getBytes(StandardCharsets.US_ASCII));
                out.write(mData, (int) start, len);
                out.flush();
            } catch (IOException ignored) {}
        }

        private static String readLine(InputStream in) throws IOException {
            ByteArrayOutputStream baos = new ByteArrayOutputStream(128);
            int b;
            boolean saw = false;
            while ((b = in.read()) != -1) {
                saw = true;
                if (b == '\n') break;
                if (b != '\r') baos.write(b);
            }
            if (!saw && baos.size() == 0) return null;
            return new String(baos.toByteArray(), StandardCharsets.ISO_8859_1);
        }

        void close() {
            mRunning = false;
            if (mServerSocket != null) {
                try {
                    mServerSocket.close();
                } catch (IOException ignored) {}
            }
        }
    }
}
