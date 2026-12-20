package com.aaradhya.upbeat;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.ContentResolver;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.ServiceInfo;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.LinearGradient;
import android.graphics.Paint;
import android.graphics.Shader;
import android.media.AudioAttributes;
import android.media.AudioFocusRequest;
import android.media.AudioManager;
import android.media.MediaPlayer;
import android.net.Uri;
import android.net.wifi.WifiManager;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.PowerManager;
import android.os.SystemClock;
import android.support.v4.media.MediaBrowserCompat;
import android.support.v4.media.MediaDescriptionCompat;
import android.support.v4.media.MediaMetadataCompat;
import android.support.v4.media.session.MediaSessionCompat;
import android.support.v4.media.session.PlaybackStateCompat;
import android.util.LruCache;

import androidx.annotation.NonNull;
import androidx.annotation.Nullable;
import androidx.core.app.NotificationCompat;
import androidx.media.MediaBrowserServiceCompat;
import androidx.media.session.MediaButtonReceiver;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * UpBeat v5.3 — Standalone Headless Android Auto Engine & In-Car Music Studio.
 *
 * Key Architecture:
 * 1. 100% Phone-Free Standalone Playback:
 *    Built-in native android.media.MediaPlayer + YouTube InnerTube stream resolver inside
 *    UpBeatMediaService. Works even when the UpBeat phone app is completely closed, swiped
 *    away, or the phone is locked in your pocket. Eliminates "Could not load your selection".
 * 2. Amazon-Music-Style 2-Tab UI ("Home" & "Library"):
 *    - Home Tab:
 *      • "Hot Playlists" Grid (Hindi Latest, Hindi Trendy, English Latest, Japanese Latest,
 *        Fresh Indie, Bollywood Soul Soothers) with branded cover cards.
 *      • "Your Frequent Plays" Grid (1-tap instant play from your favorites/recent tracks).
 *      • "Based on Your Recents" Grid.
 *    - Library Tab:
 *      • "Playlists & Saved" Grid (Liked Songs, My Recent Plays, My Discovery Mix).
 *      • Direct 1-tap Liked Songs list right inside Library.
 */
public class UpBeatMediaService extends MediaBrowserServiceCompat {

    public static final String CHANNEL_ID = "upbeat_playback_channel";
    public static final int NOTIFICATION_ID = 1042;
    private static final String PREFS_NAME = "upbeat_car_prefs";
    private static final String KEY_QUEUE = "car_queue_json";
    private static final String KEY_FAVS = "car_favs_json";
    private static final String KEY_MIXES = "car_mixes_json";
    private static final String KEY_DOWNLOADS = "car_downloads_json";
    private static final String KEY_REPEAT_MODE = "car_repeat_mode";

    private static final int MAX_DOWNLOADS_JSON_CHARS = 512 * 1024;
    private static final int MAX_DOWNLOADS_COUNT = 250;
    private static final String CAR_AUDIO_CACHE_DIR = "car_audio_cache";
    private static final String APP_OFFLINE_AUDIO_DIR = "offline_audio";
    private static final long MIN_CACHED_AUDIO_BYTES = 16 * 1024L;
    private static final long MAX_SINGLE_CACHED_FILE_BYTES = 25 * 1024L * 1024L;
    private static final int MAX_CACHED_AUDIO_FILES = 30;
    private static final long MAX_CACHED_AUDIO_TOTAL_BYTES = 150L * 1024L * 1024L;

    public static final String ACTION_TOGGLE_PLAY = "com.aaradhya.upbeat.ACTION_TOGGLE_PLAY";
    public static final String ACTION_PLAY = "com.aaradhya.upbeat.ACTION_PLAY";
    public static final String ACTION_PAUSE = "com.aaradhya.upbeat.ACTION_PAUSE";
    public static final String ACTION_NEXT = "com.aaradhya.upbeat.ACTION_NEXT";
    public static final String ACTION_PREV = "com.aaradhya.upbeat.ACTION_PREV";
    public static final String ACTION_REWIND = "com.aaradhya.upbeat.ACTION_REWIND";
    public static final String ACTION_FORWARD = "com.aaradhya.upbeat.ACTION_FORWARD";
    public static final String ACTION_STOP = "com.aaradhya.upbeat.ACTION_STOP";

    public static final String ACTION_CUSTOM_TOGGLE_LOOP = "com.aaradhya.upbeat.AA_TOGGLE_LOOP";
    public static final String ACTION_CUSTOM_TOGGLE_LIKE = "com.aaradhya.upbeat.AA_TOGGLE_LIKE";
    public static final String ACTION_CUSTOM_SHUFFLE = "com.aaradhya.upbeat.AA_SHUFFLE";
    public static final String ACTION_CUSTOM_AUTOMIX = "com.aaradhya.upbeat.AA_AUTOMIX";

    // Top-level Android Auto hierarchy (4 Tabs matching UpBeat v7.6.0 phone UI)
    public static final String MEDIA_ID_ROOT = "root";
    public static final String MEDIA_ID_TAB_FORYOU = "tab_foryou";
    public static final String MEDIA_ID_TAB_PLAYLISTS = "tab_playlists";
    public static final String MEDIA_ID_TAB_CHARTS = "tab_charts";
    public static final String MEDIA_ID_TAB_LIBRARY = "tab_library";
    public static final String MEDIA_ID_TAB_HOME = MEDIA_ID_TAB_FORYOU;

    // Library folders
    public static final String MEDIA_ID_LIB_FAVS = "lib_favorites";
    public static final String MEDIA_ID_LIB_QUEUE = "lib_queue";
    public static final String MEDIA_ID_LIB_DOWNLOADS = "lib_downloads";

    // Hot Playlist IDs
    public static final String PL_HINDI_LATEST = "pl_hindi_latest";
    public static final String PL_HINDI_TRENDY = "pl_hindi_trendy";
    public static final String PL_ENGLISH_LATEST = "pl_english_latest";
    public static final String PL_JAPANESE_LATEST = "pl_japanese_latest";
    public static final String PL_INDIE_FRESH = "pl_indie_fresh";
    public static final String PL_BOLLYWOOD_SOUL = "pl_bollywood_soul";

    // Android Auto Content Style Constants
    public static final String CONTENT_STYLE_SUPPORTED = "android.media.browse.CONTENT_STYLE_SUPPORTED";
    public static final String CONTENT_STYLE_BROWSABLE_HINT = "android.media.browse.CONTENT_STYLE_BROWSABLE_HINT";
    public static final String CONTENT_STYLE_PLAYABLE_HINT = "android.media.browse.CONTENT_STYLE_PLAYABLE_HINT";
    public static final String CONTENT_STYLE_GROUP_TITLE_HINT = "android.media.browse.CONTENT_STYLE_GROUP_TITLE_HINT";
    public static final int CONTENT_STYLE_LIST_ITEM = 1;
    public static final int CONTENT_STYLE_GRID_ITEM = 2;
    public static final String SEARCH_SUPPORTED = "android.media.browse.SEARCH_SUPPORTED";

    private static final String YT_ANDROID_UA = "com.google.android.youtube/20.10.38 (Linux; U; Android 14) gzip";
    private static final String VISIONOS_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15";
    private static final String YT_IOS_UA = "com.google.ios.youtube/20.10.4 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X; US)";
    private static final long VISITOR_DATA_TTL_MS = 25 * 60 * 1000L;
    private static final Pattern VISITOR_DATA_PATTERN = Pattern.compile("Cgt[a-zA-Z0-9_-]{10,}");
    private static final Pattern QUERY_TOKEN_PATTERN = Pattern.compile("[\\p{L}\\p{N}]+");
    private static final Pattern JUNK_TITLE_SUFFIX_PATTERN = Pattern.compile(
        "(?i)(\\(|\\[)\\s*(official\\s*(music\\s*)?video|official\\s*audio|lyric(s)?(\\s*video)?|audio|hd|4k|hq|visualizer|full\\s*video|full\\s*song)\\s*(\\)|\\])"
    );

    public static class CarTrack {
        public final String title;
        public final String artist;
        public final String videoId;
        public final String durationText;
        public final String coverUrl;

        public CarTrack(String title, String artist, String videoId) {
            this(title, artist, videoId, "", "");
        }

        public CarTrack(String title, String artist, String videoId, String durationText, String coverUrl) {
            this.title = title != null ? title : "Unknown Track";
            this.artist = artist != null ? artist : "UpBeat";
            this.videoId = videoId != null ? videoId : "";
            this.durationText = durationText != null ? durationText : "";
            this.coverUrl = coverUrl != null ? coverUrl : "";
        }
    }

    public static class HotPlaylistDef {
        public final String id;
        public final String title;
        public final String subtitle;
        public final String badgeTop;
        public final String badgeRibbon;
        public final String badgeColor;
        public final String searchQuery;
        public final String kind;
        public final String coverUrl;
        public final List<CarTrack> tracks = Collections.synchronizedList(new ArrayList<>());

        public HotPlaylistDef(String id, String title, String subtitle, String badgeTop, String badgeRibbon, String badgeColor, String searchQuery, CarTrack[] seedTracks) {
            this(id, title, subtitle, badgeTop, badgeRibbon, badgeColor, searchQuery, "chart", "", seedTracks);
        }

        public HotPlaylistDef(String id, String title, String subtitle, String badgeTop, String badgeRibbon, String badgeColor, String searchQuery, String kind, String coverUrl, CarTrack[] seedTracks) {
            this.id = id;
            this.title = title;
            this.subtitle = subtitle;
            this.badgeTop = badgeTop;
            this.badgeRibbon = badgeRibbon;
            this.badgeColor = badgeColor;
            this.searchQuery = searchQuery != null ? searchQuery : "";
            this.kind = kind != null ? kind : "chart";
            this.coverUrl = coverUrl != null ? coverUrl : "";
            if (seedTracks != null) {
                Collections.addAll(this.tracks, seedTracks);
            }
        }

        public String getHeroVideoId() {
            synchronized (tracks) {
                for (CarTrack t : tracks) {
                    if (t.videoId != null && t.videoId.length() == 11) {
                        return t.videoId;
                    }
                }
            }
            return "";
        }

        public String getHeroCoverUrl() {
            if (coverUrl != null && !coverUrl.isEmpty()) {
                return coverUrl;
            }
            synchronized (tracks) {
                for (CarTrack t : tracks) {
                    if (t.coverUrl != null && !t.coverUrl.isEmpty()) {
                        return t.coverUrl;
                    }
                }
            }
            return "";
        }
    }

    private final Map<String, HotPlaylistDef> mPlaylists = new LinkedHashMap<>();
    // Synced phone collections: Made For You, Daily Top Charts, and User Playlists/Mixes
    private final Map<String, HotPlaylistDef> mForYouMixes = Collections.synchronizedMap(new LinkedHashMap<>());
    private final Map<String, HotPlaylistDef> mSyncedCharts = Collections.synchronizedMap(new LinkedHashMap<>());
    private final Map<String, HotPlaylistDef> mUserMixes = Collections.synchronizedMap(new LinkedHashMap<>());
    private final Map<String, HotPlaylistDef> mMoodPlaylists = Collections.synchronizedMap(new LinkedHashMap<>());
    private final List<CarTrack> mUserFavorites = Collections.synchronizedList(new ArrayList<>());
    private final List<CarTrack> mUserQueue = Collections.synchronizedList(new ArrayList<>());
    private final List<CarTrack> mUserDownloads = Collections.synchronizedList(new ArrayList<>());
    private final List<CarTrack> mActiveCarQueue = Collections.synchronizedList(new ArrayList<>());
    private volatile int mActiveCarQueueIndex = 0;
    private volatile String mRepeatMode = "off";
    private volatile boolean mShuffleEnabled = false;
    private final java.util.concurrent.atomic.AtomicInteger mConsecutivePlaybackErrors = new java.util.concurrent.atomic.AtomicInteger(0);
    private static final int MAX_CONSECUTIVE_PLAYBACK_ERRORS = 4;
    private static final int MAX_STREAM_CACHE_SIZE = 100;
    private volatile boolean mStandalonePrepared = false;
    private volatile long mPendingSeekMs = 0;
    private String currentVideoId = "";
    private String currentQueueTitle = "UpBeat Queue";

    // Standalone Native MediaPlayer for 100% Phone-Free Car Playback
    private MediaPlayer mStandalonePlayer = null;
    private volatile boolean mUsingStandalonePlayer = false;
    private volatile long mLastStandaloneStartTime = 0L;
    private volatile int mPlaybackGeneration = 0;
    private int mLastRetriedPlaybackGen = 0;
    private int mInTrackRetryCount = 0;
    private volatile CarTrack mCurrentCarTrack = null;
    private final Object mPlaybackRetryLock = new Object();
    private volatile boolean mResumeOnFocusGain = false;
    private AudioManager mAudioManager = null;
    private AudioFocusRequest mAudioFocusRequest = null;

    private static final Object sVisitorDataLock = new Object();
    private static volatile String sCachedVisitorData = "";
    private static volatile long sCachedVisitorDataTimestamp = 0L;
    private static volatile File sAppFilesDir = null;
    private static volatile File sAppCacheDir = null;
    private static final ExecutorService sProbeExecutor = Executors.newFixedThreadPool(4);

    private static class StreamCacheEntry {
        final String url;
        final String audioCacheUrl;
        final String resolvedVideoId;
        final long durationSec;
        final long timestamp;
        final boolean isLocal;
        public final String userAgent;
        final long contentLength;
        final long expiresAtMs;
        final String mimeType;

        StreamCacheEntry(String url, long durationSec) {
            this(url, url, "", durationSec, false, YT_ANDROID_UA, -1L, computeExpiresAtMs(url), "audio/mp4");
        }

        StreamCacheEntry(String url, String audioCacheUrl, String resolvedVideoId, long durationSec, boolean isLocal) {
            this(url, audioCacheUrl, resolvedVideoId, durationSec, isLocal, YT_ANDROID_UA, -1L, computeExpiresAtMs(url), "audio/mp4");
        }

        StreamCacheEntry(String url, String audioCacheUrl, String resolvedVideoId, long durationSec, boolean isLocal, String userAgent) {
            this(url, audioCacheUrl, resolvedVideoId, durationSec, isLocal, userAgent, -1L, computeExpiresAtMs(url), "audio/mp4");
        }

        StreamCacheEntry(String url, String audioCacheUrl, String resolvedVideoId, long durationSec, boolean isLocal, String userAgent, long contentLength) {
            this(url, audioCacheUrl, resolvedVideoId, durationSec, isLocal, userAgent, contentLength, computeExpiresAtMs(url), "audio/mp4");
        }

        StreamCacheEntry(
            String url,
            String audioCacheUrl,
            String resolvedVideoId,
            long durationSec,
            boolean isLocal,
            String userAgent,
            long contentLength,
            long expiresAtMs
        ) {
            this(url, audioCacheUrl, resolvedVideoId, durationSec, isLocal, userAgent, contentLength, expiresAtMs, "audio/mp4");
        }

        StreamCacheEntry(
            String url,
            String audioCacheUrl,
            String resolvedVideoId,
            long durationSec,
            boolean isLocal,
            String userAgent,
            long contentLength,
            long expiresAtMs,
            String mimeType
        ) {
            this.url = url;
            this.audioCacheUrl = audioCacheUrl != null ? audioCacheUrl : "";
            this.resolvedVideoId = resolvedVideoId != null ? resolvedVideoId : "";
            this.durationSec = durationSec;
            this.timestamp = System.currentTimeMillis();
            this.isLocal = isLocal;
            this.userAgent = (userAgent != null && !userAgent.trim().isEmpty()) ? userAgent.trim() : YT_ANDROID_UA;
            this.contentLength = contentLength;
            this.expiresAtMs = expiresAtMs;
            this.mimeType = (mimeType != null && !mimeType.trim().isEmpty()) ? mimeType.trim() : "audio/mp4";
        }

        boolean isExpired() {
            return expiresAtMs > 0L && System.currentTimeMillis() >= expiresAtMs;
        }

        private static long computeExpiresAtMs(String urlStr) {
            long now = System.currentTimeMillis();
            long defaultExpiry = now + 20 * 60 * 1000L;
            if (urlStr == null || urlStr.trim().isEmpty()) {
                return defaultExpiry;
            }
            try {
                Uri uri = Uri.parse(urlStr.trim());
                String expParam = uri.getQueryParameter("expire");
                if (expParam != null && !expParam.trim().isEmpty()) {
                    long expireSec = Long.parseLong(expParam.trim());
                    if (expireSec > 0L) {
                        return Math.min(defaultExpiry, expireSec * 1000L - 60000L);
                    }
                }
            } catch (Exception ignored) {}
            return defaultExpiry;
        }
    }

    private static final Map<String, StreamCacheEntry> sStreamCache = new ConcurrentHashMap<>();
    private static final UpBeatLocalAudioServer.StreamBridge sStreamBridge = new UpBeatLocalAudioServer.StreamBridge() {
        @Override
        public UpBeatLocalAudioServer.ResolvedStream resolveStream(
            String videoId,
            String title,
            String artist,
            long expectedDurationSec,
            boolean bypassCache
        ) {
            String durText = expectedDurationSec > 0L
                ? String.format(Locale.US, "%d:%02d", expectedDurationSec / 60L, expectedDurationSec % 60L)
                : "";
            CarTrack track = new CarTrack(
                (title != null && !title.trim().isEmpty()) ? title.trim() : "Unknown Track",
                (artist != null && !artist.trim().isEmpty()) ? artist.trim() : "UpBeat",
                videoId != null ? videoId.trim() : "",
                durText,
                ""
            );
            StreamCacheEntry entry = resolveStreamEntryStatic(track, bypassCache);
            if (entry == null) {
                return null;
            }
            File localFile = null;
            if (entry.isLocal && entry.url != null && !entry.url.isEmpty()) {
                String path = entry.url.startsWith("file://") ? Uri.parse(entry.url).getPath() : entry.url;
                if (path != null && !path.isEmpty()) {
                    localFile = new File(path);
                }
            }
            return new UpBeatLocalAudioServer.ResolvedStream(
                entry.url,
                entry.userAgent,
                entry.resolvedVideoId,
                entry.mimeType,
                entry.durationSec,
                entry.contentLength,
                entry.expiresAtMs,
                entry.isLocal,
                localFile
            );
        }

        @Override
        public void invalidateStream(String videoId) {
            if (videoId == null) return;
            String clean = videoId.trim();
            if (!clean.isEmpty()) {
                sStreamCache.remove(clean);
            }
        }
    };

    public static String ensureLocalAudioProxyStarted(Context appContext) {
        if (appContext != null) {
            Context ctx = appContext.getApplicationContext();
            if (ctx == null) ctx = appContext;
            try {
                File filesDir = ctx.getFilesDir();
                if (filesDir != null) sAppFilesDir = filesDir;
            } catch (Exception ignored) {}
            try {
                File cacheDir = ctx.getCacheDir();
                if (cacheDir != null) sAppCacheDir = cacheDir;
            } catch (Exception ignored) {}
        }
        return UpBeatLocalAudioServer.getInstance().startIfNeeded(sStreamBridge);
    }
    private final Set<String> mActiveAudioDownloads = ConcurrentHashMap.newKeySet();
    private final Object mAudioCacheLock = new Object();
    private final ExecutorService mNetworkExecutor = Executors.newFixedThreadPool(3);
    private final ExecutorService mImageExecutor = Executors.newFixedThreadPool(2);
    private final ExecutorService mAudioCacheExecutor = Executors.newSingleThreadExecutor();
    private final Handler mMainHandler = new Handler(Looper.getMainLooper());

    public static volatile UpBeatMediaService sInstance = null;

    private MediaSessionCompat mMediaSession;
    private PowerManager.WakeLock wakeLock;
    private WifiManager.WifiLock wifiLock;

    private volatile boolean isCurrentlyPlaying = false;
    private volatile boolean mIsForeground = false;
    private volatile long lastUserActionTime = 0;
    private volatile boolean lastUserActionWasPause = false;

    private String currentTitle = "UpBeat";
    private String currentArtist = "Tap any playlist or song to start";
    private String currentArtUrl = "";
    private long currentDurationMs = 0;
    private long currentPositionMs = 0;

    private Bitmap cachedArtworkBitmap = null;
    private String cachedArtworkUrl = "";

    private final LruCache<String, Bitmap> mArtworkCache = new LruCache<>(32);
    private final LruCache<String, Bitmap> mDefaultArtworkCache = new LruCache<>(16);

    private final Runnable mProgressTicker = new Runnable() {
        @Override
        public void run() {
            if (mUsingStandalonePlayer && mStandalonePlayer != null) {
                try {
                    if (mStandalonePlayer.isPlaying()) {
                        currentPositionMs = mStandalonePlayer.getCurrentPosition();
                        int dur = mStandalonePlayer.getDuration();
                        if (dur > 0 && Math.abs(currentDurationMs - dur) > 1500) {
                            currentDurationMs = dur;
                            applyMediaMetadata();
                        }
                        updatePlaybackState(PlaybackStateCompat.STATE_PLAYING, currentPositionMs, true);
                    }
                } catch (Exception ignored) {}
            }
            if (isCurrentlyPlaying && mUsingStandalonePlayer) {
                mMainHandler.postDelayed(this, 1000);
            }
        }
    };

    @Override
    public void onCreate() {
        super.onCreate();
        sInstance = this;
        ensureLocalAudioProxyStarted(getApplicationContext());
        mAudioManager = (AudioManager) getSystemService(Context.AUDIO_SERVICE);
        createNotificationChannel();

        initCuratedPlaylists();
        initMoodPlaylists();
        loadSavedUserLists();

        mMediaSession = new MediaSessionCompat(this, "UpBeatMediaSession");
        mMediaSession.setFlags(
            MediaSessionCompat.FLAG_HANDLES_MEDIA_BUTTONS |
            MediaSessionCompat.FLAG_HANDLES_TRANSPORT_CONTROLS
        );

        Intent mediaButtonIntent = new Intent(Intent.ACTION_MEDIA_BUTTON);
        mediaButtonIntent.setClass(this, MediaButtonReceiver.class);
        int pFlags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            pFlags |= PendingIntent.FLAG_IMMUTABLE;
        }
        PendingIntent mbPendingIntent = PendingIntent.getBroadcast(this, 0, mediaButtonIntent, pFlags);
        mMediaSession.setMediaButtonReceiver(mbPendingIntent);

        mMediaSession.setCallback(new MediaSessionCallback());
        syncMediaSessionRepeatMode();
        syncMediaSessionShuffleMode();
        mMediaSession.setActive(true);
        setSessionToken(mMediaSession.getSessionToken());

        // Seed initial active queue so pressing Play on steering wheel works immediately
        synchronized (mActiveCarQueue) {
            if (!mUserFavorites.isEmpty()) {
                mActiveCarQueue.addAll(mUserFavorites);
                currentQueueTitle = "Liked Songs";
            } else if (!mUserQueue.isEmpty()) {
                mActiveCarQueue.addAll(mUserQueue);
                currentQueueTitle = "Up Next Queue";
            } else if (!mUserDownloads.isEmpty()) {
                mActiveCarQueue.addAll(mUserDownloads);
                currentQueueTitle = "Downloads & Offline";
            } else {
                HotPlaylistDef hindiLatest = mPlaylists.get(PL_HINDI_LATEST);
                if (hindiLatest != null) {
                    mActiveCarQueue.addAll(hindiLatest.tracks);
                    currentQueueTitle = hindiLatest.title;
                }
            }
            if (!mActiveCarQueue.isEmpty()) {
                CarTrack first = mActiveCarQueue.get(0);
                currentTitle = first.title;
                currentArtist = first.artist;
                currentVideoId = first.videoId;
                currentArtUrl = !first.coverUrl.isEmpty()
                    ? first.coverUrl
                    : (!first.videoId.isEmpty() ? "https://i.ytimg.com/vi/" + first.videoId + "/hqdefault.jpg" : "");
                applyMediaMetadata();
            }
            syncActiveCarQueueToMediaSession();
        }

        updatePlaybackState(PlaybackStateCompat.STATE_PAUSED, 0, false);
        ensureForeground(false);

        // Refresh playlists with live YouTube Music tracks in the background
        refreshPlaylistsFromYouTubeAsync();
    }

    private void initMoodPlaylists() {
        mMoodPlaylists.clear();
        mMoodPlaylists.put("mood_energize", new HotPlaylistDef(
            "mood_energize", "Energize", "High Energy Pop & Upbeat Hits", "MOOD", "Energize", "#F59E0B",
            "high energy upbeat pop hits songs", "mood", "", null));
        mMoodPlaylists.put("mood_chill", new HotPlaylistDef(
            "mood_chill", "Chill & Late Night", "Acoustic, Chill & Indie Vibes", "MOOD", "Chill", "#3B82F6",
            "late night chill acoustic hindi english indie songs", "mood", "", null));
        mMoodPlaylists.put("mood_focus", new HotPlaylistDef(
            "mood_focus", "Deep Focus", "Ambient, Instrumental & Study Flow", "MOOD", "Focus", "#10B981",
            "deep focus instrumental ambient study music", "mood", "", null));
        mMoodPlaylists.put("mood_workout", new HotPlaylistDef(
            "mood_workout", "Workout & Pump", "Adrenaline & Gym Anthems", "MOOD", "Workout", "#EF4444",
            "high energy workout gym bollywood punjabi edm songs", "mood", "", null));
        mMoodPlaylists.put("mood_party", new HotPlaylistDef(
            "mood_party", "Party & Dance", "Club Bangers & Party Anthems", "MOOD", "Party", "#EC4899",
            "bollywood punjabi dance party hit songs", "mood", "", null));
        mMoodPlaylists.put("mood_romantic", new HotPlaylistDef(
            "mood_romantic", "Romantic Duets", "Soulful Love Songs & Classics", "MOOD", "Romance", "#F43F5E",
            "romantic hindi love songs arijit singh duets", "mood", "", null));
    }

    private void initCuratedPlaylists() {
        mPlaylists.clear();

        // 1. Hindi Latest Songs
        mPlaylists.put(PL_HINDI_LATEST, new HotPlaylistDef(
            PL_HINDI_LATEST,
            "Hindi Latest Songs",
            "Fresh Bollywood & New Releases",
            "Fresh",
            "Hindi",
            "#F59E0B",
            "new hindi songs 2025 2026 bollywood hits",
            new CarTrack[]{
                new CarTrack("Aaj Ki Raat (Stree 2)", "Sachin-Jigar & Madhubanti Bagchi", "XtZTpxnrHAc"),
                new CarTrack("Tauba Tauba", "Karan Aujla", "N6_EvGT0ZfM"),
                new CarTrack("Sajni (Laapataa Ladies)", "Arijit Singh & Ram Sampath", "Ys6iPqfvmI0"),
                new CarTrack("Aayi Nai (Stree 2)", "Sachin-Jigar & Pawan Singh", "gcYGwcUmjZo"),
                new CarTrack("O Maahi (Dunki)", "Arijit Singh & Pritam", "qnQCd_nZn_g"),
                new CarTrack("Satranga (Animal)", "Arijit Singh", "YCwP7X42wfw"),
                new CarTrack("Teri Baaton Mein Aisa Uljha Jiya", "Raghav & Tanishk Bagchi", "YEp76bA-6rA"),
                new CarTrack("Akhiyaan Gulaab", "Mitraz", "lLM6pPrrAvQ"),
                new CarTrack("Pehle Bhi Main", "Vishal Mishra", "9cHq63r1vHQ"),
                new CarTrack("Chaleya (Jawan)", "Arijit Singh & Shilpa Rao", "V_jp5_VAzXk"),
                new CarTrack("Soulmate", "Badshah & Arijit Singh", "z-PUf6k552I"),
                new CarTrack("Khoobsurat (Stree 2)", "Vishal Mishra & Sachin-Jigar", "eUwS1KJhQAc")
            }
        ));

        // 2. Hindi Trendy Songs
        mPlaylists.put(PL_HINDI_TRENDY, new HotPlaylistDef(
            PL_HINDI_TRENDY,
            "Hindi Trendy Songs",
            "Hot Right Now • Viral Chartbusters",
            "Hot Right Now",
            "Hindi",
            "#F97316",
            "trending hindi songs viral hits",
            new CarTrack[]{
                new CarTrack("Millionaire", "Yo Yo Honey Singh", "yleXPEPJIgI"),
                new CarTrack("Husn", "Anuv Jain", "_deqdZmKzyg"),
                new CarTrack("Illuminati (Aavesham)", "Sushin Shyam & Dabzee", "S1jo8K4kDJc"),
                new CarTrack("Hass Hass", "Diljit Dosanjh & Sia", "OhNCUgJXgK0"),
                new CarTrack("Softly", "Karan Aujla & Ikky", "U4qD41gPQMU"),
                new CarTrack("One Love", "Shubh", "1FdMm_O7it8"),
                new CarTrack("Heeriye", "Jasleen Royal & Arijit Singh", "4VwtfInG-LU"),
                new CarTrack("Tu Hai Kahan", "AUR", "Y5m3FAxatX4"),
                new CarTrack("The Punjaabban Song", "Gippy Grewal & Zahrah S Khan", "8oGgAtB-6vA"),
                new CarTrack("Ainvayi Ainvayi", "Salim Merchant & Sunidhi Chauhan", "14tCx65hmXQ"),
                new CarTrack("Kalaastar", "Yo Yo Honey Singh", "sSdhhkA9gCo"),
                new CarTrack("Winning Speech", "Karan Aujla", "0DS5jYQeiw0")
            }
        ));

        // 3. English Latest Songs
        mPlaylists.put(PL_ENGLISH_LATEST, new HotPlaylistDef(
            PL_ENGLISH_LATEST,
            "English Latest Songs",
            "Global Top Pop & Chart Hits",
            "Hot Right Now",
            "English",
            "#06B6D4",
            "latest english pop songs top hits",
            new CarTrack[]{
                new CarTrack("Die With A Smile", "Lady Gaga & Bruno Mars", "DlFXDl_ROAM"),
                new CarTrack("Espresso", "Sabrina Carpenter", "kIft-LUHHVA"),
                new CarTrack("APT.", "ROSÉ & Bruno Mars", "DiTd771WumE"),
                new CarTrack("BIRDS OF A FEATHER", "Billie Eilish", "WKZO-CWeOVA"),
                new CarTrack("Timeless", "The Weeknd & Playboi Carti", "a4O-abCXsfA"),
                new CarTrack("Lose Control", "Teddy Swims", "AeedWEyMYYo"),
                new CarTrack("Beautiful Things", "Benson Boone", "eLhSxOAaWmg"),
                new CarTrack("Blinding Lights", "The Weeknd", "J7p4bzqLvCw"),
                new CarTrack("Starboy", "The Weeknd & Daft Punk", "3_g2un5M350"),
                new CarTrack("STAY", "The Kid LAROI & Justin Bieber", "XfEMj-z3TtA"),
                new CarTrack("Night Changes", "One Direction", "8BiLurrzFRw"),
                new CarTrack("Story of My Life", "One Direction", "8M3Vlnu_i3c")
            }
        ));

        // 4. Japanese Latest Songs
        mPlaylists.put(PL_JAPANESE_LATEST, new HotPlaylistDef(
            PL_JAPANESE_LATEST,
            "Japanese Latest Songs",
            "J-Pop, Viral & Anime Anthems",
            "Trending",
            "Japanese",
            "#F43F5E",
            "japanese latest songs jpop hits",
            new CarTrack[]{
                new CarTrack("Idol (アイドル)", "YOASOBI", "m9SMT5ipbxk"),
                new CarTrack("Bling-Bang-Bang-Born", "Creepy Nuts", "6gMBmZ28Xg4"),
                new CarTrack("Shinunoga E-Wa", "Fujii Kaze", "3zh9Wb1KuW8"),
                new CarTrack("Yoru ni Kakeru (夜に駆ける)", "YOASOBI", "by4SYYWlhEs"),
                new CarTrack("KICK BACK", "Kenshi Yonezu", "NMA_isZYsYQ"),
                new CarTrack("SPECIALZ", "King Gnu", "5RaU8K8sLTM"),
                new CarTrack("Ao no Sumika", "Tatsuya Kitani", "65xX7zyr-fA"),
                new CarTrack("Suzume (すずめ)", "RADWIMPS", "9LW9DpmhrPE"),
                new CarTrack("Odoriko (踊り子)", "Vaundy", "CnlMTBwsBHs"),
                new CarTrack("Renai Circulation", "Kana Hanazawa", "F8xpmTmdf6o"),
                new CarTrack("Unravel", "TK from Ling tosite sigure", "C0ppulkmXPw"),
                new CarTrack("Gurenge (紅蓮華)", "LiSA", "TqyfmFaZlqw")
            }
        ));

        // 5. Fresh Indie & Acoustic
        mPlaylists.put(PL_INDIE_FRESH, new HotPlaylistDef(
            PL_INDIE_FRESH,
            "Fresh Indie",
            "Anuv Jain, Prateek Kuhad & Indie",
            "Fresh",
            "Indie",
            "#EAB308",
            "indian indie latest songs anuv jain prateek kuhad",
            new CarTrack[]{
                new CarTrack("Jo Tum Mere Ho", "Anuv Jain", "usvVGXFIpTM"),
                new CarTrack("Baarishein", "Anuv Jain", "tYqZK7bq5Bs"),
                new CarTrack("Choo Lo", "The Local Train", "opwZ_PJ-F_E"),
                new CarTrack("Co2", "Prateek Kuhad", "6FewJvQDTmA"),
                new CarTrack("Samjho Na", "Aditya Rikhari", "aaYtQCmn_HQ"),
                new CarTrack("Lamhey", "Anubha Bajaj", "XQPQ6JsLrSE"),
                new CarTrack("Gul", "Anuv Jain", "Kh49Zqa84IE"),
                new CarTrack("Kasoor", "Prateek Kuhad", "iAQcOfKO8CM"),
                new CarTrack("Aaoge Tum Kabhi", "The Local Train", "79Yc9gN3TPM"),
                new CarTrack("Faasle", "Aditya Rikhari", "zP9n2ZAS28Q")
            }
        ));

        // 6. Bollywood Soul Soothers (Based on Recents)
        mPlaylists.put(PL_BOLLYWOOD_SOUL, new HotPlaylistDef(
            PL_BOLLYWOOD_SOUL,
            "Bollywood Soul Soothers",
            "Arijit Singh, Shreya Ghoshal & Classics",
            "Rediscover",
            "Soul",
            "#8B5CF6",
            "bollywood romantic soul songs arijit singh shreya ghoshal",
            new CarTrack[]{
                new CarTrack("Tum Hi Ho", "Arijit Singh", "fsiPzT50ZiM"),
                new CarTrack("Kesariya", "Arijit Singh & Pritam", "NJAv_7lHUIU"),
                new CarTrack("Apna Bana Le", "Arijit Singh & Sachin-Jigar", "YALvuUpY_b0"),
                new CarTrack("Agar Tum Saath Ho", "Alka Yagnik & Arijit Singh", "FOA9iyxsW_A"),
                new CarTrack("Tujh Mein Rab Dikhta Hai", "Roop Kumar Rathod", "3E1NLVzDZ_Y"),
                new CarTrack("Tere Hawaale", "Arijit Singh & Shilpa Rao", "Z0VbANbyH2o"),
                new CarTrack("Raataan Lambiyan", "Jubin Nautiyal & Asees Kaur", "Dm6YRJHy64c"),
                new CarTrack("Shayad", "Arijit Singh & Pritam", "EQxEms7gnqs"),
                new CarTrack("Tum Se Hi", "Mohit Chauhan & Pritam", "I94fhjQ-U30"),
                new CarTrack("Zara Sa", "KK & Pritam", "zv-tbc4F818")
            }
        ));
    }

    private void loadSavedUserLists() {
        try {
            SharedPreferences prefs = getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
            mRepeatMode = normalizeRepeatMode(prefs.getString(KEY_REPEAT_MODE, "off"));
            parseJsonToTrackList(prefs.getString(KEY_FAVS, "[]"), mUserFavorites);
            parseJsonToTrackList(prefs.getString(KEY_QUEUE, "[]"), mUserQueue);
            parseDownloadsJson(prefs.getString(KEY_DOWNLOADS, "[]"), mUserDownloads);
            parseMixes(prefs.getString(KEY_MIXES, "[]"));
        } catch (Exception ignored) {}
    }

    private static String normalizeRepeatMode(String mode) {
        if ("one".equalsIgnoreCase(mode)) return "one";
        if ("all".equalsIgnoreCase(mode)) return "all";
        return "off";
    }

    /** Looks up a built-in chart, mood, For You card, synced chart, or user playlist/mix. */
    private HotPlaylistDef findPlaylist(String id) {
        if (id == null) return null;
        HotPlaylistDef pl = mForYouMixes.get(id);
        if (pl != null) return pl;
        pl = mSyncedCharts.get(id);
        if (pl != null) return pl;
        pl = mUserMixes.get(id);
        if (pl != null) return pl;
        pl = mPlaylists.get(id);
        if (pl != null) return pl;
        return mMoodPlaylists.get(id);
    }

    private List<HotPlaylistDef> getForYouMixes() {
        synchronized (mForYouMixes) {
            return new ArrayList<>(mForYouMixes.values());
        }
    }

    private List<HotPlaylistDef> getSyncedCharts() {
        synchronized (mSyncedCharts) {
            return new ArrayList<>(mSyncedCharts.values());
        }
    }

    private List<HotPlaylistDef> getUserMixes() {
        synchronized (mUserMixes) {
            return new ArrayList<>(mUserMixes.values());
        }
    }

    /** JSON: [{ id, title, subtitle, kind, query, cover, tracks: [{ title, artist, video_id, thumbnail, duration_text }] }] */
    private void parseMixes(String json) {
        Map<String, HotPlaylistDef> nextForYou = new LinkedHashMap<>();
        Map<String, HotPlaylistDef> nextCharts = new LinkedHashMap<>();
        Map<String, HotPlaylistDef> nextUser = new LinkedHashMap<>();
        try {
            JSONArray arr = new JSONArray(json);
            for (int i = 0; i < arr.length() && i < 36; i++) {
                JSONObject obj = arr.getJSONObject(i);
                String title = obj.optString("title", "").trim();
                if (title.isEmpty()) continue;
                String kind = obj.optString("kind", "mix").trim().toLowerCase();
                String query = obj.optString("query", "").trim();
                String cover = obj.optString("cover", "").trim();
                JSONArray trackArr = obj.optJSONArray("tracks");
                List<CarTrack> tracks = new ArrayList<>();
                parseJsonToTrackList(trackArr != null ? trackArr.toString() : "[]", tracks);

                if (tracks.isEmpty() && query.isEmpty()) continue;

                String subtitle = obj.optString("subtitle", tracks.isEmpty() ? "Curated Mix" : (tracks.size() + " songs")).trim();
                if ("foryou".equals(kind)) {
                    String id = "fy_" + i;
                    nextForYou.put(id, new HotPlaylistDef(
                        id, title, subtitle, "FOR YOU", "Curated", "#F43F5E",
                        query.isEmpty() ? title : query, "foryou", cover, tracks.toArray(new CarTrack[0])
                    ));
                } else if ("chart".equals(kind)) {
                    String id = "ch_" + i;
                    nextCharts.put(id, new HotPlaylistDef(
                        id, title, subtitle, "DAILY CHART", "Top Chart", "#E11D48",
                        query.isEmpty() ? title : query, "chart", cover, tracks.toArray(new CarTrack[0])
                    ));
                } else {
                    boolean isAi = "mix".equals(kind);
                    String id = "umix_" + i;
                    nextUser.put(id, new HotPlaylistDef(
                        id, title, subtitle, isAi ? "AI MIX" : "PLAYLIST",
                        tracks.size() + " songs", isAi ? "#F43F5E" : "#3F3F46",
                        query, kind, cover, tracks.toArray(new CarTrack[0])
                    ));
                }
            }
        } catch (Exception ignored) {}
        synchronized (mForYouMixes) {
            mForYouMixes.clear();
            mForYouMixes.putAll(nextForYou);
        }
        synchronized (mSyncedCharts) {
            mSyncedCharts.clear();
            mSyncedCharts.putAll(nextCharts);
        }
        synchronized (mUserMixes) {
            mUserMixes.clear();
            mUserMixes.putAll(nextUser);
        }
    }

    private List<CarTrack> getSyncedDownloads() {
        synchronized (mUserDownloads) {
            return new ArrayList<>(mUserDownloads);
        }
    }

    private static boolean parseDownloadsJson(String json, List<CarTrack> target) {
        if (json == null || json.length() > MAX_DOWNLOADS_JSON_CHARS) {
            return false;
        }
        String trimmed = json.trim();
        if (trimmed.isEmpty() || !trimmed.startsWith("[")) {
            return false;
        }
        List<CarTrack> parsed = new ArrayList<>();
        Set<String> seen = new java.util.HashSet<>();
        try {
            JSONArray arr = new JSONArray(trimmed);
            for (int i = 0; i < arr.length() && parsed.size() < MAX_DOWNLOADS_COUNT; i++) {
                JSONObject obj = arr.optJSONObject(i);
                if (obj == null) continue;
                String title = obj.optString("title", "").trim();
                if (title.isEmpty()) continue;
                String artist = obj.optString("artist", "UpBeat").trim();
                if (artist.isEmpty()) artist = "UpBeat";
                String vid = obj.optString("video_id", "").trim();
                String thumb = obj.optString("thumbnail", "").trim();
                String durText = obj.optString("duration_text", "").trim();
                if (vid.isEmpty()) {
                    int viIdx = thumb.indexOf("/vi/");
                    if (viIdx >= 0 && thumb.length() >= viIdx + 15) {
                        vid = thumb.substring(viIdx + 4, viIdx + 15);
                    }
                }
                if (title.length() > 256) title = title.substring(0, 256);
                if (artist.length() > 256) artist = artist.substring(0, 256);
                if (durText.length() > 32) durText = durText.substring(0, 32);
                if (thumb.length() > 512) thumb = "";
                String dedupeKey = isValidVideoId(vid)
                    ? ("v:" + vid)
                    : ("t:" + title.toLowerCase(Locale.ROOT) + "|" + artist.toLowerCase(Locale.ROOT));
                if (!seen.add(dedupeKey)) continue;
                parsed.add(new CarTrack(title, artist, vid, durText, thumb));
            }
        } catch (Exception e) {
            return false;
        }
        if (target != null) {
            synchronized (target) {
                target.clear();
                target.addAll(parsed);
            }
        }
        return true;
    }

    private static String serializeTrackListToJson(List<CarTrack> tracks) {
        JSONArray arr = new JSONArray();
        if (tracks != null) {
            for (int i = 0; i < tracks.size() && i < MAX_DOWNLOADS_COUNT; i++) {
                CarTrack t = tracks.get(i);
                if (t == null) continue;
                try {
                    JSONObject o = new JSONObject();
                    o.put("title", t.title);
                    o.put("artist", t.artist);
                    o.put("video_id", t.videoId);
                    o.put("thumbnail", t.coverUrl);
                    o.put("duration_text", t.durationText);
                    arr.put(o);
                } catch (Exception ignored) {}
            }
        }
        return arr.toString();
    }

    private void parseJsonToTrackList(String json, List<CarTrack> target) {
        synchronized (target) {
            target.clear();
            try {
                JSONArray arr = new JSONArray(json);
                for (int i = 0; i < arr.length(); i++) {
                    JSONObject obj = arr.getJSONObject(i);
                    String title = obj.optString("title", "").trim();
                    String artist = obj.optString("artist", "UpBeat").trim();
                    String vid = obj.optString("video_id", "").trim();
                    String thumb = obj.optString("thumbnail", "").trim();
                    String durText = obj.optString("duration_text", "").trim();
                    if (vid.isEmpty()) {
                        int viIdx = thumb.indexOf("/vi/");
                        if (viIdx >= 0 && thumb.length() >= viIdx + 15) {
                            vid = thumb.substring(viIdx + 4, viIdx + 15);
                        }
                    }
                    if (!title.isEmpty()) {
                        target.add(new CarTrack(title, artist, vid, durText, thumb));
                    }
                }
            } catch (Exception ignored) {}
        }
    }

    /**
     * Background enrichment: queries YouTube Music InnerTube for fresh tracks and appends
     * new releases to the curated playlists without blocking initial 0ms browse response.
     */
    private void refreshPlaylistsFromYouTubeAsync() {
        mNetworkExecutor.submit(() -> {
            for (HotPlaylistDef pl : mPlaylists.values()) {
                try {
                    List<CarTrack> fresh = searchYouTubeMusicTracksNative(pl.searchQuery, 8);
                    if (!fresh.isEmpty()) {
                        boolean changed = false;
                        synchronized (pl.tracks) {
                            for (CarTrack ft : fresh) {
                                boolean exists = false;
                                for (CarTrack existing : pl.tracks) {
                                    if (existing.videoId.equals(ft.videoId)
                                        || existing.title.equalsIgnoreCase(ft.title)) {
                                        exists = true;
                                        break;
                                    }
                                }
                                if (!exists && pl.tracks.size() < 22) {
                                    pl.tracks.add(ft);
                                    changed = true;
                                }
                            }
                        }
                        if (changed) {
                            notifyChildrenChanged(pl.id);
                        }
                    }
                } catch (Exception ignored) {}
            }
        });
    }

    // =========================================================================
    // Native Standalone Audio Engine (Works with Phone App Closed / Locked)
    // =========================================================================

    private final AudioManager.OnAudioFocusChangeListener mAudioFocusChangeListener = focusChange -> {
        if (!mUsingStandalonePlayer) {
            return;
        }
        if (Looper.myLooper() == Looper.getMainLooper()) {
            handleStandaloneAudioFocusChange(focusChange);
        } else {
            mMainHandler.post(() -> handleStandaloneAudioFocusChange(focusChange));
        }
    };

    private void handleStandaloneAudioFocusChange(int focusChange) {
        if (!mUsingStandalonePlayer) {
            return;
        }
        switch (focusChange) {
            case AudioManager.AUDIOFOCUS_LOSS:
                mResumeOnFocusGain = false;
                pauseStandaloneOrApp();
                break;
            case AudioManager.AUDIOFOCUS_LOSS_TRANSIENT:
                mResumeOnFocusGain = isCurrentlyPlaying;
                pauseStandaloneOrApp();
                break;
            case AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK:
                if (mStandalonePlayer != null) {
                    try {
                        mStandalonePlayer.setVolume(0.25f, 0.25f);
                    } catch (Exception ignored) {}
                }
                break;
            case AudioManager.AUDIOFOCUS_GAIN:
                if (mStandalonePlayer != null) {
                    try {
                        mStandalonePlayer.setVolume(1.0f, 1.0f);
                    } catch (Exception ignored) {}
                }
                if (mResumeOnFocusGain) {
                    mResumeOnFocusGain = false;
                    resumeStandaloneOrApp();
                }
                break;
            default:
                break;
        }
    }

    private boolean requestAudioFocus() {
        if (mAudioManager == null) return true;
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                if (mAudioFocusRequest == null) {
                    AudioAttributes attrs = new AudioAttributes.Builder()
                        .setUsage(AudioAttributes.USAGE_MEDIA)
                        .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC)
                        .build();
                    mAudioFocusRequest = new AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN)
                        .setAudioAttributes(attrs)
                        .setAcceptsDelayedFocusGain(true)
                        .setOnAudioFocusChangeListener(mAudioFocusChangeListener)
                        .build();
                }
                int res = mAudioManager.requestAudioFocus(mAudioFocusRequest);
                if (res == AudioManager.AUDIOFOCUS_REQUEST_GRANTED) {
                    return true;
                }
                if (res == AudioManager.AUDIOFOCUS_REQUEST_DELAYED) {
                    mResumeOnFocusGain = true;
                }
                return false;
            } else {
                int res = mAudioManager.requestAudioFocus(
                    mAudioFocusChangeListener,
                    AudioManager.STREAM_MUSIC,
                    AudioManager.AUDIOFOCUS_GAIN
                );
                if (res == AudioManager.AUDIOFOCUS_REQUEST_GRANTED) {
                    return true;
                }
                if (res == AudioManager.AUDIOFOCUS_REQUEST_DELAYED) {
                    mResumeOnFocusGain = true;
                }
                return false;
            }
        } catch (Exception e) {
            return true;
        }
    }

    private void abandonAudioFocus() {
        mResumeOnFocusGain = false;
        if (mAudioManager == null) return;
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                if (mAudioFocusRequest != null) {
                    mAudioManager.abandonAudioFocusRequest(mAudioFocusRequest);
                }
            } else {
                mAudioManager.abandonAudioFocus(mAudioFocusChangeListener);
            }
        } catch (Exception ignored) {}
    }

    private void playQueueAtIndex(List<CarTrack> sourceList, int startIndex) {
        playQueueAtIndex(sourceList, startIndex, "UpBeat Queue");
    }

    private void playQueueAtIndex(List<CarTrack> sourceList, int startIndex, String queueTitle) {
        mConsecutivePlaybackErrors.set(0);
        synchronized (mActiveCarQueue) {
            mActiveCarQueue.clear();
            if (sourceList != null && !sourceList.isEmpty()) {
                mActiveCarQueue.addAll(sourceList);
            }
            if (mActiveCarQueue.isEmpty()) {
                HotPlaylistDef def = mPlaylists.get(PL_HINDI_LATEST);
                if (def != null) mActiveCarQueue.addAll(def.tracks);
            }
            if (mActiveCarQueue.isEmpty()) return;

            if (queueTitle != null && !queueTitle.trim().isEmpty()) {
                currentQueueTitle = queueTitle.trim();
            }
            mActiveCarQueueIndex = Math.max(0, Math.min(startIndex, mActiveCarQueue.size() - 1));
            syncActiveCarQueueToMediaSession();
            CarTrack track = mActiveCarQueue.get(mActiveCarQueueIndex);
            playCarTrackStandalone(track);
            prefetchNextTrackAsync();
        }
    }

    private boolean isWebViewPlaybackActive() {
        return MainActivity.sInstance != null && !mUsingStandalonePlayer;
    }

    private int findTrackIndexInList(List<CarTrack> list, String videoId, String title, String artist) {
        if (list == null || list.isEmpty()) return -1;
        String normVid = videoId != null ? videoId.trim() : "";
        String normTitle = title != null ? title.trim() : "";
        String normArtist = artist != null ? artist.trim() : "";
        if (!normVid.isEmpty()) {
            for (int i = 0; i < list.size(); i++) {
                CarTrack t = list.get(i);
                if (normVid.equals(t.videoId)) {
                    return i;
                }
            }
        }
        if (!normTitle.isEmpty()) {
            for (int i = 0; i < list.size(); i++) {
                CarTrack t = list.get(i);
                if (normTitle.equalsIgnoreCase(t.title != null ? t.title.trim() : "")) {
                    if (normArtist.isEmpty() || normArtist.equalsIgnoreCase(t.artist != null ? t.artist.trim() : "")) {
                        return i;
                    }
                }
            }
            for (int i = 0; i < list.size(); i++) {
                CarTrack t = list.get(i);
                if (normTitle.equalsIgnoreCase(t.title != null ? t.title.trim() : "")) {
                    return i;
                }
            }
        }
        return -1;
    }

    private void syncActiveCarQueueToMediaSession() {
        if (mMediaSession == null) return;
        final List<MediaSessionCompat.QueueItem> qItems = new ArrayList<>();
        final String titleCopy = currentQueueTitle;
        synchronized (mActiveCarQueue) {
            int total = mActiveCarQueue.size();
            int start = 0;
            if (total > 40) {
                start = Math.max(0, Math.min(mActiveCarQueueIndex - 5, total - 40));
            }
            int end = Math.min(total, start + 40);
            for (int i = start; i < end; i++) {
                CarTrack t = mActiveCarQueue.get(i);
                MediaDescriptionCompat.Builder desc = new MediaDescriptionCompat.Builder()
                    .setMediaId(!t.videoId.isEmpty() ? t.videoId : ("q_" + i))
                    .setTitle(t.title)
                    .setSubtitle(t.artist)
                    .setIconUri(UpBeatArtProvider.buildYtThumbUri(t.videoId, t.title, t.coverUrl));
                qItems.add(new MediaSessionCompat.QueueItem(desc.build(), (long) i));
            }
        }
        if (Looper.myLooper() == Looper.getMainLooper()) {
            mMediaSession.setQueue(qItems);
            mMediaSession.setQueueTitle(titleCopy);
        } else {
            mMainHandler.post(() -> {
                if (mMediaSession != null) {
                    mMediaSession.setQueue(qItems);
                    mMediaSession.setQueueTitle(titleCopy);
                }
            });
        }
    }

    private void syncMediaSessionRepeatMode() {
        if (mMediaSession == null) return;
        if ("one".equals(mRepeatMode)) {
            mMediaSession.setRepeatMode(PlaybackStateCompat.REPEAT_MODE_ONE);
        } else if ("all".equals(mRepeatMode)) {
            mMediaSession.setRepeatMode(PlaybackStateCompat.REPEAT_MODE_ALL);
        } else {
            mMediaSession.setRepeatMode(PlaybackStateCompat.REPEAT_MODE_NONE);
        }
    }

    private void syncMediaSessionShuffleMode() {
        if (mMediaSession == null) return;
        mMediaSession.setShuffleMode(
            mShuffleEnabled ? PlaybackStateCompat.SHUFFLE_MODE_ALL : PlaybackStateCompat.SHUFFLE_MODE_NONE
        );
    }

    private void toggleLoopOneFromCar() {
        String next = "one".equals(mRepeatMode) ? "off" : "one";
        mRepeatMode = next;
        getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            .edit().putString(KEY_REPEAT_MODE, next).apply();
        syncMediaSessionRepeatMode();
        updatePlaybackState(
            isCurrentlyPlaying ? PlaybackStateCompat.STATE_PLAYING : PlaybackStateCompat.STATE_PAUSED,
            currentPositionMs,
            isCurrentlyPlaying
        );
        if (MainActivity.sInstance != null) {
            MainActivity.sInstance.dispatchCarAction("toggle_loop", next);
        }
    }

    private boolean isCurrentTrackLiked() {
        synchronized (mUserFavorites) {
            for (CarTrack t : mUserFavorites) {
                if (currentVideoId != null && !currentVideoId.isEmpty() && currentVideoId.equals(t.videoId)) {
                    return true;
                }
                if (currentTitle != null && !currentTitle.isEmpty() && currentTitle.equalsIgnoreCase(t.title)) {
                    return true;
                }
            }
        }
        return false;
    }

    private void toggleLikeCurrentTrack() {
        if (currentTitle == null || currentTitle.isEmpty() || "UpBeat".equals(currentTitle)) return;
        synchronized (mUserFavorites) {
            int foundIdx = -1;
            for (int i = 0; i < mUserFavorites.size(); i++) {
                CarTrack t = mUserFavorites.get(i);
                if ((currentVideoId != null && !currentVideoId.isEmpty() && currentVideoId.equals(t.videoId))
                    || currentTitle.equalsIgnoreCase(t.title)) {
                    foundIdx = i;
                    break;
                }
            }
            if (foundIdx >= 0) {
                mUserFavorites.remove(foundIdx);
            } else {
                mUserFavorites.add(0, new CarTrack(currentTitle, currentArtist, currentVideoId, "", currentArtUrl));
            }
            try {
                JSONArray arr = new JSONArray();
                for (CarTrack t : mUserFavorites) {
                    JSONObject o = new JSONObject();
                    o.put("title", t.title);
                    o.put("artist", t.artist);
                    o.put("video_id", t.videoId);
                    o.put("thumbnail", t.coverUrl);
                    o.put("duration_text", t.durationText);
                    arr.put(o);
                }
                getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                    .edit().putString(KEY_FAVS, arr.toString()).apply();
            } catch (Exception ignored) {}
        }
        notifyAllBrowserTabs();
        updatePlaybackState(
            isCurrentlyPlaying ? PlaybackStateCompat.STATE_PLAYING : PlaybackStateCompat.STATE_PAUSED,
            currentPositionMs,
            isCurrentlyPlaying
        );
        if (MainActivity.sInstance != null) {
            MainActivity.sInstance.dispatchCarAction("toggle_like", currentVideoId != null ? currentVideoId : "");
        }
    }

    private void shuffleCurrentQueueFromCar() {
        mShuffleEnabled = true;
        syncMediaSessionShuffleMode();
        synchronized (mActiveCarQueue) {
            if (mActiveCarQueue.size() > 1) {
                CarTrack curr = (mActiveCarQueueIndex >= 0 && mActiveCarQueueIndex < mActiveCarQueue.size())
                    ? mActiveCarQueue.get(mActiveCarQueueIndex)
                    : null;
                List<CarTrack> rest = new ArrayList<>();
                for (int i = 0; i < mActiveCarQueue.size(); i++) {
                    if (curr == null || i != mActiveCarQueueIndex) {
                        rest.add(mActiveCarQueue.get(i));
                    }
                }
                Collections.shuffle(rest);
                mActiveCarQueue.clear();
                if (curr != null) {
                    mActiveCarQueue.add(curr);
                }
                mActiveCarQueue.addAll(rest);
                mActiveCarQueueIndex = 0;
                syncActiveCarQueueToMediaSession();
            }
        }
        updatePlaybackState(
            isCurrentlyPlaying ? PlaybackStateCompat.STATE_PLAYING : PlaybackStateCompat.STATE_PAUSED,
            currentPositionMs,
            isCurrentlyPlaying
        );
        if (isWebViewPlaybackActive()) {
            MainActivity.sInstance.dispatchCarAction("toggle_shuffle", "on");
        } else {
            prefetchNextTrackAsync();
        }
    }

    private void startRadioAutomixFromCar(final boolean playImmediately) {
        final String baseTitle = (currentTitle != null && !"UpBeat".equals(currentTitle)) ? currentTitle : "";
        final String baseArtist = currentArtist != null ? currentArtist : "";
        final String query = (!baseTitle.isEmpty())
            ? (baseTitle + " " + baseArtist + " mix")
            : "latest hindi english hit songs mix";
        final CarTrack anchorTrack;
        synchronized (mActiveCarQueue) {
            anchorTrack = (!mActiveCarQueue.isEmpty() && mActiveCarQueueIndex < mActiveCarQueue.size())
                ? mActiveCarQueue.get(mActiveCarQueueIndex)
                : null;
        }
        mNetworkExecutor.submit(() -> {
            List<CarTrack> found = searchYouTubeMusicTracksNative(query, 15);
            if (found.isEmpty()) return;
            mMainHandler.post(() -> {
                if (playImmediately) {
                    playQueueAtIndex(found, 0, "Automix Radio");
                    return;
                }
                synchronized (mActiveCarQueue) {
                    List<CarTrack> nextList = new ArrayList<>();
                    if (anchorTrack != null) nextList.add(anchorTrack);
                    for (CarTrack cand : found) {
                        if (anchorTrack != null && cand.videoId.equals(anchorTrack.videoId)) continue;
                        nextList.add(cand);
                    }
                    mActiveCarQueue.clear();
                    mActiveCarQueue.addAll(nextList);
                    mActiveCarQueueIndex = 0;
                    currentQueueTitle = "Automix Radio";
                    syncActiveCarQueueToMediaSession();
                }
                prefetchNextTrackAsync();
            });
        });
    }

    private void skipNextTrackFromCar() {
        mConsecutivePlaybackErrors.set(0);
        if (isWebViewPlaybackActive()) {
            lastUserActionTime = SystemClock.elapsedRealtime();
            lastUserActionWasPause = false;
            MainActivity.sInstance.dispatchCarAction("next", "");
            return;
        }
        playNextInCarQueue(true);
    }

    private void skipPrevTrackFromCar() {
        mConsecutivePlaybackErrors.set(0);
        long posMs = currentPositionMs;
        if (mUsingStandalonePlayer && mStandalonePlayer != null) {
            try {
                posMs = mStandalonePlayer.getCurrentPosition();
            } catch (Exception ignored) {}
        }
        if (posMs > 3000) {
            seekStandaloneOrApp(0);
            return;
        }
        if (isWebViewPlaybackActive()) {
            lastUserActionTime = SystemClock.elapsedRealtime();
            lastUserActionWasPause = false;
            MainActivity.sInstance.dispatchCarAction("prev", "");
            return;
        }
        playNextInCarQueue(false);
    }

    private void handleStandalonePlaybackFailure(final int gen) {
        if (gen != mPlaybackGeneration) return;
        if (currentVideoId != null && !currentVideoId.isEmpty()) {
            sStreamCache.remove(currentVideoId);
            UpBeatLocalAudioServer.getInstance().evictTrackWindows(currentVideoId);
        }
        int errCount = mConsecutivePlaybackErrors.incrementAndGet();
        int queueSize;
        synchronized (mActiveCarQueue) {
            queueSize = mActiveCarQueue.size();
        }
        int retryCap = Math.min(MAX_CONSECUTIVE_PLAYBACK_ERRORS, Math.max(1, queueSize));
        if (errCount < retryCap) {
            playNextInCarQueue(true);
            return;
        }
        mUsingStandalonePlayer = false;
        isCurrentlyPlaying = false;
        releaseStandalonePlayer();
        releaseLocks();
        updatePlaybackStateWithError("Unable to play audio. Check network connection.");
        notifyNotification();
    }

    private void playNextInCarQueue(boolean forward) {
        synchronized (mActiveCarQueue) {
            if (mActiveCarQueue.isEmpty()) {
                if (!mUserFavorites.isEmpty()) {
                    mActiveCarQueue.addAll(mUserFavorites);
                } else if (!mUserDownloads.isEmpty()) {
                    mActiveCarQueue.addAll(mUserDownloads);
                } else {
                    HotPlaylistDef def = mPlaylists.get(PL_HINDI_LATEST);
                    if (def != null) mActiveCarQueue.addAll(def.tracks);
                }
            }
            if (mActiveCarQueue.isEmpty()) return;

            if (forward) {
                mActiveCarQueueIndex = (mActiveCarQueueIndex + 1) % mActiveCarQueue.size();
            } else {
                mActiveCarQueueIndex = (mActiveCarQueueIndex - 1 + mActiveCarQueue.size()) % mActiveCarQueue.size();
            }
            CarTrack nextTrack = mActiveCarQueue.get(mActiveCarQueueIndex);
            playCarTrackStandalone(nextTrack);
            prefetchNextTrackAsync();
        }
    }

    private void prefetchNextTrackAsync() {
        final CarTrack nextTrack;
        synchronized (mActiveCarQueue) {
            if (mActiveCarQueue.size() <= 1) return;
            int nextIdx = (mActiveCarQueueIndex + 1) % mActiveCarQueue.size();
            nextTrack = mActiveCarQueue.get(nextIdx);
        }
        if (nextTrack == null) return;
        mNetworkExecutor.submit(() -> {
            try {
                resolveStreamEntryNative(nextTrack);
            } catch (Exception ignored) {}
        });
    }

    /**
     * Resolves and plays a CarTrack directly inside UpBeatMediaService using Android's
     * hardware MediaPlayer. Works 100% independently of MainActivity / WebView.
     */
    private void playCarTrackStandalone(final CarTrack track) {
        if (track == null) return;
        final int gen = ++mPlaybackGeneration;
        mCurrentCarTrack = track;
        mUsingStandalonePlayer = true;
        mLastStandaloneStartTime = SystemClock.elapsedRealtime();
        isCurrentlyPlaying = true;
        lastUserActionTime = SystemClock.elapsedRealtime();
        lastUserActionWasPause = false;

        // If MainActivity happens to be open, pause its WebView <audio> so there is never double audio
        if (MainActivity.sInstance != null) {
            MainActivity.sInstance.dispatchCarAction("pause", "");
        }

        // Immediate optimistic UI update on car screen
        currentTitle = track.title;
        currentArtist = track.artist;
        currentVideoId = track.videoId != null ? track.videoId : "";
        currentArtUrl = !track.coverUrl.isEmpty()
            ? track.coverUrl
            : (!currentVideoId.isEmpty() ? "https://i.ytimg.com/vi/" + currentVideoId + "/hqdefault.jpg" : "");
        currentPositionMs = 0;
        cachedArtworkBitmap = createDefaultArtwork(currentTitle);
        if (!currentArtUrl.isEmpty()) {
            loadArtworkBitmapAsync(currentArtUrl);
        }

        mMediaSession.setActive(true);
        applyMediaMetadata();
        updatePlaybackState(PlaybackStateCompat.STATE_BUFFERING, 0, true);
        ensureForeground(true);
        acquireLocks();
        notifyNotification();

        mNetworkExecutor.submit(() -> {
            StreamCacheEntry entry = resolveStreamEntryNative(track);
            if (gen != mPlaybackGeneration) return;

            if (entry == null || entry.url == null || entry.url.isEmpty()) {
                mMainHandler.post(() -> handleStandalonePlaybackFailure(gen));
                return;
            }

            mMainHandler.post(() -> {
                if (gen != mPlaybackGeneration) return;
                if ((currentVideoId == null || currentVideoId.isEmpty()) && !entry.resolvedVideoId.isEmpty()) {
                    currentVideoId = entry.resolvedVideoId;
                }
                String targetVid = isValidVideoId(track.videoId) ? track.videoId.trim() : entry.resolvedVideoId;
                startNativeMediaPlayer(entry, track, targetVid, gen);
            });
        });
    }

    private void startNativeMediaPlayer(final StreamCacheEntry entry, final String trackVideoId, final int gen) {
        startNativeMediaPlayer(entry, mCurrentCarTrack, trackVideoId, gen);
    }

    private void startNativeMediaPlayer(final StreamCacheEntry entry, @Nullable final CarTrack track, final String trackVideoId, final int gen) {
        startNativeMediaPlayer(entry, track, trackVideoId, gen, 0);
    }

    private void startNativeMediaPlayer(final StreamCacheEntry entry, @Nullable final CarTrack track, final String trackVideoId, final int gen, final long resumeSeekMs) {
        if (entry == null || entry.url == null || entry.url.isEmpty()) {
            handleStandalonePlaybackFailure(gen);
            return;
        }
        final String streamUrl = entry.url;
        final boolean isLocalFile = entry.isLocal || streamUrl.startsWith("file://") || streamUrl.startsWith("/");
        try {
            releaseStandalonePlayer();
            final boolean initialFocusGranted = requestAudioFocus();
            mStandalonePrepared = false;
            mPendingSeekMs = resumeSeekMs > 1500 ? resumeSeekMs : 0;

            MediaPlayer mp = new MediaPlayer();
            mStandalonePlayer = mp;

            AudioAttributes attrs = new AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_MEDIA)
                .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC)
                .build();
            mp.setAudioAttributes(attrs);
            mp.setWakeMode(getApplicationContext(), PowerManager.PARTIAL_WAKE_LOCK);

            if (isLocalFile) {
                String localPath = streamUrl.startsWith("file://") ? Uri.parse(streamUrl).getPath() : streamUrl;
                if (localPath == null || localPath.isEmpty()) {
                    handleStandalonePlaybackFailure(gen);
                    return;
                }
                mp.setDataSource(localPath);
            } else if (isValidVideoId(trackVideoId)) {
                putStreamCacheEntry(trackVideoId, entry);
                String localBase = ensureLocalAudioProxyStarted(getApplicationContext());
                String proxyUrl = localBase + "/api/audio/" + trackVideoId;
                mp.setDataSource(getApplicationContext(), Uri.parse(proxyUrl));
            } else {
                Map<String, String> headers = new HashMap<>();
                String effectiveUa = (entry.userAgent != null && !entry.userAgent.trim().isEmpty())
                    ? entry.userAgent.trim()
                    : YT_ANDROID_UA;
                headers.put("User-Agent", effectiveUa);
                mp.setDataSource(getApplicationContext(), Uri.parse(streamUrl), headers);
            }

            if (entry.durationSec > 0) {
                currentDurationMs = entry.durationSec * 1000;
                applyMediaMetadata();
            }

            mp.setOnPreparedListener(player -> {
                if (gen != mPlaybackGeneration) return;
                mStandalonePrepared = true;
                mConsecutivePlaybackErrors.set(0);
                int durMs = player.getDuration();
                if (durMs > 0) {
                    currentDurationMs = durMs;
                }
                long startPos = mPendingSeekMs;
                mPendingSeekMs = 0;
                if (startPos > 0) {
                    try {
                        player.seekTo((int) startPos);
                    } catch (Exception ignored) {
                        startPos = 0;
                    }
                }
                if (initialFocusGranted || requestAudioFocus()) {
                    player.start();
                    isCurrentlyPlaying = true;
                    currentPositionMs = Math.max(0, startPos);
                    applyMediaMetadata();
                    updatePlaybackState(PlaybackStateCompat.STATE_PLAYING, currentPositionMs, true);
                    notifyNotification();
                    mMainHandler.removeCallbacks(mProgressTicker);
                    mMainHandler.postDelayed(mProgressTicker, 1000);
                } else {
                    isCurrentlyPlaying = false;
                    currentPositionMs = Math.max(0, startPos);
                    releaseLocks();
                    applyMediaMetadata();
                    updatePlaybackState(PlaybackStateCompat.STATE_PAUSED, currentPositionMs, false);
                    notifyNotification();
                }

                if (isLocalFile && isValidVideoId(trackVideoId)) {
                    touchCachedAudioFile(trackVideoId);
                }
            });

            mp.setOnCompletionListener(player -> {
                if (gen != mPlaybackGeneration) return;
                long posMs = currentPositionMs;
                try {
                    posMs = Math.max(posMs, player.getCurrentPosition());
                } catch (Exception ignored) {}
                if (currentDurationMs > 60000L && posMs > 3000L && posMs < currentDurationMs - 15000L) {
                    currentPositionMs = posMs;
                    if (tryInTrackBypassCacheRetry(entry, track, trackVideoId, gen)) {
                        return;
                    }
                }
                if ("one".equals(mRepeatMode)) {
                    try {
                        player.seekTo(0);
                        player.start();
                        currentPositionMs = 0;
                        isCurrentlyPlaying = true;
                        applyMediaMetadata();
                        updatePlaybackState(PlaybackStateCompat.STATE_PLAYING, 0, true);
                        notifyNotification();
                        return;
                    } catch (Exception ignored) {}
                    synchronized (mActiveCarQueue) {
                        if (!mActiveCarQueue.isEmpty() && mActiveCarQueueIndex < mActiveCarQueue.size()) {
                            playCarTrackStandalone(mActiveCarQueue.get(mActiveCarQueueIndex));
                            return;
                        }
                    }
                }
                playNextInCarQueue(true);
            });

            mp.setOnInfoListener((player, what, extra) -> {
                if (gen != mPlaybackGeneration) return false;
                if (what == MediaPlayer.MEDIA_INFO_BUFFERING_START) {
                    long pos = currentPositionMs;
                    try {
                        pos = Math.max(pos, player.getCurrentPosition());
                    } catch (Exception ignored) {}
                    currentPositionMs = pos;
                    updatePlaybackState(PlaybackStateCompat.STATE_BUFFERING, pos, isCurrentlyPlaying);
                } else if (what == MediaPlayer.MEDIA_INFO_BUFFERING_END) {
                    long pos = currentPositionMs;
                    try {
                        pos = Math.max(pos, player.getCurrentPosition());
                    } catch (Exception ignored) {}
                    currentPositionMs = pos;
                    updatePlaybackState(
                        isCurrentlyPlaying ? PlaybackStateCompat.STATE_PLAYING : PlaybackStateCompat.STATE_PAUSED,
                        pos,
                        isCurrentlyPlaying
                    );
                }
                return false;
            });

            mp.setOnErrorListener((player, what, extra) -> {
                if (gen != mPlaybackGeneration) return true;
                handleNativePlayerError(entry, track, trackVideoId, isLocalFile, gen);
                return true;
            });

            mp.prepareAsync();
        } catch (Exception e) {
            handleNativePlayerError(entry, track, trackVideoId, isLocalFile, gen);
        }
    }

    private void handleNativePlayerError(final StreamCacheEntry entry, @Nullable final CarTrack track, final String trackVideoId, final boolean isLocalFile, final int gen) {
        if (gen != mPlaybackGeneration) return;
        if (!isLocalFile && tryLocalFallbackPlayback(entry.durationSec, track, trackVideoId, gen)) {
            return;
        }
        if (isLocalFile && isValidVideoId(trackVideoId)) {
            deleteServiceCachedAudioFile(trackVideoId);
        }
        if (tryInTrackBypassCacheRetry(entry, track, trackVideoId, gen)) {
            return;
        }
        handleStandalonePlaybackFailure(gen);
    }

    private boolean claimInTrackRetry(int gen) {
        synchronized (mPlaybackRetryLock) {
            if (gen != mPlaybackGeneration) {
                return false;
            }
            if (mLastRetriedPlaybackGen != gen) {
                mLastRetriedPlaybackGen = gen;
                mInTrackRetryCount = 0;
            }
            if (mInTrackRetryCount >= 2) {
                return false;
            }
            mInTrackRetryCount++;
            return true;
        }
    }

    private boolean tryInTrackBypassCacheRetry(final StreamCacheEntry failedEntry, @Nullable final CarTrack track, final String trackVideoId, final int gen) {
        if (!claimInTrackRetry(gen)) {
            return false;
        }
        final long resumePosMs = currentPositionMs;
        releaseStandalonePlayer();
        updatePlaybackState(PlaybackStateCompat.STATE_BUFFERING, resumePosMs, true);

        final String vidForCache = isValidVideoId(trackVideoId)
            ? trackVideoId.trim()
            : (failedEntry != null && isValidVideoId(failedEntry.resolvedVideoId) ? failedEntry.resolvedVideoId : "");
        if (!vidForCache.isEmpty()) {
            sStreamCache.remove(vidForCache);
            UpBeatLocalAudioServer.getInstance().evictTrackWindows(vidForCache);
        }
        if (failedEntry != null && !failedEntry.resolvedVideoId.isEmpty()) {
            sStreamCache.remove(failedEntry.resolvedVideoId);
            UpBeatLocalAudioServer.getInstance().evictTrackWindows(failedEntry.resolvedVideoId);
        }
        if (currentVideoId != null && !currentVideoId.isEmpty()) {
            sStreamCache.remove(currentVideoId);
            UpBeatLocalAudioServer.getInstance().evictTrackWindows(currentVideoId);
        }

        final CarTrack retryTrack = (track != null)
            ? track
            : new CarTrack(currentTitle, currentArtist, vidForCache);
        if (retryTrack.videoId != null && !retryTrack.videoId.trim().isEmpty()) {
            String trimmedRetryVid = retryTrack.videoId.trim();
            sStreamCache.remove(trimmedRetryVid);
            UpBeatLocalAudioServer.getInstance().evictTrackWindows(trimmedRetryVid);
        }

        try {
            mNetworkExecutor.submit(() -> {
                StreamCacheEntry freshEntry = resolveStreamEntryNative(retryTrack, true);
                if (gen != mPlaybackGeneration) return;
                if (freshEntry == null || freshEntry.url == null || freshEntry.url.isEmpty()) {
                    mMainHandler.post(() -> handleStandalonePlaybackFailure(gen));
                    return;
                }
                mMainHandler.post(() -> {
                    if (gen != mPlaybackGeneration) return;
                    if ((currentVideoId == null || currentVideoId.isEmpty()) && !freshEntry.resolvedVideoId.isEmpty()) {
                        currentVideoId = freshEntry.resolvedVideoId;
                    }
                    String targetVid = isValidVideoId(retryTrack.videoId)
                        ? retryTrack.videoId.trim()
                        : freshEntry.resolvedVideoId;
                    startNativeMediaPlayer(freshEntry, retryTrack, targetVid, gen, resumePosMs);
                });
            });
            return true;
        } catch (Exception ignored) {
            return false;
        }
    }

    private boolean tryLocalFallbackPlayback(long durationSec, @Nullable CarTrack track, String trackVideoId, int gen) {
        if (!isValidVideoId(trackVideoId)) return false;
        File localFallback = findCachedAudioFile(trackVideoId);
        if (localFallback == null) return false;
        StreamCacheEntry fallbackEntry = new StreamCacheEntry(
            Uri.fromFile(localFallback).toString(),
            "",
            trackVideoId,
            durationSec,
            true
        );
        startNativeMediaPlayer(fallbackEntry, track, trackVideoId, gen);
        return true;
    }

    private void releaseStandalonePlayer() {
        mMainHandler.removeCallbacks(mProgressTicker);
        mStandalonePrepared = false;
        mPendingSeekMs = 0;
        if (mStandalonePlayer != null) {
            try {
                if (mStandalonePlayer.isPlaying()) {
                    mStandalonePlayer.stop();
                }
            } catch (Exception ignored) {}
            try {
                mStandalonePlayer.reset();
                mStandalonePlayer.release();
            } catch (Exception ignored) {}
            mStandalonePlayer = null;
        }
        abandonAudioFocus();
    }

    private void resumeStandaloneOrApp() {
        mResumeOnFocusGain = false;
        mConsecutivePlaybackErrors.set(0);
        isCurrentlyPlaying = true;
        lastUserActionTime = SystemClock.elapsedRealtime();
        lastUserActionWasPause = false;
        ensureForeground(true);
        acquireLocks();

        if (mUsingStandalonePlayer && mStandalonePlayer != null && mStandalonePrepared) {
            try {
                if (!requestAudioFocus()) {
                    isCurrentlyPlaying = false;
                    releaseLocks();
                    updatePlaybackState(PlaybackStateCompat.STATE_PAUSED, currentPositionMs, false);
                    notifyNotification();
                    return;
                }
                mStandalonePlayer.start();
                currentPositionMs = mStandalonePlayer.getCurrentPosition();
                updatePlaybackState(PlaybackStateCompat.STATE_PLAYING, currentPositionMs, true);
                notifyNotification();
                mMainHandler.removeCallbacks(mProgressTicker);
                mMainHandler.postDelayed(mProgressTicker, 1000);
                return;
            } catch (Exception ignored) {}
        }

        // If no track is loaded yet in standalone player, start playing active queue at index
        if (MainActivity.sInstance == null || mUsingStandalonePlayer) {
            synchronized (mActiveCarQueue) {
                if (!mActiveCarQueue.isEmpty()) {
                    playCarTrackStandalone(mActiveCarQueue.get(mActiveCarQueueIndex));
                    return;
                }
            }
        }

        updatePlaybackState(PlaybackStateCompat.STATE_PLAYING, currentPositionMs, true);
        notifyNotification();
        if (MainActivity.sInstance != null) {
            MainActivity.sInstance.dispatchCarAction("play", "");
        }
    }

    private void pauseStandaloneOrApp() {
        isCurrentlyPlaying = false;
        lastUserActionTime = SystemClock.elapsedRealtime();
        lastUserActionWasPause = true;
        mMainHandler.removeCallbacks(mProgressTicker);
        releaseLocks();

        if (mStandalonePlayer != null) {
            try {
                if (mStandalonePlayer.isPlaying()) {
                    currentPositionMs = mStandalonePlayer.getCurrentPosition();
                    mStandalonePlayer.pause();
                }
            } catch (Exception ignored) {}
        }

        updatePlaybackState(PlaybackStateCompat.STATE_PAUSED, currentPositionMs, false);
        notifyNotification();
        if (MainActivity.sInstance != null && !mUsingStandalonePlayer) {
            MainActivity.sInstance.dispatchCarAction("pause", "");
        }
    }

    private void seekStandaloneOrApp(long posMs) {
        currentPositionMs = Math.max(0, posMs);
        if (mUsingStandalonePlayer && mStandalonePlayer != null) {
            if (!mStandalonePrepared) {
                mPendingSeekMs = currentPositionMs;
                updatePlaybackState(PlaybackStateCompat.STATE_BUFFERING, currentPositionMs, isCurrentlyPlaying);
                return;
            }
            try {
                mStandalonePlayer.seekTo((int) currentPositionMs);
                updatePlaybackState(
                    isCurrentlyPlaying ? PlaybackStateCompat.STATE_PLAYING : PlaybackStateCompat.STATE_PAUSED,
                    currentPositionMs,
                    isCurrentlyPlaying
                );
                return;
            } catch (IllegalStateException ignored) {
                mPendingSeekMs = currentPositionMs;
            } catch (Exception ignored) {}
        }
        updatePlaybackState(PlaybackStateCompat.STATE_BUFFERING, currentPositionMs, isCurrentlyPlaying);
        if (MainActivity.sInstance != null) {
            MainActivity.sInstance.dispatchCarAction("seek", String.valueOf(currentPositionMs / 1000));
        }
    }

    // =========================================================================
    // Native YouTube InnerTube Stream Resolver & Search (Zero WebView Needed)
    // =========================================================================

    private static void putStreamCacheEntry(String vid, StreamCacheEntry entry) {
        if (vid == null || entry == null) return;
        if (sStreamCache.size() >= MAX_STREAM_CACHE_SIZE) {
            long now = System.currentTimeMillis();
            for (Map.Entry<String, StreamCacheEntry> e : new ArrayList<>(sStreamCache.entrySet())) {
                if (e.getValue().isExpired() || (now - e.getValue().timestamp) >= 20 * 60 * 1000L) {
                    sStreamCache.remove(e.getKey());
                }
            }
            if (sStreamCache.size() >= MAX_STREAM_CACHE_SIZE) {
                sStreamCache.clear();
            }
        }
        sStreamCache.put(vid, entry);
    }

    private static String getDeviceCountryCode() {
        try {
            String country = java.util.Locale.getDefault().getCountry();
            if (country != null && country.length() == 2) {
                return country.toUpperCase(java.util.Locale.ROOT);
            }
        } catch (Exception ignored) {}
        return "US";
    }

    private static boolean isValidVideoId(String videoId) {
        return videoId != null && videoId.matches("^[a-zA-Z0-9_-]{11}$");
    }

    private static long parseDurationTextSeconds(String durationText) {
        if (durationText == null || durationText.trim().isEmpty()) return 0;
        try {
            String[] parts = durationText.trim().split(":");
            long total = 0;
            for (String p : parts) {
                total = total * 60 + Long.parseLong(p.trim());
            }
            return total;
        } catch (Exception ignored) {
            return 0;
        }
    }

    private static boolean isAllowedStreamUrl(String urlStr) {
        if (urlStr == null) return false;
        String trimmed = urlStr.trim();
        if (trimmed.isEmpty()) return false;
        try {
            URL url = new URL(trimmed);
            if (!"https".equalsIgnoreCase(url.getProtocol())) return false;
            if (url.getUserInfo() != null) return false;
            int port = url.getPort();
            if (port != -1 && port != 443) return false;
            String host = url.getHost();
            if (host == null || host.trim().isEmpty()) return false;
            String lowerHost = host.toLowerCase(Locale.ROOT);
            return !"localhost".equals(lowerHost) && !"127.0.0.1".equals(lowerHost) && !"::1".equals(lowerHost);
        } catch (Exception e) {
            return false;
        }
    }

    @Nullable
    private static File getServiceAudioCacheDirStatic() {
        return sAppCacheDir != null ? new File(sAppCacheDir, CAR_AUDIO_CACHE_DIR) : null;
    }

    private File getServiceAudioCacheDir() {
        File cacheDir = sAppCacheDir != null ? sAppCacheDir : getCacheDir();
        if (cacheDir != null && sAppCacheDir == null) {
            sAppCacheDir = cacheDir;
        }
        return new File(cacheDir, CAR_AUDIO_CACHE_DIR);
    }

    @Nullable
    private static File findCachedAudioFileStatic(String videoId) {
        if (!isValidVideoId(videoId)) return null;
        String fileName = videoId + ".m4a";
        File[] candidateDirs = new File[] {
            sAppFilesDir != null ? new File(sAppFilesDir, APP_OFFLINE_AUDIO_DIR) : null,
            sAppCacheDir != null ? new File(sAppCacheDir, APP_OFFLINE_AUDIO_DIR) : null,
            getServiceAudioCacheDirStatic()
        };
        for (File dir : candidateDirs) {
            if (dir == null) continue;
            File candidate = new File(dir, fileName);
            if (candidate.exists() && candidate.isFile() && candidate.length() >= MIN_CACHED_AUDIO_BYTES) {
                return candidate;
            }
        }
        return null;
    }

    @Nullable
    private File findCachedAudioFile(String videoId) {
        if (sAppFilesDir == null) {
            try { sAppFilesDir = getFilesDir(); } catch (Exception ignored) {}
        }
        if (sAppCacheDir == null) {
            try { sAppCacheDir = getCacheDir(); } catch (Exception ignored) {}
        }
        return findCachedAudioFileStatic(videoId);
    }

    private void touchCachedAudioFile(String videoId) {
        if (!isValidVideoId(videoId)) return;
        try {
            File f = new File(getServiceAudioCacheDir(), videoId + ".m4a");
            if (f.exists() && f.isFile()) {
                //noinspection ResultOfMethodCallIgnored
                f.setLastModified(System.currentTimeMillis());
            }
        } catch (Exception ignored) {}
    }

    private void deleteServiceCachedAudioFile(String videoId) {
        if (!isValidVideoId(videoId)) return;
        synchronized (mAudioCacheLock) {
            try {
                File f = new File(getServiceAudioCacheDir(), videoId + ".m4a");
                if (f.exists() && f.isFile()) {
                    //noinspection ResultOfMethodCallIgnored
                    f.delete();
                }
            } catch (Exception ignored) {}
        }
    }

    private void cacheStreamAudioAsync(final String videoId, final StreamCacheEntry entry) {
        if (!isValidVideoId(videoId) || entry == null || entry.isLocal) return;
        if (findCachedAudioFile(videoId) != null) {
            touchCachedAudioFile(videoId);
            return;
        }
        if (!mActiveAudioDownloads.add(videoId)) return;

        try {
            mAudioCacheExecutor.submit(() -> {
                try {
                    if (findCachedAudioFile(videoId) != null) return;
                    File cacheDir = getServiceAudioCacheDir();
                    if (!cacheDir.exists() && !cacheDir.mkdirs()) return;

                    List<String> candidates = new ArrayList<>();
                    if (isAllowedStreamUrl(entry.audioCacheUrl)) {
                        candidates.add(entry.audioCacheUrl);
                    }
                    if (isAllowedStreamUrl(entry.url) && !entry.url.equals(entry.audioCacheUrl)) {
                        candidates.add(entry.url);
                    }
                    if (candidates.isEmpty()) return;

                    File targetFile = new File(cacheDir, videoId + ".m4a");
                    File tmpFile = new File(cacheDir, videoId + ".m4a.tmp");
                    for (String candUrl : candidates) {
                        if (downloadAudioToFile(candUrl, tmpFile, entry.userAgent)) {
                            synchronized (mAudioCacheLock) {
                                if (!targetFile.exists()) {
                                    if (!tmpFile.renameTo(targetFile)) {
                                        //noinspection ResultOfMethodCallIgnored
                                        tmpFile.delete();
                                    }
                                } else {
                                    //noinspection ResultOfMethodCallIgnored
                                    tmpFile.delete();
                                }
                                pruneAudioCacheIfNeeded(cacheDir);
                            }
                            break;
                        }
                    }
                } catch (Exception ignored) {
                } finally {
                    mActiveAudioDownloads.remove(videoId);
                }
            });
        } catch (Exception ignored) {
            mActiveAudioDownloads.remove(videoId);
        }
    }

    private boolean downloadAudioToFile(String urlStr, File tmpFile) {
        return downloadAudioToFile(urlStr, tmpFile, YT_ANDROID_UA);
    }

    private boolean downloadAudioToFile(String urlStr, File tmpFile, String userAgent) {
        String effectiveUa = (userAgent != null && !userAgent.trim().isEmpty()) ? userAgent.trim() : YT_ANDROID_UA;
        HttpURLConnection conn = null;
        try {
            String currentUrl = urlStr;
            for (int hop = 0; hop < 3; hop++) {
                if (!isAllowedStreamUrl(currentUrl)) return false;
                URL url = new URL(currentUrl);
                conn = (HttpURLConnection) url.openConnection();
                conn.setInstanceFollowRedirects(false);
                conn.setRequestProperty("User-Agent", effectiveUa);
                conn.setConnectTimeout(6000);
                conn.setReadTimeout(15000);
                conn.connect();
                int code = conn.getResponseCode();
                if (code == HttpURLConnection.HTTP_MOVED_PERM || code == HttpURLConnection.HTTP_MOVED_TEMP
                        || code == 307 || code == 308 || code == HttpURLConnection.HTTP_SEE_OTHER) {
                    String location = conn.getHeaderField("Location");
                    conn.disconnect();
                    conn = null;
                    if (location == null || location.trim().isEmpty()) return false;
                    currentUrl = new URL(url, location.trim()).toString();
                    continue;
                }
                if (code != HttpURLConnection.HTTP_OK) {
                    return false;
                }
                break;
            }
            if (conn == null || conn.getResponseCode() != HttpURLConnection.HTTP_OK) {
                return false;
            }
            String contentType = conn.getContentType();
            if (contentType != null && contentType.toLowerCase(Locale.ROOT).startsWith("text/")) {
                return false;
            }
            long expectedLen = conn.getContentLengthLong();
            if (expectedLen > MAX_SINGLE_CACHED_FILE_BYTES) {
                return false;
            }
            if (tmpFile.exists()) {
                //noinspection ResultOfMethodCallIgnored
                tmpFile.delete();
            }
            long totalRead = 0;
            try (InputStream is = conn.getInputStream(); FileOutputStream fos = new FileOutputStream(tmpFile)) {
                byte[] buf = new byte[16384];
                int n;
                while ((n = is.read(buf)) != -1) {
                    totalRead += n;
                    if (totalRead > MAX_SINGLE_CACHED_FILE_BYTES) {
                        return false;
                    }
                    fos.write(buf, 0, n);
                }
                fos.flush();
            }
            if (totalRead < MIN_CACHED_AUDIO_BYTES) {
                //noinspection ResultOfMethodCallIgnored
                tmpFile.delete();
                return false;
            }
            if (expectedLen > 0 && totalRead != expectedLen) {
                //noinspection ResultOfMethodCallIgnored
                tmpFile.delete();
                return false;
            }
            return true;
        } catch (Exception ignored) {
            if (tmpFile.exists()) {
                //noinspection ResultOfMethodCallIgnored
                tmpFile.delete();
            }
            return false;
        } finally {
            if (conn != null) {
                try { conn.disconnect(); } catch (Exception ignored) {}
            }
        }
    }

    private void pruneAudioCacheIfNeeded(File cacheDir) {
        if (cacheDir == null || !cacheDir.exists() || !cacheDir.isDirectory()) return;
        try {
            File[] allFiles = cacheDir.listFiles();
            if (allFiles == null) return;
            long now = System.currentTimeMillis();
            List<File> m4aFiles = new ArrayList<>();
            long totalBytes = 0;
            for (File f : allFiles) {
                if (f == null || !f.isFile()) continue;
                String name = f.getName();
                if (name.endsWith(".tmp")) {
                    if ((now - f.lastModified()) > 5 * 60 * 1000L) {
                        //noinspection ResultOfMethodCallIgnored
                        f.delete();
                    }
                    continue;
                }
                if (name.endsWith(".m4a")) {
                    if (f.length() < MIN_CACHED_AUDIO_BYTES) {
                        //noinspection ResultOfMethodCallIgnored
                        f.delete();
                    } else {
                        m4aFiles.add(f);
                        totalBytes += f.length();
                    }
                }
            }
            if (m4aFiles.size() <= MAX_CACHED_AUDIO_FILES && totalBytes <= MAX_CACHED_AUDIO_TOTAL_BYTES) {
                return;
            }
            Collections.sort(m4aFiles, (a, b) -> Long.compare(a.lastModified(), b.lastModified()));
            int remainingCount = m4aFiles.size();
            for (File f : m4aFiles) {
                if (remainingCount <= MAX_CACHED_AUDIO_FILES && totalBytes <= MAX_CACHED_AUDIO_TOTAL_BYTES) {
                    break;
                }
                long len = f.length();
                if (f.delete()) {
                    remainingCount--;
                    totalBytes -= len;
                }
            }
        } catch (Exception ignored) {}
    }

    @Nullable
    private static StreamCacheEntry buildLocalCachedEntryStatic(String videoId, String durationText) {
        if (!isValidVideoId(videoId)) return null;
        File localCached = findCachedAudioFileStatic(videoId);
        if (localCached == null) return null;
        return new StreamCacheEntry(
            Uri.fromFile(localCached).toString(),
            "",
            videoId,
            parseDurationTextSeconds(durationText),
            true,
            YT_ANDROID_UA,
            localCached.length(),
            0L
        );
    }

    private StreamCacheEntry resolveStreamEntryNative(CarTrack track) {
        return resolveStreamEntryNative(track, false);
    }

    private StreamCacheEntry resolveStreamEntryNative(CarTrack track, boolean bypassCache) {
        if (sAppFilesDir == null) {
            try { sAppFilesDir = getFilesDir(); } catch (Exception ignored) {}
        }
        if (sAppCacheDir == null) {
            try { sAppCacheDir = getCacheDir(); } catch (Exception ignored) {}
        }
        return resolveStreamEntryStatic(track, bypassCache);
    }

    private static StreamCacheEntry resolveStreamEntryStatic(CarTrack track, boolean bypassCache) {
        if (track == null) return null;
        String vid = track.videoId != null ? track.videoId.trim() : "";

        // 1. Offline / local cached .m4a check first for instant dead-zone playback
        if (!bypassCache) {
            StreamCacheEntry localHit = buildLocalCachedEntryStatic(vid, track.durationText);
            if (localHit != null) {
                return localHit;
            }
        }

        if (!isValidVideoId(vid)) {
            List<CarTrack> found = searchYouTubeMusicTracksStatic(track.title + " " + track.artist, 2);
            if (!found.isEmpty()) {
                vid = found.get(0).videoId;
                if (!bypassCache) {
                    StreamCacheEntry foundLocalHit = buildLocalCachedEntryStatic(vid, track.durationText);
                    if (foundLocalHit != null) {
                        return foundLocalHit;
                    }
                }
            }
        }

        if (vid != null && !vid.isEmpty()) {
            if (bypassCache) {
                sStreamCache.remove(vid);
            } else {
                StreamCacheEntry cached = sStreamCache.get(vid);
                if (cached != null && !cached.isExpired() && (System.currentTimeMillis() - cached.timestamp) < 20 * 60 * 1000L) {
                    return cached;
                }
                if (cached != null) {
                    sStreamCache.remove(vid);
                }
            }

            StreamCacheEntry resolved = fetchPlayerStreamStatic(vid, bypassCache);
            if (resolved != null) {
                putStreamCacheEntry(vid, resolved);
                return resolved;
            }

            // Fallback: search official audio track on YouTube Music
            if (track.title != null && !track.title.trim().isEmpty() && !"Unknown Track".equalsIgnoreCase(track.title.trim())) {
                List<CarTrack> altTracks = searchYouTubeMusicTracksStatic(track.title + " " + track.artist + " audio", 3);
                for (CarTrack alt : altTracks) {
                    if (!alt.videoId.equals(vid)) {
                        if (!bypassCache) {
                            StreamCacheEntry altLocalHit = buildLocalCachedEntryStatic(alt.videoId, alt.durationText);
                            if (altLocalHit != null) {
                                return altLocalHit;
                            }
                        }
                        StreamCacheEntry altResolved = fetchPlayerStreamStatic(alt.videoId, bypassCache);
                        if (altResolved != null) {
                            putStreamCacheEntry(vid, altResolved);
                            return altResolved;
                        }
                    }
                }
            }
        }

        // Fallback: JioSaavn .m4a direct audio stream
        String saavnQuery = buildCleanTrackSearchQuery(track);
        if (!saavnQuery.isEmpty()) {
            long expectedDurationSec = parseDurationTextSeconds(track.durationText);
            StreamCacheEntry saavnEntry = fetchJioSaavnStreamStatic(saavnQuery, expectedDurationSec);
            if (saavnEntry != null) {
                if (isValidVideoId(vid)) {
                    saavnEntry = new StreamCacheEntry(
                        saavnEntry.url,
                        saavnEntry.audioCacheUrl,
                        vid,
                        saavnEntry.durationSec,
                        false,
                        saavnEntry.userAgent,
                        saavnEntry.contentLength,
                        saavnEntry.expiresAtMs,
                        saavnEntry.mimeType
                    );
                    putStreamCacheEntry(vid, saavnEntry);
                }
                return saavnEntry;
            }
        }
        return null;
    }

    private static String fetchVisitorDataStatic(boolean forceRefresh) {
        long now = System.currentTimeMillis();
        if (!forceRefresh && !sCachedVisitorData.isEmpty() && (now - sCachedVisitorDataTimestamp) < VISITOR_DATA_TTL_MS) {
            return sCachedVisitorData;
        }
        synchronized (sVisitorDataLock) {
            now = System.currentTimeMillis();
            if (!forceRefresh && !sCachedVisitorData.isEmpty() && (now - sCachedVisitorDataTimestamp) < VISITOR_DATA_TTL_MS) {
                return sCachedVisitorData;
            }
            if (forceRefresh) {
                sCachedVisitorData = "";
                sCachedVisitorDataTimestamp = 0L;
            }
            String visitorData = fetchVisitorDataFromEndpoint();
            if (visitorData.isEmpty()) {
                visitorData = fetchVisitorDataFromSwJs();
            }
            if (!visitorData.isEmpty()) {
                sCachedVisitorData = visitorData;
                sCachedVisitorDataTimestamp = System.currentTimeMillis();
                return visitorData;
            }
            return "";
        }
    }

    private static String fetchVisitorDataFromEndpoint() {
        HttpURLConnection conn = null;
        try {
            URL url = new URL("https://www.youtube.com/youtubei/v1/visitor_id?prettyPrint=false");
            conn = (HttpURLConnection) url.openConnection();
            conn.setRequestMethod("POST");
            conn.setDoOutput(true);
            conn.setConnectTimeout(4000);
            conn.setReadTimeout(4000);
            conn.setRequestProperty("Content-Type", "application/json");
            conn.setRequestProperty("Origin", "https://www.youtube.com");
            conn.setRequestProperty("X-Youtube-Client-Name", "101");
            conn.setRequestProperty("X-Youtube-Client-Version", "1.02");
            conn.setRequestProperty("User-Agent", VISIONOS_UA);

            JSONObject client = new JSONObject();
            client.put("clientName", "VISIONOS");
            client.put("clientVersion", "1.02");
            client.put("userAgent", VISIONOS_UA);
            client.put("osName", "visionOS");
            client.put("osVersion", "26.5.23O471");
            client.put("hl", "en");

            JSONObject context = new JSONObject();
            context.put("client", client);

            JSONObject payload = new JSONObject();
            payload.put("context", context);

            byte[] bodyBytes = payload.toString().getBytes(StandardCharsets.UTF_8);
            try (OutputStream os = conn.getOutputStream()) {
                os.write(bodyBytes);
            }

            if (conn.getResponseCode() != HttpURLConnection.HTTP_OK) return "";
            String respStr = readStreamToString(conn.getInputStream());
            JSONObject root = new JSONObject(respStr);
            JSONObject responseContext = root.optJSONObject("responseContext");
            if (responseContext != null) {
                String vd = responseContext.optString("visitorData", "").trim();
                if (!vd.isEmpty()) return vd;
            }
            String topVd = root.optString("visitorData", "").trim();
            if (!topVd.isEmpty()) return topVd;
        } catch (Exception ignored) {
        } finally {
            if (conn != null) {
                try { conn.disconnect(); } catch (Exception ignored) {}
            }
        }
        return "";
    }

    private static String fetchVisitorDataFromSwJs() {
        HttpURLConnection conn = null;
        try {
            URL url = new URL("https://www.youtube.com/sw.js_data");
            conn = (HttpURLConnection) url.openConnection();
            conn.setRequestMethod("GET");
            conn.setConnectTimeout(4000);
            conn.setReadTimeout(4000);
            conn.setRequestProperty("User-Agent", VISIONOS_UA);

            if (conn.getResponseCode() != HttpURLConnection.HTTP_OK) return "";
            String respStr = readStreamToString(conn.getInputStream());
            Matcher m = VISITOR_DATA_PATTERN.matcher(respStr);
            if (m.find()) {
                return m.group();
            }
        } catch (Exception ignored) {
        } finally {
            if (conn != null) {
                try { conn.disconnect(); } catch (Exception ignored) {}
            }
        }
        return "";
    }

    private static class PlayerResponseResult {
        final JSONObject data;
        final boolean loginRequired;

        PlayerResponseResult(JSONObject data, boolean loginRequired) {
            this.data = data;
            this.loginRequired = loginRequired;
        }
    }

    private static class FormatCandidate {
        final String url;
        final int itag;
        final String mimeLower;
        final long bitrate;
        final long approxDurationSec;
        final boolean isAudioMp4;

        FormatCandidate(String url, int itag, String mimeLower, long bitrate, long approxDurationSec, boolean isAudioMp4) {
            this.url = url;
            this.itag = itag;
            this.mimeLower = mimeLower;
            this.bitrate = bitrate;
            this.approxDurationSec = approxDurationSec;
            this.isAudioMp4 = isAudioMp4;
        }
    }

    private static StreamCacheEntry fetchPlayerStreamStatic(String videoId, boolean bypassCache) {
        if (videoId == null || videoId.trim().isEmpty()) return null;
        String cleanVid = videoId.trim();

        // 1. VISIONOS client (highest success without poToken/cipher challenges)
        try {
            boolean visitorForced = bypassCache;
            String visitorData = fetchVisitorDataStatic(visitorForced);
            StreamCacheEntry visionEntry = tryVisionOsStream(cleanVid, visitorData, !visitorForced);
            if (visionEntry != null) return visionEntry;
        } catch (Exception ignored) {}

        // 2. ANDROID_VR client fallback
        try {
            JSONObject androidVrClient = new JSONObject();
            androidVrClient.put("clientName", "ANDROID_VR");
            androidVrClient.put("clientVersion", "1.60.19");
            androidVrClient.put("osName", "Android");
            androidVrClient.put("osVersion", "14");
            androidVrClient.put("androidSdkVersion", 34);
            androidVrClient.put("hl", "en");
            androidVrClient.put("gl", getDeviceCountryCode());

            Map<String, String> androidVrHeaders = new HashMap<>();
            androidVrHeaders.put("Content-Type", "application/json");
            androidVrHeaders.put("User-Agent", YT_ANDROID_UA);

            PlayerResponseResult androidVrRes = fetchPlayerResponseForClient(cleanVid, androidVrClient, androidVrHeaders);
            if (androidVrRes.data != null) {
                StreamCacheEntry entry = selectAndProbeStreamFromPlayerData(cleanVid, androidVrRes.data, YT_ANDROID_UA);
                if (entry != null) return entry;
            }
        } catch (Exception ignored) {}

        // 3. ANDROID client fallback
        try {
            JSONObject androidClient = new JSONObject();
            androidClient.put("clientName", "ANDROID");
            androidClient.put("clientVersion", "20.10.38");
            androidClient.put("osName", "Android");
            androidClient.put("osVersion", "14");
            androidClient.put("androidSdkVersion", 34);
            androidClient.put("hl", "en");
            androidClient.put("gl", getDeviceCountryCode());

            Map<String, String> androidHeaders = new HashMap<>();
            androidHeaders.put("Content-Type", "application/json");
            androidHeaders.put("User-Agent", YT_ANDROID_UA);

            PlayerResponseResult androidRes = fetchPlayerResponseForClient(cleanVid, androidClient, androidHeaders);
            if (androidRes.data != null) {
                StreamCacheEntry entry = selectAndProbeStreamFromPlayerData(cleanVid, androidRes.data, YT_ANDROID_UA);
                if (entry != null) return entry;
            }
        } catch (Exception ignored) {}

        // 4. IOS client fallback
        try {
            JSONObject iosClient = new JSONObject();
            iosClient.put("clientName", "IOS");
            iosClient.put("clientVersion", "20.10.4");
            iosClient.put("deviceMake", "Apple");
            iosClient.put("deviceModel", "iPhone16,2");
            iosClient.put("osName", "iPhone");
            iosClient.put("osVersion", "18.3.2.22D82");
            iosClient.put("hl", "en");
            iosClient.put("gl", getDeviceCountryCode());

            Map<String, String> iosHeaders = new HashMap<>();
            iosHeaders.put("Content-Type", "application/json");
            iosHeaders.put("User-Agent", YT_IOS_UA);

            PlayerResponseResult iosRes = fetchPlayerResponseForClient(cleanVid, iosClient, iosHeaders);
            if (iosRes.data != null) {
                StreamCacheEntry entry = selectAndProbeStreamFromPlayerData(cleanVid, iosRes.data, YT_IOS_UA);
                if (entry != null) return entry;
            }
        } catch (Exception ignored) {}

        return null;
    }

    @Nullable
    private static StreamCacheEntry tryVisionOsStream(String videoId, String visitorData, boolean allowVisitorRefreshRetry) throws Exception {
        JSONObject visionClient = buildVisionOsPlayerClientJson();
        Map<String, String> visionHeaders = buildVisionOsHeaders(visitorData);
        PlayerResponseResult res = fetchPlayerResponseForClient(videoId, visionClient, visionHeaders);
        if (res.data != null) {
            StreamCacheEntry entry = selectAndProbeStreamFromPlayerData(videoId, res.data, VISIONOS_UA);
            if (entry != null) return entry;
        }
        if (res.loginRequired && allowVisitorRefreshRetry) {
            String refreshedVisitorData = fetchVisitorDataStatic(true);
            if (!refreshedVisitorData.isEmpty()) {
                PlayerResponseResult retryRes = fetchPlayerResponseForClient(
                    videoId,
                    visionClient,
                    buildVisionOsHeaders(refreshedVisitorData)
                );
                if (retryRes.data != null) {
                    return selectAndProbeStreamFromPlayerData(videoId, retryRes.data, VISIONOS_UA);
                }
            }
        }
        return null;
    }

    private static JSONObject buildVisionOsPlayerClientJson() throws Exception {
        JSONObject client = new JSONObject();
        client.put("clientName", "VISIONOS");
        client.put("clientVersion", "1.02");
        client.put("deviceMake", "Apple");
        client.put("deviceModel", "RealityDevice17,1");
        client.put("userAgent", VISIONOS_UA);
        client.put("osName", "visionOS");
        client.put("osVersion", "26.5.23O471");
        client.put("hl", "en");
        client.put("gl", getDeviceCountryCode());
        return client;
    }

    private static Map<String, String> buildVisionOsHeaders(String visitorData) {
        Map<String, String> headers = new HashMap<>();
        headers.put("Content-Type", "application/json");
        headers.put("Origin", "https://www.youtube.com");
        headers.put("X-Youtube-Client-Name", "101");
        headers.put("X-Youtube-Client-Version", "1.02");
        headers.put("User-Agent", VISIONOS_UA);
        if (visitorData != null && !visitorData.trim().isEmpty()) {
            headers.put("X-Goog-Visitor-Id", visitorData.trim());
        }
        return headers;
    }

    private static PlayerResponseResult fetchPlayerResponseForClient(String videoId, JSONObject client, Map<String, String> headers) {
        HttpURLConnection conn = null;
        try {
            URL url = new URL("https://www.youtube.com/youtubei/v1/player?prettyPrint=false");
            conn = (HttpURLConnection) url.openConnection();
            conn.setRequestMethod("POST");
            conn.setDoOutput(true);
            conn.setConnectTimeout(5000);
            conn.setReadTimeout(5000);
            for (Map.Entry<String, String> h : headers.entrySet()) {
                conn.setRequestProperty(h.getKey(), h.getValue());
            }

            JSONObject context = new JSONObject();
            context.put("client", client);

            JSONObject payload = new JSONObject();
            payload.put("context", context);
            payload.put("videoId", videoId);
            payload.put("contentCheckOk", true);
            payload.put("racyCheckOk", true);

            byte[] bodyBytes = payload.toString().getBytes(StandardCharsets.UTF_8);
            try (OutputStream os = conn.getOutputStream()) {
                os.write(bodyBytes);
            }

            if (conn.getResponseCode() != HttpURLConnection.HTTP_OK) {
                return new PlayerResponseResult(null, false);
            }
            String respStr = readStreamToString(conn.getInputStream());
            JSONObject data = new JSONObject(respStr);
            JSONObject playability = data.optJSONObject("playabilityStatus");
            String status = playability != null ? playability.optString("status", "") : "";
            if ("LOGIN_REQUIRED".equalsIgnoreCase(status)) {
                return new PlayerResponseResult(null, true);
            }
            if (!"OK".equalsIgnoreCase(status)) {
                return new PlayerResponseResult(null, false);
            }
            return new PlayerResponseResult(data, false);
        } catch (Exception ignored) {
            return new PlayerResponseResult(null, false);
        } finally {
            if (conn != null) {
                try { conn.disconnect(); } catch (Exception ignored) {}
            }
        }
    }

    @Nullable
    private static StreamCacheEntry selectAndProbeStreamFromPlayerData(String videoId, JSONObject data, String streamUserAgent) {
        long durationSec = 0;
        JSONObject videoDetails = data.optJSONObject("videoDetails");
        if (videoDetails != null) {
            durationSec = videoDetails.optLong("lengthSeconds", 0);
        }

        JSONObject streamingData = data.optJSONObject("streamingData");
        if (streamingData == null) return null;

        List<FormatCandidate> prog18 = new ArrayList<>();
        List<FormatCandidate> progOtherMp4 = new ArrayList<>();
        List<FormatCandidate> progOtherNonMp4 = new ArrayList<>();

        JSONArray formats = streamingData.optJSONArray("formats");
        if (formats != null) {
            for (int i = 0; i < formats.length(); i++) {
                JSONObject fmt = formats.optJSONObject(i);
                if (fmt == null) continue;
                String streamUrl = fmt.optString("url", "").trim();
                if (!isAllowedStreamUrl(streamUrl)) continue;
                int itag = fmt.optInt("itag", -1);
                String mimeLower = fmt.optString("mimeType", "").toLowerCase(Locale.ROOT);
                long bitrate = fmt.optLong("bitrate", 0);
                long approxDur = fmt.optLong("approxDurationMs", 0) / 1000;
                FormatCandidate cand = new FormatCandidate(streamUrl, itag, mimeLower, bitrate, approxDur, false);
                if (itag == 18) {
                    prog18.add(cand);
                } else if (mimeLower.contains("mp4")) {
                    progOtherMp4.add(cand);
                } else {
                    progOtherNonMp4.add(cand);
                }
            }
        }

        List<FormatCandidate> nonHeAacAudio = new ArrayList<>();
        List<FormatCandidate> fallbackAudioMp4 = new ArrayList<>();

        JSONArray adaptive = streamingData.optJSONArray("adaptiveFormats");
        if (adaptive != null) {
            for (int i = 0; i < adaptive.length(); i++) {
                JSONObject fmt = adaptive.optJSONObject(i);
                if (fmt == null) continue;
                String mimeLower = fmt.optString("mimeType", "").toLowerCase(Locale.ROOT);
                if (!mimeLower.startsWith("audio/mp4")) continue;
                String streamUrl = fmt.optString("url", "").trim();
                if (!isAllowedStreamUrl(streamUrl)) continue;
                int itag = fmt.optInt("itag", -1);
                long bitrate = fmt.optLong("bitrate", 0);
                long approxDur = fmt.optLong("approxDurationMs", 0) / 1000;
                FormatCandidate cand = new FormatCandidate(streamUrl, itag, mimeLower, bitrate, approxDur, true);
                if (itag != 139 && itag != 599 && !mimeLower.contains("mp4a.40.5")) {
                    nonHeAacAudio.add(cand);
                } else {
                    fallbackAudioMp4.add(cand);
                }
            }
        }

        Comparator<FormatCandidate> byBitrateDesc = (a, b) -> Long.compare(b.bitrate, a.bitrate);
        Collections.sort(progOtherMp4, byBitrateDesc);
        Collections.sort(progOtherNonMp4, byBitrateDesc);
        Collections.sort(fallbackAudioMp4, byBitrateDesc);
        Collections.sort(nonHeAacAudio, (a, b) -> {
            if (a.itag == 140 && b.itag != 140) return -1;
            if (b.itag == 140 && a.itag != 140) return 1;
            boolean aAacLc = a.mimeLower.contains("mp4a.40.2");
            boolean bAacLc = b.mimeLower.contains("mp4a.40.2");
            if (aAacLc != bAacLc) return aAacLc ? -1 : 1;
            return Long.compare(b.bitrate, a.bitrate);
        });

        List<FormatCandidate> ordered = new ArrayList<>();
        ordered.addAll(nonHeAacAudio);
        ordered.addAll(prog18);
        ordered.addAll(progOtherMp4);
        ordered.addAll(fallbackAudioMp4);
        ordered.addAll(progOtherNonMp4);

        FormatCandidate verifiedPrimary = null;
        long verifiedContentLength = -1L;
        for (FormatCandidate cand : ordered) {
            long probedLen = probeStreamFullRange(cand.url, streamUserAgent);
            if (probedLen >= 0L) {
                verifiedPrimary = cand;
                verifiedContentLength = probedLen;
                break;
            }
        }
        if (verifiedPrimary == null) {
            return null;
        }

        String cacheUrl = verifiedPrimary.url;
        if (!verifiedPrimary.isAudioMp4 && !nonHeAacAudio.isEmpty()) {
            FormatCandidate bestAudioCand = nonHeAacAudio.get(0);
            if (probeStreamFullRange(bestAudioCand.url, streamUserAgent) >= 0L) {
                cacheUrl = bestAudioCand.url;
            }
        }

        long finalDurationSec = durationSec > 0 ? durationSec : verifiedPrimary.approxDurationSec;
        String resolvedMimeType = verifiedPrimary.mimeLower.contains("webm") ? "audio/webm" : "audio/mp4";
        return new StreamCacheEntry(
            verifiedPrimary.url,
            cacheUrl,
            videoId,
            finalDurationSec,
            false,
            streamUserAgent,
            verifiedContentLength,
            StreamCacheEntry.computeExpiresAtMs(verifiedPrimary.url),
            resolvedMimeType
        );
    }

    private static long probeStreamFullRange(String urlStr, String userAgent) {
        if (!isAllowedStreamUrl(urlStr)) return -1L;
        final String effectiveUa = (userAgent != null && !userAgent.trim().isEmpty())
            ? userAgent.trim()
            : YT_ANDROID_UA;
        HttpURLConnection conn = null;
        String finalUrl = urlStr;
        int code = -1;
        long total = -1L;
        try {
            String currentUrl = urlStr;
            for (int hop = 0; hop <= 3; hop++) {
                if (!isAllowedStreamUrl(currentUrl)) return -1L;
                URL url = new URL(currentUrl);
                conn = (HttpURLConnection) url.openConnection();
                conn.setRequestMethod("GET");
                conn.setRequestProperty("Range", "bytes=0-0");
                conn.setInstanceFollowRedirects(false);
                conn.setConnectTimeout(3500);
                conn.setReadTimeout(3500);
                conn.setRequestProperty("User-Agent", effectiveUa);
                code = conn.getResponseCode();
                if (code == HttpURLConnection.HTTP_MOVED_PERM || code == HttpURLConnection.HTTP_MOVED_TEMP
                        || code == 307 || code == 308 || code == HttpURLConnection.HTTP_SEE_OTHER) {
                    if (hop == 3) {
                        return -1L;
                    }
                    String location = conn.getHeaderField("Location");
                    conn.disconnect();
                    conn = null;
                    if (location == null || location.trim().isEmpty()) return -1L;
                    currentUrl = new URL(url, location.trim()).toString();
                    continue;
                }
                finalUrl = currentUrl;
                break;
            }
            if (conn == null || (code != HttpURLConnection.HTTP_OK && code != 206)) {
                return -1L;
            }
            String contentType = conn.getContentType();
            if (contentType != null) {
                String ctLower = contentType.toLowerCase(Locale.ROOT);
                if (ctLower.startsWith("text/") || ctLower.contains("json")) {
                    return -1L;
                }
            }
            if (code == HttpURLConnection.HTTP_OK) {
                long len = conn.getContentLengthLong();
                return len > 0L ? len : 0L;
            }
            total = parseContentRangeTotal(conn.getHeaderField("Content-Range"));
        } catch (Exception ignored) {
            return -1L;
        } finally {
            if (conn != null) {
                try { conn.disconnect(); } catch (Exception ignored) {}
            }
        }

        if (total <= 0L) {
            return 0L;
        }
        if (total <= 2048L) {
            return total;
        }

        final String probeUrl = finalUrl;
        final long tailStart = total - 1024L;
        final long tailEnd = total - 1L;
        Future<Boolean> midFuture = null;
        Future<Boolean> tailFuture = null;
        try {
            if (total > 1048576L) {
                midFuture = sProbeExecutor.submit(() -> probeSingleRange(probeUrl, effectiveUa, "bytes=1048576-1048576"));
            }
            tailFuture = sProbeExecutor.submit(() -> probeSingleRange(probeUrl, effectiveUa, "bytes=" + tailStart + "-" + tailEnd));

            if (midFuture != null) {
                Boolean midOk = midFuture.get(5L, TimeUnit.SECONDS);
                if (midOk == null || !midOk) {
                    tailFuture.cancel(true);
                    return -1L;
                }
            }
            Boolean tailOk = tailFuture.get(5L, TimeUnit.SECONDS);
            if (tailOk == null || !tailOk) {
                return -1L;
            }
            return total;
        } catch (Exception ignored) {
            if (midFuture != null) midFuture.cancel(true);
            if (tailFuture != null) tailFuture.cancel(true);
            return -1L;
        }
    }

    private static boolean probeSingleRange(String urlStr, String effectiveUa, String rangeValue) {
        if (!isAllowedStreamUrl(urlStr)) return false;
        HttpURLConnection conn = null;
        try {
            String currentUrl = urlStr;
            for (int hop = 0; hop <= 3; hop++) {
                if (!isAllowedStreamUrl(currentUrl)) return false;
                URL url = new URL(currentUrl);
                conn = (HttpURLConnection) url.openConnection();
                conn.setRequestMethod("GET");
                conn.setRequestProperty("Range", rangeValue);
                conn.setInstanceFollowRedirects(false);
                conn.setConnectTimeout(3500);
                conn.setReadTimeout(3500);
                conn.setRequestProperty("User-Agent", effectiveUa);
                int code = conn.getResponseCode();
                if (code == HttpURLConnection.HTTP_MOVED_PERM || code == HttpURLConnection.HTTP_MOVED_TEMP
                        || code == 307 || code == 308 || code == HttpURLConnection.HTTP_SEE_OTHER) {
                    if (hop == 3) {
                        return false;
                    }
                    String location = conn.getHeaderField("Location");
                    conn.disconnect();
                    conn = null;
                    if (location == null || location.trim().isEmpty()) return false;
                    currentUrl = new URL(url, location.trim()).toString();
                    continue;
                }
                if (code >= 400 || (code != HttpURLConnection.HTTP_OK && code != 206)) {
                    return false;
                }
                String contentType = conn.getContentType();
                if (contentType != null) {
                    String ctLower = contentType.toLowerCase(Locale.ROOT);
                    if (ctLower.startsWith("text/") || ctLower.contains("json")) {
                        return false;
                    }
                }
                return true;
            }
        } catch (Exception ignored) {
            return false;
        } finally {
            if (conn != null) {
                try { conn.disconnect(); } catch (Exception ignored) {}
            }
        }
        return false;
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
        } catch (NumberFormatException ignored) {
            return -1L;
        }
    }

    private static String buildCleanTrackSearchQuery(CarTrack track) {
        if (track == null) return "";
        String rawTitle = track.title != null ? track.title.trim() : "";
        if (rawTitle.isEmpty() || "Unknown Track".equalsIgnoreCase(rawTitle)) {
            return "";
        }
        String cleanTitle = JUNK_TITLE_SUFFIX_PATTERN.matcher(rawTitle).replaceAll("").trim();
        if (cleanTitle.isEmpty()) {
            cleanTitle = rawTitle;
        }
        String rawArtist = track.artist != null ? track.artist.trim() : "";
        rawArtist = rawArtist.replaceAll("(?i)\\s*-\\s*Topic$|\\bVEVO$", "").trim();
        if (rawArtist.isEmpty()
                || "UpBeat".equalsIgnoreCase(rawArtist)
                || "Unknown".equalsIgnoreCase(rawArtist)
                || "Unknown Artist".equalsIgnoreCase(rawArtist)
                || "YouTube".equalsIgnoreCase(rawArtist)
                || "Tap any playlist or song to start".equalsIgnoreCase(rawArtist)) {
            rawArtist = "";
        }
        if (!rawArtist.isEmpty() && !cleanTitle.toLowerCase(Locale.ROOT).contains(rawArtist.toLowerCase(Locale.ROOT))) {
            return (cleanTitle + " " + rawArtist).trim();
        }
        return cleanTitle;
    }

    @Nullable
    private static StreamCacheEntry fetchJioSaavnStreamStatic(String query, long expectedDurationSec) {
        if (query == null || query.trim().isEmpty()) return null;
        String cleanQuery = query.trim();
        HttpURLConnection conn = null;
        try {
            String apiUrl = "https://saavn.sumit.co/api/search/songs?query="
                + URLEncoder.encode(cleanQuery, "UTF-8")
                + "&limit=5";
            URL url = new URL(apiUrl);
            conn = (HttpURLConnection) url.openConnection();
            conn.setRequestMethod("GET");
            conn.setConnectTimeout(4500);
            conn.setReadTimeout(4500);
            conn.setRequestProperty("User-Agent", VISIONOS_UA);
            conn.setRequestProperty("Accept", "application/json");

            if (conn.getResponseCode() != HttpURLConnection.HTTP_OK) return null;
            String respStr = readStreamToString(conn.getInputStream());
            JSONObject root = new JSONObject(respStr);
            JSONObject dataObj = root.optJSONObject("data");
            JSONArray results = dataObj != null ? dataObj.optJSONArray("results") : null;
            if (results == null || results.length() == 0) return null;

            String qLower = cleanQuery.toLowerCase(Locale.ROOT);
            String[] avoidWords = new String[] {
                "karaoke", "instrumental", "tribute", "8-bit", "lullaby",
                "ringtone", "nightcore", "slowed", "reverb", "sped up"
            };
            List<String> activeAvoid = new ArrayList<>();
            for (String w : avoidWords) {
                if (!qLower.contains(w)) activeAvoid.add(w);
            }

            List<String> rawTokens = extractMeaningfulTokens(qLower);
            for (int i = 0; i < results.length(); i++) {
                JSONObject s = results.optJSONObject(i);
                if (s == null) continue;

                String sName = decodeBasicHtmlEntities(s.optString("name", "")).toLowerCase(Locale.ROOT);
                String sLabel = decodeBasicHtmlEntities(s.optString("label", "")).toLowerCase(Locale.ROOT);
                StringBuilder artistsSb = new StringBuilder();
                JSONObject artistsObj = s.optJSONObject("artists");
                JSONArray primaryArtists = artistsObj != null ? artistsObj.optJSONArray("primary") : null;
                if (primaryArtists != null) {
                    for (int j = 0; j < primaryArtists.length(); j++) {
                        JSONObject a = primaryArtists.optJSONObject(j);
                        if (a != null) {
                            if (artistsSb.length() > 0) artistsSb.append(' ');
                            artistsSb.append(decodeBasicHtmlEntities(a.optString("name", "")));
                        }
                    }
                }
                String combined = (sName + " " + sLabel + " " + artistsSb.toString().toLowerCase(Locale.ROOT)).trim();

                boolean hasAvoid = false;
                for (String w : activeAvoid) {
                    if (combined.contains(w)) {
                        hasAvoid = true;
                        break;
                    }
                }
                if (hasAvoid) continue;

                if (!rawTokens.isEmpty()) {
                    int matchedTokens = 0;
                    for (String tok : rawTokens) {
                        if (combined.contains(tok)) matchedTokens++;
                    }
                    int required = Math.min(2, rawTokens.size());
                    if (matchedTokens < required) continue;
                }

                long sDur = s.optLong("duration", 0);
                if (sDur > 0 && sDur < 65 && expectedDurationSec > 75) continue;
                if (expectedDurationSec > 45 && sDur > 0) {
                    long maxDiff = Math.max(45L, (long) (expectedDurationSec * 0.35));
                    if (Math.abs(sDur - expectedDurationSec) > maxDiff) continue;
                }

                JSONArray dlUrls = s.optJSONArray("downloadUrl");
                if (dlUrls == null || dlUrls.length() == 0) continue;

                List<String> orderedUrls = extractOrderedJioSaavnUrls(dlUrls);
                for (String candUrl : orderedUrls) {
                    long probedLen = probeStreamFullRange(candUrl, VISIONOS_UA);
                    if (probedLen >= 0L) {
                        long finalDur = sDur > 0 ? sDur : expectedDurationSec;
                        String saavnMime = candUrl.toLowerCase(Locale.ROOT).contains(".mp3") ? "audio/mpeg" : "audio/mp4";
                        return new StreamCacheEntry(
                            candUrl,
                            candUrl,
                            "",
                            finalDur,
                            false,
                            VISIONOS_UA,
                            probedLen,
                            StreamCacheEntry.computeExpiresAtMs(candUrl),
                            saavnMime
                        );
                    }
                }
            }
        } catch (Exception ignored) {
        } finally {
            if (conn != null) {
                try { conn.disconnect(); } catch (Exception ignored) {}
            }
        }
        return null;
    }

    private static List<String> extractMeaningfulTokens(String lowerText) {
        List<String> allTokens = new ArrayList<>();
        List<String> longTokens = new ArrayList<>();
        Matcher m = QUERY_TOKEN_PATTERN.matcher(lowerText);
        while (m.find()) {
            String tok = m.group();
            if ("official".equals(tok) || "audio".equals(tok) || "video".equals(tok)
                    || "lyrics".equals(tok) || "lyric".equals(tok) || "full".equals(tok)) {
                continue;
            }
            allTokens.add(tok);
            if (tok.length() > 2) {
                longTokens.add(tok);
            }
        }
        return longTokens.isEmpty() ? allTokens : longTokens;
    }

    private static String decodeBasicHtmlEntities(String text) {
        if (text == null || text.isEmpty()) return "";
        return text
            .replace("&amp;", "&")
            .replace("&quot;", "\"")
            .replace("&#039;", "'")
            .replace("&#39;", "'")
            .replace("&apos;", "'");
    }

    private static List<String> extractOrderedJioSaavnUrls(JSONArray dlUrls) {
        List<JSONObject> entries = new ArrayList<>();
        for (int i = 0; i < dlUrls.length(); i++) {
            JSONObject obj = dlUrls.optJSONObject(i);
            if (obj != null && isAllowedStreamUrl(obj.optString("url", "").trim())) {
                entries.add(obj);
            }
        }
        Collections.sort(entries, (a, b) -> Integer.compare(
            parseKbpsQuality(b.optString("quality", "")),
            parseKbpsQuality(a.optString("quality", ""))
        ));
        List<String> urls = new ArrayList<>();
        for (JSONObject e : entries) {
            urls.add(e.optString("url", "").trim());
        }
        return urls;
    }

    private static int parseKbpsQuality(String quality) {
        if (quality == null || quality.isEmpty()) return 0;
        try {
            String digits = quality.replaceAll("[^0-9]", "");
            return digits.isEmpty() ? 0 : Integer.parseInt(digits);
        } catch (Exception ignored) {
            return 0;
        }
    }

    private List<CarTrack> searchYouTubeMusicTracksNative(String query, int maxResults) {
        return searchYouTubeMusicTracksStatic(query, maxResults);
    }

    private static List<CarTrack> searchYouTubeMusicTracksStatic(String query, int maxResults) {
        List<CarTrack> out = new ArrayList<>();
        if (query == null || query.trim().isEmpty()) return out;
        HttpURLConnection conn = null;
        try {
            URL url = new URL("https://music.youtube.com/youtubei/v1/search?prettyPrint=false");
            conn = (HttpURLConnection) url.openConnection();
            conn.setRequestMethod("POST");
            conn.setDoOutput(true);
            conn.setConnectTimeout(5000);
            conn.setReadTimeout(5000);
            conn.setRequestProperty("Content-Type", "application/json");
            conn.setRequestProperty("User-Agent", "Mozilla/5.0 (Linux; Android 14)");

            JSONObject client = new JSONObject();
            client.put("clientName", "WEB_REMIX");
            client.put("clientVersion", "1.20260918.01.00");
            client.put("hl", "en");
            client.put("gl", getDeviceCountryCode());

            JSONObject context = new JSONObject();
            context.put("client", client);

            JSONObject body = new JSONObject();
            body.put("context", context);
            body.put("query", query.trim());
            body.put("params", "EgWKAQIIAWoKEAkQBRAKEAMQBA=="); // Songs filter

            byte[] bytes = body.toString().getBytes(StandardCharsets.UTF_8);
            try (OutputStream os = conn.getOutputStream()) {
                os.write(bytes);
            }

            if (conn.getResponseCode() != 200) return out;
            String resp = readStreamToString(conn.getInputStream());
            JSONObject root = new JSONObject(resp);
            extractMusicRenderersRecursive(root, out, maxResults);
        } catch (Exception ignored) {
        } finally {
            if (conn != null) {
                try { conn.disconnect(); } catch (Exception ignored) {}
            }
        }
        return out;
    }

    private static void extractMusicRenderersRecursive(Object node, List<CarTrack> out, int maxResults) {
        if (node == null || out.size() >= maxResults) return;
        if (node instanceof JSONObject) {
            JSONObject obj = (JSONObject) node;
            if (obj.has("musicResponsiveListItemRenderer")) {
                JSONObject item = obj.optJSONObject("musicResponsiveListItemRenderer");
                if (item != null) {
                    JSONObject pid = item.optJSONObject("playlistItemData");
                    String vid = pid != null ? pid.optString("videoId", "") : "";
                    if (vid.length() == 11) {
                        JSONArray flexCols = item.optJSONArray("flexColumns");
                        if (flexCols != null && flexCols.length() > 0) {
                            String title = extractRunsText(flexCols.optJSONObject(0));
                            String meta = flexCols.length() > 1 ? extractRunsText(flexCols.optJSONObject(1)) : "UpBeat";
                            String artist = meta;
                            if (meta.contains("•")) {
                                String[] parts = meta.split("•");
                                for (String p : parts) {
                                    String trimmed = p.trim();
                                    if (!trimmed.equalsIgnoreCase("Song") && !trimmed.equalsIgnoreCase("Video") && !trimmed.isEmpty()) {
                                        artist = trimmed;
                                        break;
                                    }
                                }
                            }
                            if (!title.isEmpty()) {
                                out.add(new CarTrack(title, artist, vid));
                            }
                        }
                    }
                }
            }
            JSONArray names = obj.names();
            if (names != null) {
                for (int i = 0; i < names.length() && out.size() < maxResults; i++) {
                    String key = names.optString(i);
                    extractMusicRenderersRecursive(obj.opt(key), out, maxResults);
                }
            }
        } else if (node instanceof JSONArray) {
            JSONArray arr = (JSONArray) node;
            for (int i = 0; i < arr.length() && out.size() < maxResults; i++) {
                extractMusicRenderersRecursive(arr.opt(i), out, maxResults);
            }
        }
    }

    private static String extractRunsText(JSONObject colWrapper) {
        if (colWrapper == null) return "";
        JSONObject renderer = colWrapper.optJSONObject("musicResponsiveListItemFlexColumnRenderer");
        if (renderer == null) return "";
        JSONObject textObj = renderer.optJSONObject("text");
        if (textObj == null) return "";
        JSONArray runs = textObj.optJSONArray("runs");
        if (runs == null) return "";
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < runs.length(); i++) {
            JSONObject r = runs.optJSONObject(i);
            if (r != null) sb.append(r.optString("text", ""));
        }
        return sb.toString().trim();
    }

    private static String readStreamToString(InputStream is) throws Exception {
        ByteArrayOutputStream baos = new ByteArrayOutputStream();
        byte[] buf = new byte[4096];
        int n;
        while ((n = is.read(buf)) != -1) {
            baos.write(buf, 0, n);
        }
        is.close();
        return baos.toString("UTF-8");
    }

    // =========================================================================
    // MediaSession Callbacks (Car Screen & Steering Wheel Controls)
    // =========================================================================

    private class MediaSessionCallback extends MediaSessionCompat.Callback {
        @Override
        public void onPlay() {
            resumeStandaloneOrApp();
        }

        @Override
        public void onPause() {
            pauseStandaloneOrApp();
        }

        @Override
        public void onSkipToNext() {
            skipNextTrackFromCar();
        }

        @Override
        public void onSkipToPrevious() {
            skipPrevTrackFromCar();
        }

        @Override
        public void onFastForward() {
            seekStandaloneOrApp(currentPositionMs + 10000);
        }

        @Override
        public void onRewind() {
            seekStandaloneOrApp(Math.max(0, currentPositionMs - 10000));
        }

        @Override
        public void onSeekTo(long pos) {
            seekStandaloneOrApp(pos);
        }

        @Override
        public void onSkipToQueueItem(long id) {
            mConsecutivePlaybackErrors.set(0);
            CarTrack target = null;
            int idx = (int) id;
            synchronized (mActiveCarQueue) {
                if (idx >= 0 && idx < mActiveCarQueue.size()) {
                    target = mActiveCarQueue.get(idx);
                }
            }
            if (target == null) return;
            if (isWebViewPlaybackActive()) {
                lastUserActionTime = SystemClock.elapsedRealtime();
                lastUserActionWasPause = false;
                boolean matchesUserQueue = false;
                synchronized (mUserQueue) {
                    if (idx < mUserQueue.size()) {
                        CarTrack uq = mUserQueue.get(idx);
                        matchesUserQueue = (!target.videoId.isEmpty() && target.videoId.equals(uq.videoId))
                            || target.title.equalsIgnoreCase(uq.title);
                    }
                }
                if (matchesUserQueue) {
                    MainActivity.sInstance.dispatchCarAction("play_index", String.valueOf(idx));
                } else {
                    MainActivity.sInstance.dispatchCarAction("play_title_artist", target.title + "___" + target.artist);
                }
                return;
            }
            synchronized (mActiveCarQueue) {
                playQueueAtIndex(new ArrayList<>(mActiveCarQueue), idx, currentQueueTitle);
            }
        }

        @Override
        public void onSetRepeatMode(int repeatMode) {
            String next = "off";
            if (repeatMode == PlaybackStateCompat.REPEAT_MODE_ONE) next = "one";
            else if (repeatMode == PlaybackStateCompat.REPEAT_MODE_ALL || repeatMode == PlaybackStateCompat.REPEAT_MODE_GROUP) next = "all";
            mRepeatMode = next;
            getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                .edit().putString(KEY_REPEAT_MODE, next).apply();
            syncMediaSessionRepeatMode();
            updatePlaybackState(
                isCurrentlyPlaying ? PlaybackStateCompat.STATE_PLAYING : PlaybackStateCompat.STATE_PAUSED,
                currentPositionMs,
                isCurrentlyPlaying
            );
            if (MainActivity.sInstance != null) {
                MainActivity.sInstance.dispatchCarAction("toggle_loop", next);
            }
        }

        @Override
        public void onSetShuffleMode(int shuffleMode) {
            boolean enable = (shuffleMode == PlaybackStateCompat.SHUFFLE_MODE_ALL
                || shuffleMode == PlaybackStateCompat.SHUFFLE_MODE_GROUP);
            mShuffleEnabled = enable;
            syncMediaSessionShuffleMode();
            if (enable) {
                synchronized (mActiveCarQueue) {
                    if (mActiveCarQueue.size() > 1) {
                        CarTrack curr = (mActiveCarQueueIndex >= 0 && mActiveCarQueueIndex < mActiveCarQueue.size())
                            ? mActiveCarQueue.get(mActiveCarQueueIndex)
                            : null;
                        List<CarTrack> rest = new ArrayList<>();
                        for (int i = 0; i < mActiveCarQueue.size(); i++) {
                            if (curr == null || i != mActiveCarQueueIndex) {
                                rest.add(mActiveCarQueue.get(i));
                            }
                        }
                        Collections.shuffle(rest);
                        mActiveCarQueue.clear();
                        if (curr != null) mActiveCarQueue.add(curr);
                        mActiveCarQueue.addAll(rest);
                        mActiveCarQueueIndex = 0;
                        syncActiveCarQueueToMediaSession();
                    }
                }
            }
            updatePlaybackState(
                isCurrentlyPlaying ? PlaybackStateCompat.STATE_PLAYING : PlaybackStateCompat.STATE_PAUSED,
                currentPositionMs,
                isCurrentlyPlaying
            );
            if (isWebViewPlaybackActive()) {
                MainActivity.sInstance.dispatchCarAction("toggle_shuffle", enable ? "on" : "off");
            }
        }

        @Override
        public void onCustomAction(String action, Bundle extras) {
            if (ACTION_CUSTOM_TOGGLE_LOOP.equals(action)) {
                toggleLoopOneFromCar();
            } else if (ACTION_CUSTOM_TOGGLE_LIKE.equals(action)) {
                toggleLikeCurrentTrack();
            } else if (ACTION_CUSTOM_SHUFFLE.equals(action)) {
                shuffleCurrentQueueFromCar();
            } else if (ACTION_CUSTOM_AUTOMIX.equals(action)) {
                startRadioAutomixFromCar(false);
            }
        }

        @Override
        public void onPrepare() {
            resumeStandaloneOrApp();
        }

        @Override
        public void onPrepareFromMediaId(String mediaId, Bundle extras) {
            onPlayFromMediaId(mediaId, extras);
        }

        @Override
        public void onPrepareFromSearch(String query, Bundle extras) {
            onPlayFromSearch(query, extras);
        }

        @Override
        public void onPlayFromMediaId(String mediaId, Bundle extras) {
            if (mediaId == null) return;

            if ("play_automix".equals(mediaId)) {
                startRadioAutomixFromCar(true);
                return;
            }

            // 1. Shuffle Play button inside a playlist ("shuffleall_<id>") or Play All ("playall_<id>")
            boolean isShuffleAll = mediaId.startsWith("shuffleall_");
            if (isShuffleAll || mediaId.startsWith("playall_")) {
                String prefix = isShuffleAll ? "shuffleall_" : "playall_";
                String targetId = mediaId.substring(prefix.length());
                List<CarTrack> targetTracks = null;
                String qTitle = "UpBeat Queue";
                if (MEDIA_ID_LIB_FAVS.equals(targetId)) {
                    targetTracks = getEffectiveFavorites();
                    qTitle = "Liked Songs";
                } else if (MEDIA_ID_LIB_QUEUE.equals(targetId)) {
                    targetTracks = getEffectiveQueue();
                    qTitle = "Recent Plays";
                } else if (MEDIA_ID_LIB_DOWNLOADS.equals(targetId)) {
                    targetTracks = getSyncedDownloads();
                    qTitle = "Downloads & Offline";
                    if (targetTracks.isEmpty()) {
                        reportEmptyDownloadsError();
                        return;
                    }
                } else {
                    final HotPlaylistDef pl = findPlaylist(targetId);
                    if (pl != null) {
                        if (pl.tracks.isEmpty() && !pl.searchQuery.isEmpty()) {
                            mNetworkExecutor.submit(() -> {
                                List<CarTrack> fetched = searchYouTubeMusicTracksNative(pl.searchQuery, 15);
                                if (!fetched.isEmpty()) {
                                    synchronized (pl.tracks) {
                                        pl.tracks.clear();
                                        pl.tracks.addAll(fetched);
                                    }
                                    List<CarTrack> copy = new ArrayList<>(fetched);
                                    if (isShuffleAll) Collections.shuffle(copy);
                                    mMainHandler.post(() -> playQueueAtIndex(copy, 0, pl.title));
                                }
                            });
                            return;
                        }
                        targetTracks = new ArrayList<>(pl.tracks);
                        qTitle = pl.title;
                    }
                }
                if (targetTracks != null && !targetTracks.isEmpty()) {
                    if (isShuffleAll) Collections.shuffle(targetTracks);
                    playQueueAtIndex(targetTracks, 0, qTitle);
                    return;
                }
            }

            // 2. Specific track inside a Playlist ("pltrack__<plId>__<idx>")
            if (mediaId.startsWith("pltrack__")) {
                String[] parts = mediaId.split("__");
                if (parts.length >= 3) {
                    String plId = parts[1];
                    int idx = parseIntSafe(parts[2], 0);
                    HotPlaylistDef pl = findPlaylist(plId);
                    if (pl != null) {
                        playQueueAtIndex(pl.tracks, idx, pl.title);
                        return;
                    }
                }
            }

            // 3. Direct Playlist ID tapped
            if (MEDIA_ID_LIB_DOWNLOADS.equals(mediaId)) {
                List<CarTrack> downloads = getSyncedDownloads();
                if (downloads.isEmpty()) {
                    reportEmptyDownloadsError();
                    return;
                }
                playQueueAtIndex(downloads, 0, "Downloads & Offline");
                return;
            }
            HotPlaylistDef directPl = findPlaylist(mediaId);
            if (directPl != null) {
                playQueueAtIndex(directPl.tracks, 0, directPl.title);
                return;
            }

            // 4. Frequent Plays / Liked Song item ("fav_2" or "freq_2")
            if (mediaId.startsWith("fav_") || mediaId.startsWith("freq_")) {
                int idx = parseIntSafe(mediaId.substring(mediaId.indexOf('_') + 1), 0);
                playQueueAtIndex(getEffectiveFavorites(), idx, "Liked Songs");
                return;
            }

            // 5. Recent Queue item ("queue_1")
            if (mediaId.startsWith("queue_")) {
                int idx = parseIntSafe(mediaId.substring("queue_".length()), 0);
                playQueueAtIndex(getEffectiveQueue(), idx, "Recent Plays");
                return;
            }

            // 5b. Offline Downloads item ("dl_0")
            if ("dl_empty".equals(mediaId)) {
                reportEmptyDownloadsError();
                return;
            }
            if (mediaId.startsWith("dl_")) {
                List<CarTrack> downloads = getSyncedDownloads();
                if (downloads.isEmpty()) {
                    reportEmptyDownloadsError();
                    return;
                }
                int idx = parseIntSafe(mediaId.substring("dl_".length()), 0);
                playQueueAtIndex(downloads, idx, "Downloads & Offline");
                return;
            }

            // 6. Search result item ("search__videoId__Title__Artist")
            if (mediaId.startsWith("search__")) {
                String[] parts = mediaId.split("__", 4);
                if (parts.length >= 4) {
                    CarTrack st = new CarTrack(parts[2], parts[3], parts[1]);
                    List<CarTrack> singleAndMore = new ArrayList<>();
                    singleAndMore.add(st);
                    singleAndMore.addAll(getEffectiveFavorites());
                    playQueueAtIndex(singleAndMore, 0, "Search Results");
                    return;
                }
            }

            // Fallback: play Hindi Latest
            HotPlaylistDef def = mPlaylists.get(PL_HINDI_LATEST);
            if (def != null) {
                playQueueAtIndex(def.tracks, 0, def.title);
            }
        }

        @Override
        public void onPlayFromSearch(final String query, Bundle extras) {
            if (query == null || query.trim().isEmpty()) {
                resumeStandaloneOrApp();
                return;
            }
            mConsecutivePlaybackErrors.set(0);
            final String q = query.trim();
            currentTitle = q;
            currentArtist = "Searching UpBeat...";
            applyMediaMetadata();
            updatePlaybackState(PlaybackStateCompat.STATE_BUFFERING, 0, true);
            ensureForeground(true);
            notifyNotification();

            mNetworkExecutor.submit(() -> {
                List<CarTrack> results = searchYouTubeMusicTracksNative(q, 15);
                if (!results.isEmpty()) {
                    mMainHandler.post(() -> playQueueAtIndex(results, 0, "Search: " + q));
                } else {
                    List<CarTrack> offlineMatches = searchSyncedDownloads(q);
                    if (!offlineMatches.isEmpty()) {
                        mMainHandler.post(() -> playQueueAtIndex(offlineMatches, 0, "Downloads: " + q));
                        return;
                    }
                    mMainHandler.post(() -> {
                        isCurrentlyPlaying = false;
                        releaseLocks();
                        updatePlaybackStateWithError("No results found for \"" + q + "\"");
                        notifyNotification();
                    });
                }
            });
        }
    }

    // =========================================================================
    // Android Auto MediaBrowser Hierarchy (Home & Library Tabs + Grid Cards)
    // =========================================================================

    @Nullable
    @Override
    public BrowserRoot onGetRoot(@NonNull String clientPackageName, int clientUid, @Nullable Bundle rootHints) {
        Bundle extras = new Bundle();
        extras.putBoolean(CONTENT_STYLE_SUPPORTED, true);
        extras.putBoolean(SEARCH_SUPPORTED, true);
        extras.putInt(CONTENT_STYLE_BROWSABLE_HINT, CONTENT_STYLE_GRID_ITEM);
        extras.putInt(CONTENT_STYLE_PLAYABLE_HINT, CONTENT_STYLE_LIST_ITEM);
        return new BrowserRoot(MEDIA_ID_ROOT, extras);
    }

    @Override
    public void onLoadChildren(@NonNull String parentMediaId, @NonNull final Result<List<MediaBrowserCompat.MediaItem>> result) {
        List<MediaBrowserCompat.MediaItem> items = new ArrayList<>();

        // 1. ROOT -> 4 Top Navigation Tabs matching UpBeat v7.6.0 UI: "For You", "Playlists", "Top Charts", "Library"
        if (MEDIA_ID_ROOT.equals(parentMediaId)) {
            items.add(createTabItem(MEDIA_ID_TAB_FORYOU, "For You", R.drawable.ic_aa_foryou, CONTENT_STYLE_GRID_ITEM, CONTENT_STYLE_GRID_ITEM));
            items.add(createTabItem(MEDIA_ID_TAB_PLAYLISTS, "Playlists", R.drawable.ic_aa_playlists, CONTENT_STYLE_GRID_ITEM, CONTENT_STYLE_LIST_ITEM));
            items.add(createTabItem(MEDIA_ID_TAB_CHARTS, "Top Charts", R.drawable.ic_aa_charts, CONTENT_STYLE_GRID_ITEM, CONTENT_STYLE_LIST_ITEM));
            items.add(createTabItem(MEDIA_ID_TAB_LIBRARY, "Library", R.drawable.ic_aa_library, CONTENT_STYLE_GRID_ITEM, CONTENT_STYLE_LIST_ITEM));
            result.sendResult(items);
            return;
        }

        // 2. FOR YOU TAB -> Jump Back In, Synced Made For You, Moods, Quick Pick Songs
        if (MEDIA_ID_TAB_FORYOU.equals(parentMediaId) || "tab_home".equals(parentMediaId)) {
            List<CarTrack> favs = getEffectiveFavorites();
            List<CarTrack> queue = getEffectiveQueue();
            List<CarTrack> downloads = getSyncedDownloads();

            String jumpGroup = "Jump Back In";
            items.add(createBrowsableGridCard(
                MEDIA_ID_LIB_FAVS,
                "Liked Songs",
                favs.size() + " tracks • Rediscover",
                UpBeatArtProvider.buildCardUri("card_liked_home", "FAVORITES", "Liked Songs", "#F43F5E", getHeroVidFromList(favs)),
                jumpGroup
            ));
            items.add(createBrowsableGridCard(
                MEDIA_ID_LIB_DOWNLOADS,
                "Downloads & Offline",
                downloads.isEmpty() ? "0 offline tracks" : (downloads.size() + " tracks • Offline"),
                UpBeatArtProvider.buildCardUri("downloads_home", "OFFLINE", "Downloads", "#10B981", getHeroVidOrEmpty(downloads), getHeroCoverFromList(downloads)),
                jumpGroup
            ));
            items.add(createBrowsableGridCard(
                MEDIA_ID_LIB_QUEUE,
                "Recent Session",
                queue.size() + " tracks • Resume",
                UpBeatArtProvider.buildCardUri("card_recent_home", "RESUME", "Up Next", "#27272A", getHeroVidFromList(queue)),
                jumpGroup
            ));
            items.add(createPlayableGridCard(
                "play_automix",
                "Start Automix",
                "Endless vibe-matched radio",
                UpBeatArtProvider.buildCardUri("card_automix", "RADIO", "Automix", "#F43F5E", getHeroVidFromList(favs)),
                jumpGroup
            ));

            String forYouGroup = "Made For You";
            List<HotPlaylistDef> syncedForYou = getForYouMixes();
            for (int i = 0; i < syncedForYou.size() && i < 8; i++) {
                addPlaylistCardToGroup(items, syncedForYou.get(i).id, forYouGroup);
            }
            if (syncedForYou.isEmpty()) {
                addPlaylistCardToGroup(items, PL_BOLLYWOOD_SOUL, forYouGroup);
                addPlaylistCardToGroup(items, PL_INDIE_FRESH, forYouGroup);
                addPlaylistCardToGroup(items, PL_HINDI_TRENDY, forYouGroup);
            }

            String moodGroup = "Browse by Mood";
            synchronized (mMoodPlaylists) {
                for (HotPlaylistDef mood : mMoodPlaylists.values()) {
                    addPlaylistCardToGroup(items, mood.id, moodGroup);
                }
            }

            String quickGroup = "Quick Pick Songs";
            int freqCount = Math.min(6, favs.size());
            for (int i = 0; i < freqCount; i++) {
                CarTrack t = favs.get(i);
                Uri artUri = UpBeatArtProvider.buildYtThumbUri(t.videoId, t.title, t.coverUrl);
                items.add(createPlayableGridCard("freq_" + i, t.title, t.artist, artUri, quickGroup));
            }

            result.sendResult(items);
            return;
        }

        // 3. PLAYLISTS TAB -> User Saved Playlists + AI Mixes + Curated Mixes
        if (MEDIA_ID_TAB_PLAYLISTS.equals(parentMediaId)) {
            List<CarTrack> favs = getEffectiveFavorites();
            List<HotPlaylistDef> mixes = getUserMixes();
            String userGroup = "Your Playlists & Saved Mixes";
            items.add(createBrowsableGridCard(
                MEDIA_ID_LIB_FAVS,
                "Liked Songs",
                favs.size() + " tracks",
                UpBeatArtProvider.buildCardUri("pl_liked", "COLLECTION", "Liked Songs", "#F43F5E", getHeroVidFromList(favs)),
                userGroup
            ));
            for (HotPlaylistDef mix : mixes) {
                addPlaylistCardToGroup(items, mix.id, userGroup);
            }

            String curatedGroup = "UpBeat Curated Mixes";
            addPlaylistCardToGroup(items, PL_INDIE_FRESH, curatedGroup);
            addPlaylistCardToGroup(items, PL_BOLLYWOOD_SOUL, curatedGroup);
            addPlaylistCardToGroup(items, PL_HINDI_LATEST, curatedGroup);
            result.sendResult(items);
            return;
        }

        // 4. TOP CHARTS TAB -> Synced Daily Top Charts + Built-in Chart Fallbacks
        if (MEDIA_ID_TAB_CHARTS.equals(parentMediaId)) {
            String chartGroup = "Daily Top Charts";
            List<HotPlaylistDef> syncedCharts = getSyncedCharts();
            java.util.Set<String> addedTitles = new java.util.HashSet<>();
            for (HotPlaylistDef ch : syncedCharts) {
                addPlaylistCardToGroup(items, ch.id, chartGroup);
                addedTitles.add(ch.title.toLowerCase());
            }
            for (HotPlaylistDef def : mPlaylists.values()) {
                if (!addedTitles.contains(def.title.toLowerCase())) {
                    addPlaylistCardToGroup(items, def.id, chartGroup);
                }
            }
            result.sendResult(items);
            return;
        }

        // 5. LIBRARY TAB -> Saved Collections + Direct Liked Songs List
        if (MEDIA_ID_TAB_LIBRARY.equals(parentMediaId)) {
            List<CarTrack> downloads = getSyncedDownloads();
            List<CarTrack> favs = getEffectiveFavorites();
            List<CarTrack> queue = getEffectiveQueue();

            String plGroup = "Your Collection";
            items.add(createBrowsableGridCard(
                MEDIA_ID_LIB_DOWNLOADS,
                "Downloads & Offline",
                downloads.isEmpty() ? "0 offline tracks" : (downloads.size() + (downloads.size() == 1 ? " offline track" : " offline tracks")),
                UpBeatArtProvider.buildCardUri("downloads_lib", "OFFLINE", "Downloads", "#10B981", getHeroVidOrEmpty(downloads), getHeroCoverFromList(downloads)),
                plGroup
            ));
            items.add(createBrowsableGridCard(
                MEDIA_ID_LIB_FAVS,
                "Liked Songs",
                favs.size() + " saved tracks",
                UpBeatArtProvider.buildCardUri("lib_liked", "COLLECTION", "Liked Songs", "#F43F5E", getHeroVidFromList(favs)),
                plGroup
            ));
            items.add(createBrowsableGridCard(
                MEDIA_ID_LIB_QUEUE,
                "Up Next & Recents",
                queue.size() + " tracks",
                UpBeatArtProvider.buildCardUri("lib_recent", "QUEUE", "Recent Plays", "#27272A", getHeroVidFromList(queue)),
                plGroup
            ));
            for (HotPlaylistDef mix : getUserMixes()) {
                addPlaylistCardToGroup(items, mix.id, "Saved Playlists");
            }

            String songsGroup = "Liked Songs (" + favs.size() + ")";
            for (int i = 0; i < favs.size(); i++) {
                CarTrack t = favs.get(i);
                Uri thumbUri = UpBeatArtProvider.buildYtThumbUri(t.videoId, t.title, t.coverUrl);
                items.add(createPlayableListItem("fav_" + i, t.title, formatTrackSubtitle(t), thumbUri, songsGroup));
            }

            result.sendResult(items);
            return;
        }

        // 6. INSIDE ANY PLAYLIST / FOR YOU / CHART / MOOD
        final HotPlaylistDef pl = findPlaylist(parentMediaId);
        if (pl != null) {
            if (!pl.tracks.isEmpty()) {
                result.sendResult(buildPlaylistDetailItems(pl));
                return;
            }
            if (!pl.searchQuery.isEmpty()) {
                result.detach();
                mNetworkExecutor.submit(() -> {
                    boolean sent = false;
                    try {
                        List<CarTrack> fetched = searchYouTubeMusicTracksNative(pl.searchQuery, 15);
                        synchronized (pl.tracks) {
                            if (pl.tracks.isEmpty()) {
                                if (!fetched.isEmpty()) {
                                    pl.tracks.addAll(fetched);
                                } else {
                                    HotPlaylistDef fallback = mPlaylists.get(PL_HINDI_LATEST);
                                    if (fallback != null) pl.tracks.addAll(fallback.tracks);
                                }
                            }
                        }
                        result.sendResult(buildPlaylistDetailItems(pl));
                        sent = true;
                    } catch (Exception ignored) {
                    } finally {
                        if (!sent) {
                            try {
                                result.sendResult(buildPlaylistDetailItems(pl));
                            } catch (Exception ignored) {
                                result.sendResult(new ArrayList<>());
                            }
                        }
                    }
                });
                return;
            }
        }

        // 7. INSIDE LIBRARY -> LIKED SONGS FOLDER
        if (MEDIA_ID_LIB_FAVS.equals(parentMediaId)) {
            List<CarTrack> favs = getEffectiveFavorites();
            items.add(createPlayableListItem(
                "playall_" + MEDIA_ID_LIB_FAVS,
                "▶ Play All Liked Songs",
                favs.size() + " songs • In Order",
                UpBeatArtProvider.buildCardUri("playall_favs", "PLAY ALL", "Liked Songs", "#F43F5E", getHeroVidFromList(favs)),
                "Controls"
            ));
            items.add(createPlayableListItem(
                "shuffleall_" + MEDIA_ID_LIB_FAVS,
                "🔀 Shuffle Liked Songs",
                favs.size() + " songs • Shuffled",
                UpBeatArtProvider.buildCardUri("shuf_favs", "SHUFFLE", "Liked Songs", "#27272A", getHeroVidFromList(favs)),
                "Controls"
            ));
            for (int i = 0; i < favs.size(); i++) {
                CarTrack t = favs.get(i);
                items.add(createPlayableListItem(
                    "fav_" + i,
                    t.title,
                    formatTrackSubtitle(t),
                    UpBeatArtProvider.buildYtThumbUri(t.videoId, t.title, t.coverUrl),
                    "Liked Songs"
                ));
            }
            result.sendResult(items);
            return;
        }

        // 8. INSIDE LIBRARY -> RECENT PLAYS & QUEUE FOLDER
        if (MEDIA_ID_LIB_QUEUE.equals(parentMediaId)) {
            List<CarTrack> queue = getEffectiveQueue();
            items.add(createPlayableListItem(
                "playall_" + MEDIA_ID_LIB_QUEUE,
                "▶ Resume Recent Plays",
                queue.size() + " tracks in queue",
                UpBeatArtProvider.buildCardUri("playall_queue", "RESUME", "Recent Plays", "#F43F5E", getHeroVidFromList(queue)),
                "Controls"
            ));
            items.add(createPlayableListItem(
                "shuffleall_" + MEDIA_ID_LIB_QUEUE,
                "🔀 Shuffle Recent Queue",
                queue.size() + " tracks • Shuffled",
                UpBeatArtProvider.buildCardUri("shuf_queue", "SHUFFLE", "Recent Plays", "#27272A", getHeroVidFromList(queue)),
                "Controls"
            ));
            for (int i = 0; i < queue.size(); i++) {
                CarTrack t = queue.get(i);
                items.add(createPlayableListItem(
                    "queue_" + i,
                    t.title,
                    formatTrackSubtitle(t),
                    UpBeatArtProvider.buildYtThumbUri(t.videoId, t.title, t.coverUrl),
                    "Recent Plays"
                ));
            }
            result.sendResult(items);
            return;
        }

        // 8b. INSIDE LIBRARY -> DOWNLOADS & OFFLINE FOLDER
        if (MEDIA_ID_LIB_DOWNLOADS.equals(parentMediaId)) {
            List<CarTrack> downloads = getSyncedDownloads();
            if (downloads.isEmpty()) {
                items.add(createPlayableListItem(
                    "dl_empty",
                    "No Offline Downloads Yet",
                    "Download songs in UpBeat phone app for offline car playback",
                    buildDrawableUri(R.drawable.ic_aa_downloads),
                    "Downloads & Offline"
                ));
                result.sendResult(items);
                return;
            }
            String heroVid = getHeroVidOrEmpty(downloads);
            String heroCover = getHeroCoverFromList(downloads);
            items.add(createPlayableListItem(
                "playall_" + MEDIA_ID_LIB_DOWNLOADS,
                "▶ Play All",
                downloads.size() + (downloads.size() == 1 ? " song • Ready Offline" : " songs • Ready Offline"),
                UpBeatArtProvider.buildCardUri("playall_downloads", "PLAY ALL", "Offline", "#10B981", heroVid, heroCover),
                "Controls"
            ));
            items.add(createPlayableListItem(
                "shuffleall_" + MEDIA_ID_LIB_DOWNLOADS,
                "🔀 Shuffle Play",
                downloads.size() + (downloads.size() == 1 ? " song • Shuffled" : " songs • Shuffled"),
                UpBeatArtProvider.buildCardUri("shuf_downloads", "SHUFFLE", "Offline", "#27272A", heroVid, heroCover),
                "Controls"
            ));
            for (int i = 0; i < downloads.size(); i++) {
                CarTrack t = downloads.get(i);
                boolean isCachedLocally = isValidVideoId(t.videoId) && findCachedAudioFile(t.videoId) != null;
                String sub = formatTrackSubtitle(t);
                if (isCachedLocally) {
                    sub = "Offline Ready • " + sub;
                }
                items.add(createPlayableListItem(
                    "dl_" + i,
                    t.title,
                    sub,
                    UpBeatArtProvider.buildYtThumbUri(t.videoId, t.title, t.coverUrl),
                    "Downloads & Offline"
                ));
            }
            result.sendResult(items);
            return;
        }

        // Fallback: never return an empty list so Android Auto never shows "Could not load your selection"
        HotPlaylistDef fallbackPl = mPlaylists.get(PL_HINDI_LATEST);
        if (fallbackPl != null) {
            result.sendResult(buildPlaylistDetailItems(fallbackPl));
            return;
        }
        result.sendResult(items);
    }

    private List<MediaBrowserCompat.MediaItem> buildPlaylistDetailItems(HotPlaylistDef pl) {
        List<MediaBrowserCompat.MediaItem> list = new ArrayList<>();
        String heroVid = pl.getHeroVideoId();
        String heroCover = pl.getHeroCoverUrl();
        int count;
        synchronized (pl.tracks) {
            count = pl.tracks.size();
        }
        list.add(createPlayableListItem(
            "playall_" + pl.id,
            "▶ Play All — " + pl.title,
            count + " songs • Continuous Playback",
            UpBeatArtProvider.buildCardUri("playall_" + pl.id, "PLAY ALL", pl.badgeRibbon, pl.badgeColor, heroVid, heroCover),
            "Quick Actions"
        ));
        list.add(createPlayableListItem(
            "shuffleall_" + pl.id,
            "🔀 Shuffle Play — " + pl.title,
            count + " songs • Shuffled Order",
            UpBeatArtProvider.buildCardUri("shuf_" + pl.id, "SHUFFLE", pl.badgeRibbon, "#27272A", heroVid, heroCover),
            "Quick Actions"
        ));
        synchronized (pl.tracks) {
            for (int i = 0; i < pl.tracks.size(); i++) {
                CarTrack t = pl.tracks.get(i);
                list.add(createPlayableListItem(
                    "pltrack__" + pl.id + "__" + i,
                    t.title,
                    formatTrackSubtitle(t),
                    UpBeatArtProvider.buildYtThumbUri(t.videoId, t.title, t.coverUrl),
                    pl.title
                ));
            }
        }
        return list;
    }

    private String formatTrackSubtitle(CarTrack t) {
        if (t.durationText != null && !t.durationText.isEmpty()) {
            return t.durationText + " • " + t.artist;
        }
        return t.artist;
    }

    @Override
    public void onSearch(@NonNull final String query, Bundle extras, @NonNull final Result<List<MediaBrowserCompat.MediaItem>> result) {
        result.detach();
        mNetworkExecutor.submit(() -> {
            List<MediaBrowserCompat.MediaItem> items = new ArrayList<>();
            try {
                List<CarTrack> found = searchYouTubeMusicTracksNative(query, 15);
                for (CarTrack t : found) {
                    String safeTitle = t.title.replace("__", " ");
                    String safeArtist = t.artist.replace("__", " ");
                    items.add(createPlayableListItem(
                        "search__" + t.videoId + "__" + safeTitle + "__" + safeArtist,
                        t.title,
                        t.artist,
                        UpBeatArtProvider.buildYtThumbUri(t.videoId, t.title),
                        "Search Results"
                    ));
                }
                if (items.isEmpty()) {
                    List<CarTrack> downloads = getSyncedDownloads();
                    String lowerQ = query != null ? query.trim().toLowerCase(Locale.ROOT) : "";
                    for (int i = 0; i < downloads.size() && items.size() < 15; i++) {
                        CarTrack t = downloads.get(i);
                        if (matchesTrackQuery(t, lowerQ)) {
                            items.add(createPlayableListItem(
                                "dl_" + i,
                                t.title,
                                "Offline • " + formatTrackSubtitle(t),
                                UpBeatArtProvider.buildYtThumbUri(t.videoId, t.title, t.coverUrl),
                                "Downloads & Offline"
                            ));
                        }
                    }
                }
                if (items.isEmpty()) {
                    HotPlaylistDef def = mPlaylists.get(PL_HINDI_LATEST);
                    if (def != null) {
                        synchronized (def.tracks) {
                            for (int i = 0; i < Math.min(6, def.tracks.size()); i++) {
                                CarTrack t = def.tracks.get(i);
                                items.add(createPlayableListItem(
                                    "pltrack__" + def.id + "__" + i,
                                    t.title,
                                    t.artist,
                                    UpBeatArtProvider.buildYtThumbUri(t.videoId, t.title),
                                    "Suggested Tracks"
                                ));
                            }
                        }
                    }
                }
            } catch (Exception ignored) {
            } finally {
                result.sendResult(items);
            }
        });
    }

    private List<CarTrack> getEffectiveFavorites() {
        synchronized (mUserFavorites) {
            if (!mUserFavorites.isEmpty()) {
                return new ArrayList<>(mUserFavorites);
            }
        }
        synchronized (mUserQueue) {
            if (!mUserQueue.isEmpty()) {
                return new ArrayList<>(mUserQueue);
            }
        }
        HotPlaylistDef def = mPlaylists.get(PL_HINDI_LATEST);
        return def != null ? new ArrayList<>(def.tracks) : new ArrayList<>();
    }

    private List<CarTrack> getEffectiveQueue() {
        synchronized (mUserQueue) {
            if (!mUserQueue.isEmpty()) {
                return new ArrayList<>(mUserQueue);
            }
        }
        return getEffectiveFavorites();
    }

    private static boolean matchesTrackQuery(CarTrack t, String lowerQuery) {
        if (t == null) return false;
        if (lowerQuery == null || lowerQuery.isEmpty()) return true;
        return (t.title != null && t.title.toLowerCase(Locale.ROOT).contains(lowerQuery))
            || (t.artist != null && t.artist.toLowerCase(Locale.ROOT).contains(lowerQuery));
    }

    private void reportEmptyDownloadsError() {
        isCurrentlyPlaying = false;
        releaseLocks();
        updatePlaybackStateWithError("No offline downloads synced yet.");
        notifyNotification();
    }

    private List<CarTrack> searchSyncedDownloads(String query) {
        List<CarTrack> out = new ArrayList<>();
        if (query == null) return out;
        String lowerQ = query.trim().toLowerCase(Locale.ROOT);
        if (lowerQ.isEmpty()) return out;
        synchronized (mUserDownloads) {
            for (CarTrack t : mUserDownloads) {
                if (matchesTrackQuery(t, lowerQ)) {
                    out.add(t);
                    if (out.size() >= 15) break;
                }
            }
        }
        return out;
    }

    private String getHeroVidFromList(List<CarTrack> list) {
        if (list != null) {
            for (CarTrack t : list) {
                if (t.videoId != null && t.videoId.length() == 11) {
                    return t.videoId;
                }
            }
        }
        return "XtZTpxnrHAc";
    }

    private String getHeroVidOrEmpty(List<CarTrack> list) {
        if (list != null) {
            for (CarTrack t : list) {
                if (isValidVideoId(t.videoId)) {
                    return t.videoId;
                }
            }
        }
        return "";
    }

    private String getHeroCoverFromList(List<CarTrack> list) {
        if (list != null) {
            for (CarTrack t : list) {
                if (t.coverUrl != null && !t.coverUrl.isEmpty()) {
                    return t.coverUrl;
                }
            }
        }
        return "";
    }

    private Uri buildDrawableUri(int drawableResId) {
        return new Uri.Builder()
            .scheme(ContentResolver.SCHEME_ANDROID_RESOURCE)
            .authority(getPackageName())
            .appendPath(String.valueOf(drawableResId))
            .build();
    }

    private void addPlaylistCardToGroup(List<MediaBrowserCompat.MediaItem> items, String plId, String groupTitle) {
        HotPlaylistDef pl = findPlaylist(plId);
        if (pl == null) return;
        Uri cardArtUri = UpBeatArtProvider.buildCardUri(
            pl.id,
            pl.badgeTop,
            pl.badgeRibbon,
            pl.badgeColor,
            pl.getHeroVideoId(),
            pl.getHeroCoverUrl()
        );
        items.add(createBrowsableGridCard(pl.id, pl.title, pl.subtitle, cardArtUri, groupTitle));
    }

    private MediaBrowserCompat.MediaItem createTabItem(String id, String title, int drawableResId, int browsableStyle, int playableStyle) {
        Bundle extras = new Bundle();
        extras.putInt(CONTENT_STYLE_BROWSABLE_HINT, browsableStyle);
        extras.putInt(CONTENT_STYLE_PLAYABLE_HINT, playableStyle);

        MediaDescriptionCompat desc = new MediaDescriptionCompat.Builder()
            .setMediaId(id)
            .setTitle(title)
            .setIconUri(buildDrawableUri(drawableResId))
            .setExtras(extras)
            .build();
        return new MediaBrowserCompat.MediaItem(desc, MediaBrowserCompat.MediaItem.FLAG_BROWSABLE);
    }

    private MediaBrowserCompat.MediaItem createBrowsableGridCard(String id, String title, String subtitle, Uri iconUri, String groupTitle) {
        Bundle extras = new Bundle();
        extras.putInt(CONTENT_STYLE_BROWSABLE_HINT, CONTENT_STYLE_GRID_ITEM);
        extras.putInt(CONTENT_STYLE_PLAYABLE_HINT, CONTENT_STYLE_LIST_ITEM);
        if (groupTitle != null && !groupTitle.isEmpty()) {
            extras.putString(CONTENT_STYLE_GROUP_TITLE_HINT, groupTitle);
        }

        MediaDescriptionCompat.Builder builder = new MediaDescriptionCompat.Builder()
            .setMediaId(id)
            .setTitle(title)
            .setSubtitle(subtitle)
            .setExtras(extras);
        if (iconUri != null) {
            builder.setIconUri(iconUri);
        }
        return new MediaBrowserCompat.MediaItem(builder.build(), MediaBrowserCompat.MediaItem.FLAG_BROWSABLE);
    }

    private MediaBrowserCompat.MediaItem createPlayableGridCard(String id, String title, String subtitle, Uri iconUri, String groupTitle) {
        Bundle extras = new Bundle();
        extras.putInt(CONTENT_STYLE_PLAYABLE_HINT, CONTENT_STYLE_GRID_ITEM);
        if (groupTitle != null && !groupTitle.isEmpty()) {
            extras.putString(CONTENT_STYLE_GROUP_TITLE_HINT, groupTitle);
        }

        MediaDescriptionCompat.Builder builder = new MediaDescriptionCompat.Builder()
            .setMediaId(id)
            .setTitle(title)
            .setSubtitle(subtitle)
            .setExtras(extras);
        if (iconUri != null) {
            builder.setIconUri(iconUri);
        }
        return new MediaBrowserCompat.MediaItem(builder.build(), MediaBrowserCompat.MediaItem.FLAG_PLAYABLE);
    }

    private MediaBrowserCompat.MediaItem createPlayableListItem(String id, String title, String subtitle, Uri iconUri, String groupTitle) {
        Bundle extras = new Bundle();
        extras.putInt(CONTENT_STYLE_PLAYABLE_HINT, CONTENT_STYLE_LIST_ITEM);
        if (groupTitle != null && !groupTitle.isEmpty()) {
            extras.putString(CONTENT_STYLE_GROUP_TITLE_HINT, groupTitle);
        }

        MediaDescriptionCompat.Builder builder = new MediaDescriptionCompat.Builder()
            .setMediaId(id)
            .setTitle(title)
            .setSubtitle(subtitle)
            .setExtras(extras);
        if (iconUri != null) {
            builder.setIconUri(iconUri);
        }
        return new MediaBrowserCompat.MediaItem(builder.build(), MediaBrowserCompat.MediaItem.FLAG_PLAYABLE);
    }

    private int parseIntSafe(String s, int fallback) {
        try {
            return Integer.parseInt(s.trim());
        } catch (Exception e) {
            return fallback;
        }
    }

    // =========================================================================
    // Notification & Phone UI Sync
    // =========================================================================

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        ensureForeground(isCurrentlyPlaying);
        MediaButtonReceiver.handleIntent(mMediaSession, intent);

        if (intent != null && intent.getAction() != null) {
            String act = intent.getAction();
            if (ACTION_TOGGLE_PLAY.equals(act)) {
                if (isCurrentlyPlaying) {
                    pauseStandaloneOrApp();
                } else {
                    resumeStandaloneOrApp();
                }
                return START_STICKY;
            } else if (ACTION_PLAY.equals(act)) {
                resumeStandaloneOrApp();
                return START_STICKY;
            } else if (ACTION_PAUSE.equals(act)) {
                pauseStandaloneOrApp();
                return START_STICKY;
            } else if (ACTION_NEXT.equals(act)) {
                skipNextTrackFromCar();
                return START_STICKY;
            } else if (ACTION_PREV.equals(act)) {
                skipPrevTrackFromCar();
                return START_STICKY;
            } else if (ACTION_REWIND.equals(act)) {
                seekStandaloneOrApp(Math.max(0, currentPositionMs - 10000));
                return START_STICKY;
            } else if (ACTION_FORWARD.equals(act)) {
                seekStandaloneOrApp(currentPositionMs + 10000);
                return START_STICKY;
            } else if (ACTION_STOP.equals(act)) {
                isCurrentlyPlaying = false;
                mUsingStandalonePlayer = false;
                releaseStandalonePlayer();
                abandonAudioFocus();
                releaseLocks();
                updatePlaybackState(PlaybackStateCompat.STATE_STOPPED, 0, false);
                if (MainActivity.sInstance != null) {
                    MainActivity.sInstance.dispatchCarAction("pause", "");
                }
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
                    stopForeground(STOP_FOREGROUND_REMOVE);
                } else {
                    stopForeground(true);
                }
                mIsForeground = false;
                stopSelf();
                return START_NOT_STICKY;
            }
        }

        if (intent != null && intent.hasExtra("title")) {
            String t = intent.getStringExtra("title");
            String a = intent.getStringExtra("artist");
            String art = intent.getStringExtra("artUrl");
            long dur = intent.getLongExtra("durationSec", 0);
            long pos = intent.getLongExtra("positionSec", 0);
            boolean playing = intent.getBooleanExtra("isPlaying", false);
            handlePlaybackUpdate(playing, t, a, art, dur, pos);
        }

        if (isCurrentlyPlaying) {
            if (!mIsForeground) {
                ensureForeground(true);
            }
            acquireLocks();
        } else {
            releaseLocks();
        }
        return START_STICKY;
    }

    private void ensureForeground(boolean isPlaying) {
        try {
            Notification notification = buildNotification(currentTitle, currentArtist, isPlaying);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                startForeground(
                    NOTIFICATION_ID,
                    notification,
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK
                );
            } else {
                startForeground(NOTIFICATION_ID, notification);
            }
            mIsForeground = true;
        } catch (Exception ignored) {}
    }

    /**
     * Called when the phone WebView UI plays or updates a track.
     * If the phone WebView starts playing a song, we release the standalone player so they never overlap.
     */
    public synchronized void handlePlaybackUpdate(boolean isPlaying, String title, String artist, String artUrl, long durationSec, long positionSec) {
        String cleanTitle = (title != null && !title.trim().isEmpty()) ? title.trim() : "UpBeat";
        String cleanArtist = (artist != null && !artist.trim().isEmpty()) ? artist.trim() : "";
        String cleanArt = (artUrl != null) ? artUrl.trim() : "";

        if (isPlaying && mUsingStandalonePlayer) {
            if ((SystemClock.elapsedRealtime() - mLastStandaloneStartTime) < 800 && !cleanTitle.equals(currentTitle)) {
                return;
            }
            mUsingStandalonePlayer = false;
            releaseStandalonePlayer();
            abandonAudioFocus();
        } else if (!isPlaying && mUsingStandalonePlayer) {
            // Ignore paused telemetry from background WebView while standalone car mode is active
            return;
        }

        boolean trackChanged = !cleanTitle.equals(currentTitle)
            || !cleanArtist.equals(currentArtist)
            || (!cleanArt.isEmpty() && !cleanArt.equals(currentArtUrl));
        boolean durationChanged = (durationSec > 0 && Math.abs(currentDurationMs - (durationSec * 1000)) > 1500);

        long timeSinceUserAction = SystemClock.elapsedRealtime() - lastUserActionTime;
        if (!trackChanged && timeSinceUserAction < 1200) {
            if (lastUserActionWasPause && isPlaying) {
                isPlaying = false;
            } else if (!lastUserActionWasPause && !isPlaying) {
                isPlaying = true;
            } else {
                lastUserActionTime = 0;
            }
        } else if (trackChanged) {
            lastUserActionTime = 0;
        }
        boolean playStateChanged = (isCurrentlyPlaying != isPlaying);

        currentTitle = cleanTitle;
        currentArtist = cleanArtist;
        isCurrentlyPlaying = isPlaying;
        currentPositionMs = Math.max(0, positionSec * 1000);
        if (durationSec > 0) {
            currentDurationMs = durationSec * 1000;
        }
        String resolvedVid = "";
        int viIdx = cleanArt.indexOf("/vi/");
        if (viIdx >= 0 && cleanArt.length() >= viIdx + 15) {
            resolvedVid = cleanArt.substring(viIdx + 4, viIdx + 15);
        }
        if (resolvedVid.isEmpty()) {
            synchronized (mUserQueue) {
                int qIdx = findTrackIndexInList(mUserQueue, "", cleanTitle, cleanArtist);
                if (qIdx >= 0) resolvedVid = mUserQueue.get(qIdx).videoId;
            }
        }
        if (resolvedVid.isEmpty()) {
            synchronized (mUserFavorites) {
                int fIdx = findTrackIndexInList(mUserFavorites, "", cleanTitle, cleanArtist);
                if (fIdx >= 0) resolvedVid = mUserFavorites.get(fIdx).videoId;
            }
        }
        if (resolvedVid.isEmpty()) {
            synchronized (mUserDownloads) {
                int dIdx = findTrackIndexInList(mUserDownloads, "", cleanTitle, cleanArtist);
                if (dIdx >= 0) resolvedVid = mUserDownloads.get(dIdx).videoId;
            }
        }
        if (!resolvedVid.isEmpty()) {
            currentVideoId = resolvedVid;
        }

        // Keep Android Auto queue & activeQueueItemId synchronized with active phone playback
        boolean queueUpdated = false;
        if (!mUsingStandalonePlayer && !"UpBeat".equals(cleanTitle)) {
            synchronized (mActiveCarQueue) {
                int idx = findTrackIndexInList(mActiveCarQueue, currentVideoId, cleanTitle, cleanArtist);
                if (idx < 0) {
                    synchronized (mUserQueue) {
                        int uqIdx = findTrackIndexInList(mUserQueue, currentVideoId, cleanTitle, cleanArtist);
                        if (uqIdx >= 0) {
                            mActiveCarQueue.clear();
                            mActiveCarQueue.addAll(mUserQueue);
                            idx = uqIdx;
                            queueUpdated = true;
                        }
                    }
                }
                if (idx < 0) {
                    mActiveCarQueue.add(0, new CarTrack(cleanTitle, cleanArtist, currentVideoId, "", cleanArt));
                    if (mActiveCarQueue.size() > 50) {
                        mActiveCarQueue.remove(mActiveCarQueue.size() - 1);
                    }
                    idx = 0;
                    queueUpdated = true;
                }
                if (idx != mActiveCarQueueIndex) {
                    mActiveCarQueueIndex = idx;
                    queueUpdated = true;
                }
            }
        }

        if (isCurrentlyPlaying) {
            if (!mIsForeground) {
                ensureForeground(true);
            }
            acquireLocks();
        } else {
            releaseLocks();
        }

        if (queueUpdated) {
            syncActiveCarQueueToMediaSession();
        }

        if (trackChanged || durationChanged) {
            if (trackChanged) {
                cachedArtworkBitmap = createDefaultArtwork(currentTitle);
                cachedArtworkUrl = "";
                currentArtUrl = cleanArt;

                if (!cleanArt.isEmpty()) {
                    loadArtworkBitmapAsync(cleanArt);
                }
            }

            mMediaSession.setActive(true);
            applyMediaMetadata();
            notifyNotification();
        } else if (playStateChanged) {
            notifyNotification();
        }

        updatePlaybackState(
            isCurrentlyPlaying ? PlaybackStateCompat.STATE_PLAYING : PlaybackStateCompat.STATE_PAUSED,
            currentPositionMs,
            isCurrentlyPlaying
        );
    }

    private void updatePlaybackState(int state, long positionMs, boolean isPlaying) {
        updatePlaybackStateInternal(state, positionMs, isPlaying, null);
    }

    private void updatePlaybackStateWithError(String errorMessage) {
        updatePlaybackStateInternal(PlaybackStateCompat.STATE_ERROR, currentPositionMs, false, errorMessage);
    }

    private void updatePlaybackStateInternal(int state, long positionMs, boolean isPlaying, String errorMessage) {
        long actions = PlaybackStateCompat.ACTION_PLAY
            | PlaybackStateCompat.ACTION_PAUSE
            | PlaybackStateCompat.ACTION_PLAY_PAUSE
            | PlaybackStateCompat.ACTION_SKIP_TO_NEXT
            | PlaybackStateCompat.ACTION_SKIP_TO_PREVIOUS
            | PlaybackStateCompat.ACTION_SKIP_TO_QUEUE_ITEM
            | PlaybackStateCompat.ACTION_SET_REPEAT_MODE
            | PlaybackStateCompat.ACTION_SET_SHUFFLE_MODE
            | PlaybackStateCompat.ACTION_SEEK_TO
            | PlaybackStateCompat.ACTION_STOP
            | PlaybackStateCompat.ACTION_FAST_FORWARD
            | PlaybackStateCompat.ACTION_REWIND
            | PlaybackStateCompat.ACTION_PLAY_FROM_MEDIA_ID
            | PlaybackStateCompat.ACTION_PLAY_FROM_SEARCH
            | PlaybackStateCompat.ACTION_PREPARE
            | PlaybackStateCompat.ACTION_PREPARE_FROM_MEDIA_ID
            | PlaybackStateCompat.ACTION_PREPARE_FROM_SEARCH;

        PlaybackStateCompat.Builder stateBuilder = new PlaybackStateCompat.Builder()
            .setActions(actions)
            .setActiveQueueItemId(Math.max(0, mActiveCarQueueIndex))
            .setState(state, positionMs, isPlaying ? 1.0f : 0.0f, SystemClock.elapsedRealtime());

        if (errorMessage != null && !errorMessage.isEmpty()) {
            stateBuilder.setErrorMessage(PlaybackStateCompat.ERROR_CODE_APP_ERROR, errorMessage);
        }

        boolean loopOne = "one".equals(mRepeatMode);
        stateBuilder.addCustomAction(new PlaybackStateCompat.CustomAction.Builder(
            ACTION_CUSTOM_TOGGLE_LOOP,
            loopOne ? "Looping Song" : "Loop Song",
            loopOne ? R.drawable.ic_aa_loop_one : R.drawable.ic_aa_loop_off
        ).build());

        boolean liked = isCurrentTrackLiked();
        stateBuilder.addCustomAction(new PlaybackStateCompat.CustomAction.Builder(
            ACTION_CUSTOM_TOGGLE_LIKE,
            liked ? "Liked" : "Like",
            liked ? R.drawable.ic_aa_heart_filled : R.drawable.ic_aa_heart_outline
        ).build());

        stateBuilder.addCustomAction(new PlaybackStateCompat.CustomAction.Builder(
            ACTION_CUSTOM_SHUFFLE,
            "Shuffle",
            R.drawable.ic_aa_shuffle
        ).build());

        stateBuilder.addCustomAction(new PlaybackStateCompat.CustomAction.Builder(
            ACTION_CUSTOM_AUTOMIX,
            "Automix",
            R.drawable.ic_aa_foryou
        ).build());

        mMediaSession.setPlaybackState(stateBuilder.build());
    }

    private void applyMediaMetadata() {
        MediaMetadataCompat.Builder metaBuilder = new MediaMetadataCompat.Builder()
            .putString(MediaMetadataCompat.METADATA_KEY_TITLE, currentTitle)
            .putString(MediaMetadataCompat.METADATA_KEY_ARTIST, currentArtist)
            .putString(MediaMetadataCompat.METADATA_KEY_ALBUM, currentQueueTitle != null ? currentQueueTitle : "UpBeat")
            .putLong(MediaMetadataCompat.METADATA_KEY_DURATION, currentDurationMs);
        if (currentVideoId != null && !currentVideoId.isEmpty()) {
            metaBuilder.putString(MediaMetadataCompat.METADATA_KEY_MEDIA_ID, currentVideoId);
        }

        Bitmap artToUse = cachedArtworkBitmap != null ? cachedArtworkBitmap : createDefaultArtwork(currentTitle);
        if (artToUse != null) {
            metaBuilder.putBitmap(MediaMetadataCompat.METADATA_KEY_ALBUM_ART, artToUse);
        }
        if (currentArtUrl != null && !currentArtUrl.isEmpty()) {
            metaBuilder.putString(MediaMetadataCompat.METADATA_KEY_ALBUM_ART_URI, currentArtUrl);
            metaBuilder.putString(MediaMetadataCompat.METADATA_KEY_DISPLAY_ICON_URI, currentArtUrl);
        }

        mMediaSession.setMetadata(metaBuilder.build());
    }

    private Bitmap createDefaultArtwork(String title) {
        String key = (title != null && !title.trim().isEmpty())
            ? title.trim().substring(0, 1).toUpperCase()
            : "♫";

        Bitmap cached = mDefaultArtworkCache.get(key);
        if (cached != null) {
            return cached;
        }

        try {
            int size = 256;
            Bitmap bitmap = Bitmap.createBitmap(size, size, Bitmap.Config.ARGB_8888);
            Canvas canvas = new Canvas(bitmap);

            Paint bgPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
            Shader gradient = new LinearGradient(
                0, 0, size, size,
                new int[]{Color.parseColor("#0A0A0B"), Color.parseColor("#16161D"), Color.parseColor("#101015")},
                new float[]{0f, 0.55f, 1f},
                Shader.TileMode.CLAMP
            );
            bgPaint.setShader(gradient);
            canvas.drawRect(0, 0, size, size, bgPaint);

            Paint ringPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
            ringPaint.setStyle(Paint.Style.STROKE);
            ringPaint.setStrokeWidth(2f);
            ringPaint.setColor(Color.argb(55, 244, 63, 94));
            canvas.drawCircle(size / 2f, size / 2f, size * 0.42f, ringPaint);
            canvas.drawCircle(size / 2f, size / 2f, size * 0.30f, ringPaint);
            canvas.drawCircle(size / 2f, size / 2f, size * 0.18f, ringPaint);

            Paint centerPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
            centerPaint.setColor(Color.parseColor("#F43F5E"));
            canvas.drawCircle(size / 2f, size / 2f, size * 0.14f, centerPaint);

            Paint textPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
            textPaint.setColor(Color.WHITE);
            textPaint.setTextSize(size * 0.14f);
            textPaint.setTextAlign(Paint.Align.CENTER);
            textPaint.setFakeBoldText(true);

            float yPos = (size / 2f) - ((textPaint.descent() + textPaint.ascent()) / 2f);
            canvas.drawText(key, size / 2f, yPos, textPaint);

            mDefaultArtworkCache.put(key, bitmap);
            return bitmap;
        } catch (Exception e) {
            return null;
        }
    }

    private void loadArtworkBitmapAsync(final String urlString) {
        if (urlString == null || urlString.isEmpty()) return;

        Bitmap cached = mArtworkCache.get(urlString);
        if (cached != null) {
            cachedArtworkBitmap = cached;
            cachedArtworkUrl = urlString;
            applyMediaMetadata();
            notifyNotification();
            return;
        }

        final String targetTitle = currentTitle;
        mImageExecutor.submit(() -> {
            if (!UpBeatArtProvider.isAllowedArtworkUrl(urlString)) {
                return;
            }
            Bitmap bmp = null;
            HttpURLConnection conn = null;
            try {
                URL url = new URL(urlString);
                conn = (HttpURLConnection) url.openConnection();
                conn.setInstanceFollowRedirects(false);
                conn.setRequestProperty("User-Agent", "Mozilla/5.0 (Linux; Android 14) UpBeatAuto/7.6");
                conn.setConnectTimeout(4000);
                conn.setReadTimeout(4000);
                conn.connect();
                if (conn.getResponseCode() == 200) {
                    try (InputStream input = conn.getInputStream()) {
                        BitmapFactory.Options opts = new BitmapFactory.Options();
                        opts.inSampleSize = 2;
                        opts.inPreferredConfig = Bitmap.Config.ARGB_8888;
                        bmp = BitmapFactory.decodeStream(input, null, opts);
                    }
                }
            } catch (Exception ignored) {
                bmp = null;
            } finally {
                if (conn != null) {
                    try { conn.disconnect(); } catch (Exception ignored) {}
                }
            }

            final Bitmap finalBmp = bmp;
            mMainHandler.post(() -> {
                if (currentTitle.equals(targetTitle) && finalBmp != null) {
                    mArtworkCache.put(urlString, finalBmp);
                    cachedArtworkBitmap = finalBmp;
                    cachedArtworkUrl = urlString;
                    applyMediaMetadata();
                    notifyNotification();
                }
            });
        });
    }

    private void notifyNotification() {
        try {
            NotificationManager manager = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
            if (manager != null) {
                manager.notify(NOTIFICATION_ID, buildNotification(currentTitle, currentArtist, isCurrentlyPlaying));
            }
        } catch (Exception ignored) {}
    }

    private PendingIntent createActionIntent(String action) {
        Intent intent = new Intent(this, UpBeatMediaService.class);
        intent.setAction(action);
        int pFlags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            pFlags |= PendingIntent.FLAG_IMMUTABLE;
        }
        return PendingIntent.getService(this, action.hashCode(), intent, pFlags);
    }

    private Notification buildNotification(String title, String artist, boolean isPlaying) {
        Intent openIntent = new Intent(this, MainActivity.class);
        openIntent.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);

        int pendingFlags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            pendingFlags |= PendingIntent.FLAG_IMMUTABLE;
        }
        PendingIntent contentIntent = PendingIntent.getActivity(this, 0, openIntent, pendingFlags);

        NotificationCompat.Builder builder = new NotificationCompat.Builder(this, CHANNEL_ID)
            .setContentTitle(title)
            .setContentText(artist)
            .setSubText("UpBeat")
            .setSmallIcon(R.drawable.ic_upbeat_status)
            .setContentIntent(contentIntent)
            .setOngoing(isPlaying)
            .setSilent(true)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setPriority(NotificationCompat.PRIORITY_MAX)
            .setColor(Color.parseColor("#F43F5E"))
            .setColorized(true)
            .setCategory(NotificationCompat.CATEGORY_TRANSPORT);

        Bitmap artToUse = cachedArtworkBitmap != null ? cachedArtworkBitmap : createDefaultArtwork(title);
        if (artToUse != null) {
            builder.setLargeIcon(artToUse);
        }

        builder
            .addAction(new NotificationCompat.Action(
                R.drawable.ic_skip_previous, "Previous", createActionIntent(ACTION_PREV)))
            .addAction(new NotificationCompat.Action(
                R.drawable.ic_fast_rewind_10, "Rewind 10s", createActionIntent(ACTION_REWIND)))
            .addAction(new NotificationCompat.Action(
                isPlaying ? R.drawable.ic_pause : R.drawable.ic_play_arrow,
                isPlaying ? "Pause" : "Play",
                createActionIntent(ACTION_TOGGLE_PLAY)))
            .addAction(new NotificationCompat.Action(
                R.drawable.ic_fast_forward_10, "Forward 10s", createActionIntent(ACTION_FORWARD)))
            .addAction(new NotificationCompat.Action(
                R.drawable.ic_skip_next, "Next", createActionIntent(ACTION_NEXT)))
            .setStyle(new androidx.media.app.NotificationCompat.MediaStyle()
                .setMediaSession(mMediaSession.getSessionToken())
                .setShowActionsInCompactView(0, 2, 4)
                .setShowCancelButton(true)
                .setCancelButtonIntent(createActionIntent(ACTION_STOP)));

        return builder.build();
    }

    private void createNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationChannel channel = new NotificationChannel(
                CHANNEL_ID,
                "UpBeat Playback",
                NotificationManager.IMPORTANCE_LOW
            );
            channel.setDescription("Shows interactive music player controls in notification bar");
            channel.setShowBadge(false);
            channel.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
            NotificationManager manager = getSystemService(NotificationManager.class);
            if (manager != null) {
                manager.createNotificationChannel(channel);
            }
        }
    }

    private void refreshCarLibrary() {
        notifyChildrenChanged(MEDIA_ID_TAB_FORYOU);
        notifyChildrenChanged(MEDIA_ID_TAB_PLAYLISTS);
        notifyChildrenChanged(MEDIA_ID_TAB_CHARTS);
        notifyChildrenChanged(MEDIA_ID_TAB_LIBRARY);
        notifyChildrenChanged(MEDIA_ID_LIB_FAVS);
        notifyChildrenChanged(MEDIA_ID_LIB_QUEUE);
        notifyChildrenChanged(MEDIA_ID_LIB_DOWNLOADS);
    }

    private void notifyAllBrowserTabs() {
        notifyChildrenChanged(MEDIA_ID_ROOT);
        refreshCarLibrary();
    }

    public static void setRepeatMode(Context context, String mode) {
        if (context == null) return;
        String norm = normalizeRepeatMode(mode);
        context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            .edit().putString(KEY_REPEAT_MODE, norm).apply();
        if (sInstance != null) {
            sInstance.mRepeatMode = norm;
            sInstance.mMainHandler.post(() -> {
                if (sInstance != null) {
                    sInstance.syncMediaSessionRepeatMode();
                    sInstance.updatePlaybackState(
                        sInstance.isCurrentlyPlaying ? PlaybackStateCompat.STATE_PLAYING : PlaybackStateCompat.STATE_PAUSED,
                        sInstance.currentPositionMs,
                        sInstance.isCurrentlyPlaying
                    );
                }
            });
        }
    }

    public static void saveQueue(Context context, String queueJson) {
        if (context == null || queueJson == null) return;
        SharedPreferences prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
        prefs.edit().putString(KEY_QUEUE, queueJson).apply();
        if (sInstance != null) {
            sInstance.parseJsonToTrackList(queueJson, sInstance.mUserQueue);
            sInstance.mMainHandler.post(() -> {
                if (sInstance == null) return;
                if (!sInstance.mUsingStandalonePlayer) {
                    synchronized (sInstance.mActiveCarQueue) {
                        synchronized (sInstance.mUserQueue) {
                            if (!sInstance.mUserQueue.isEmpty()) {
                                sInstance.mActiveCarQueue.clear();
                                sInstance.mActiveCarQueue.addAll(sInstance.mUserQueue);
                                sInstance.currentQueueTitle = "UpBeat Queue";
                                int match = sInstance.findTrackIndexInList(
                                    sInstance.mActiveCarQueue,
                                    sInstance.currentVideoId,
                                    sInstance.currentTitle,
                                    sInstance.currentArtist
                                );
                                sInstance.mActiveCarQueueIndex = match >= 0 ? match : 0;
                            }
                        }
                    }
                    sInstance.syncActiveCarQueueToMediaSession();
                    sInstance.updatePlaybackState(
                        sInstance.isCurrentlyPlaying ? PlaybackStateCompat.STATE_PLAYING : PlaybackStateCompat.STATE_PAUSED,
                        sInstance.currentPositionMs,
                        sInstance.isCurrentlyPlaying
                    );
                }
                sInstance.notifyAllBrowserTabs();
            });
        }
    }

    public static void saveMixes(Context context, String mixesJson) {
        if (context == null || mixesJson == null) return;
        SharedPreferences prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
        prefs.edit().putString(KEY_MIXES, mixesJson).apply();
        if (sInstance != null) {
            sInstance.parseMixes(mixesJson);
            sInstance.mMainHandler.post(() -> {
                if (sInstance != null) {
                    sInstance.notifyAllBrowserTabs();
                }
            });
        }
    }

    public static void updateDownloads(String downloadsJson) {
        Context ctx = sInstance != null ? sInstance : MainActivity.sInstance;
        updateDownloads(ctx, downloadsJson);
    }

    public static void updateDownloads(Context context, String downloadsJson) {
        if (context == null || downloadsJson == null) return;
        List<CarTrack> validated = new ArrayList<>();
        if (!parseDownloadsJson(downloadsJson, validated)) {
            return;
        }
        String normalizedJson = serializeTrackListToJson(validated);
        SharedPreferences prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
        prefs.edit().putString(KEY_DOWNLOADS, normalizedJson).apply();
        if (sInstance != null) {
            synchronized (sInstance.mUserDownloads) {
                sInstance.mUserDownloads.clear();
                sInstance.mUserDownloads.addAll(validated);
            }
            sInstance.mMainHandler.post(() -> {
                if (sInstance != null) {
                    sInstance.refreshCarLibrary();
                }
            });
        }
    }

    public static void saveFavorites(Context context, String favsJson) {
        if (context == null || favsJson == null) return;
        SharedPreferences prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
        prefs.edit().putString(KEY_FAVS, favsJson).apply();
        if (sInstance != null) {
            sInstance.parseJsonToTrackList(favsJson, sInstance.mUserFavorites);
            sInstance.mMainHandler.post(() -> {
                if (sInstance != null) {
                    sInstance.notifyAllBrowserTabs();
                    sInstance.updatePlaybackState(
                        sInstance.isCurrentlyPlaying ? PlaybackStateCompat.STATE_PLAYING : PlaybackStateCompat.STATE_PAUSED,
                        sInstance.currentPositionMs,
                        sInstance.isCurrentlyPlaying
                    );
                }
            });
        }
    }

    public static void updatePlayback(Context context, boolean isPlaying, String title, String artist, String artUrl, long durationSec, long positionSec) {
        if (context == null) return;

        if (sInstance != null) {
            sInstance.mMainHandler.post(() -> {
                if (sInstance != null) {
                    sInstance.handlePlaybackUpdate(isPlaying, title, artist, artUrl, durationSec, positionSec);
                }
            });
            return;
        }

        try {
            Intent serviceIntent = new Intent(context, UpBeatMediaService.class);
            serviceIntent.putExtra("isPlaying", isPlaying);
            serviceIntent.putExtra("title", title != null ? title : "UpBeat");
            serviceIntent.putExtra("artist", artist != null ? artist : "");
            serviceIntent.putExtra("artUrl", artUrl != null ? artUrl : "");
            serviceIntent.putExtra("durationSec", durationSec);
            serviceIntent.putExtra("positionSec", positionSec);

            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                androidx.core.content.ContextCompat.startForegroundService(context, serviceIntent);
            } else {
                context.startService(serviceIntent);
            }
        } catch (Exception ignored) {}
    }

    private void acquireLocks() {
        try {
            if (wakeLock == null) {
                PowerManager pm = (PowerManager) getSystemService(Context.POWER_SERVICE);
                if (pm != null) {
                    wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "UpBeat::MediaWakeLock");
                    wakeLock.setReferenceCounted(false);
                }
            }
            if (wakeLock != null && !wakeLock.isHeld()) {
                wakeLock.acquire();
            }
        } catch (Exception ignored) {}

        try {
            if (wifiLock == null) {
                WifiManager wm = (WifiManager) getApplicationContext().getSystemService(Context.WIFI_SERVICE);
                if (wm != null) {
                    int lockType = Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q
                        ? WifiManager.WIFI_MODE_FULL_LOW_LATENCY
                        : WifiManager.WIFI_MODE_FULL_HIGH_PERF;
                    wifiLock = wm.createWifiLock(lockType, "UpBeat::MediaWifiLock");
                    wifiLock.setReferenceCounted(false);
                }
            }
            if (wifiLock != null && !wifiLock.isHeld()) {
                wifiLock.acquire();
            }
        } catch (Exception ignored) {}
    }

    private void releaseLocks() {
        try {
            if (wakeLock != null && wakeLock.isHeld()) {
                wakeLock.release();
            }
        } catch (Exception ignored) {}
        try {
            if (wifiLock != null && wifiLock.isHeld()) {
                wifiLock.release();
            }
        } catch (Exception ignored) {}
    }

    @Override
    public void onDestroy() {
        super.onDestroy();
        mIsForeground = false;
        releaseStandalonePlayer();
        if (mMediaSession != null) {
            mMediaSession.setActive(false);
            mMediaSession.release();
        }
        releaseLocks();
        try {
            mNetworkExecutor.shutdownNow();
            mImageExecutor.shutdownNow();
            mAudioCacheExecutor.shutdownNow();
        } catch (Exception ignored) {}
        sInstance = null;
    }
}
