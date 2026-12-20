package com.aaradhya.upbeat;

import android.Manifest;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.view.View;
import android.view.Window;
import android.view.WindowManager;
import android.webkit.JavascriptInterface;
import android.webkit.WebView;
import androidx.core.app.ActivityCompat;
import androidx.core.content.ContextCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {

    public static MainActivity sInstance = null;
    private static class CarActionItem {
        final String action;
        final String payload;
        final long createdAtMs;
        CarActionItem(String action, String payload) {
            this.action = action;
            this.payload = payload;
            this.createdAtMs = SystemClock.elapsedRealtime();
        }
    }
    private static final java.util.concurrent.ConcurrentLinkedDeque<CarActionItem> sPendingActionsQueue =
        new java.util.concurrent.ConcurrentLinkedDeque<>();
    private static final java.util.concurrent.ConcurrentLinkedQueue<String> sPendingDeepLinksQueue =
        new java.util.concurrent.ConcurrentLinkedQueue<>();
    private final java.util.concurrent.atomic.AtomicBoolean mDeliveringCarActions =
        new java.util.concurrent.atomic.AtomicBoolean(false);
    private final Handler mHandler = new Handler(Looper.getMainLooper());

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        sInstance = this;
        UpBeatMediaService.ensureLocalAudioProxyStarted(getApplicationContext());
        applyDarkSystemBars();

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            if (ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS)
                != PackageManager.PERMISSION_GRANTED) {
                ActivityCompat.requestPermissions(
                    this,
                    new String[] { Manifest.permission.POST_NOTIFICATIONS },
                    1001
                );
            }
        }

        if (this.bridge != null && this.bridge.getWebView() != null) {
            WebView wv = this.bridge.getWebView();
            wv.setBackgroundColor(Color.BLACK);
            wv.setLayerType(View.LAYER_TYPE_HARDWARE, null);
            wv.getSettings().setMediaPlaybackRequiresUserGesture(false);
            wv.getSettings().setJavaScriptCanOpenWindowsAutomatically(true);
            wv.getSettings().setSupportMultipleWindows(true);
            wv.getSettings().setDomStorageEnabled(true);
            wv.getSettings().setDatabaseEnabled(true);
            wv.getSettings().setCacheMode(android.webkit.WebSettings.LOAD_DEFAULT);
            wv.addJavascriptInterface(new UpBeatJsBridge(), "UpBeatNative");
        }

        handleCarIntent(getIntent());
        handleDeepLinkIntent(getIntent());
        registerBackHandler();
    }

    /**
     * Hardware back: let the web app close its top layer or go back one screen first
     * (window.UpBeatHandleBack). At the top level, move to the background instead of
     * finishing, so music keeps playing.
     */
    private void registerBackHandler() {
        getOnBackPressedDispatcher().addCallback(this, new androidx.activity.OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                WebView wv = (bridge != null) ? bridge.getWebView() : null;
                if (wv == null) {
                    moveTaskToBack(true);
                    return;
                }
                wv.evaluateJavascript(
                    "(function(){try{return !!(window.UpBeatHandleBack && window.UpBeatHandleBack());}catch(e){return false;}})()",
                    value -> {
                        if (!"true".equals(value)) {
                            moveTaskToBack(true);
                        }
                    }
                );
            }
        });
    }

    @Override
    public void onResume() {
        super.onResume();
        applyDarkSystemBars();
    }

    private void applyDarkSystemBars() {
        try {
            Window window = getWindow();
            if (window == null) return;
            window.clearFlags(WindowManager.LayoutParams.FLAG_TRANSLUCENT_STATUS);
            window.addFlags(WindowManager.LayoutParams.FLAG_DRAWS_SYSTEM_BAR_BACKGROUNDS);
            window.setStatusBarColor(Color.BLACK);
            window.setNavigationBarColor(Color.BLACK);

            WindowInsetsControllerCompat controller = WindowCompat.getInsetsController(window, window.getDecorView());
            if (controller != null) {
                controller.setAppearanceLightStatusBars(false); // Crisp white text/icons on pure AMOLED black
                controller.setAppearanceLightNavigationBars(false); // Crisp white icons on pure black nav bar
            }
        } catch (Exception ignored) {}
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        handleCarIntent(intent);
        handleDeepLinkIntent(intent);
    }

    private void handleDeepLinkIntent(Intent intent) {
        if (intent == null) return;
        android.net.Uri data = intent.getData();
        if (data != null) {
            String url = data.toString();
            if (url.startsWith("upbeat://") || url.contains("addFriend") || url.contains("jam=")) {
                dispatchDeepLink(url);
            }
        }
    }

    public synchronized void dispatchDeepLink(final String url) {
        if (url == null || url.trim().isEmpty()) return;
        sPendingDeepLinksQueue.add(url.trim());
        tryDeliverPendingDeepLink(0);
    }

    public synchronized void tryDeliverPendingDeepLink(final int attempt) {
        if (sPendingDeepLinksQueue.isEmpty()) return;
        if (this.bridge == null || this.bridge.getWebView() == null) {
            if (attempt < 50) {
                mHandler.postDelayed(() -> tryDeliverPendingDeepLink(attempt + 1), 300);
            }
            return;
        }

        final WebView wv = this.bridge.getWebView();
        wv.post(() -> {
            if (sPendingDeepLinksQueue.isEmpty()) return;
            final java.util.List<String> batch = new java.util.ArrayList<>(sPendingDeepLinksQueue);
            StringBuilder sb = new StringBuilder();
            sb.append("(function() {");
            sb.append("  if (typeof window.onUpBeatCarAction !== 'function') return 'retry';");
            for (String link : batch) {
                String safeLiteral = org.json.JSONObject.quote(link);
                sb.append("  window.dispatchEvent(new CustomEvent('upbeat-deep-link', { detail: ").append(safeLiteral).append(" }));");
            }
            sb.append("  return 'ok';");
            sb.append("})();");

            wv.evaluateJavascript(sb.toString(), value -> {
                if (value != null && value.contains("ok")) {
                    sPendingDeepLinksQueue.removeAll(batch);
                } else {
                    if (attempt < 100) {
                        mHandler.postDelayed(() -> tryDeliverPendingDeepLink(attempt + 1), 350);
                    }
                }
            });
        });
    }

    private void handleCarIntent(Intent intent) {
        if (intent != null && intent.hasExtra("car_action")) {
            String action = intent.getStringExtra("car_action");
            String payload = intent.getStringExtra("car_payload");
            dispatchCarAction(action, payload != null ? payload : "");
        }
    }

    public synchronized void dispatchCarAction(final String action, final String payload) {
        if (action == null) return;
        if (!"prewarm".equals(action)) {
            sPendingActionsQueue.add(new CarActionItem(action, payload != null ? payload : ""));
        }
        tryDeliverPendingCarAction(0);
    }

    public synchronized void tryDeliverPendingCarAction(final int attempt) {
        if (sPendingActionsQueue.isEmpty()) return;
        if (this.bridge == null || this.bridge.getWebView() == null) {
            if (attempt < 100) {
                mHandler.postDelayed(() -> tryDeliverPendingCarAction(attempt + 1), 300);
            }
            return;
        }

        final WebView wv = this.bridge.getWebView();
        wv.post(() -> {
            if (!mDeliveringCarActions.compareAndSet(false, true)) return;
            final java.util.List<CarActionItem> batch = new java.util.ArrayList<>();
            long nowMs = SystemClock.elapsedRealtime();
            CarActionItem polled;
            while ((polled = sPendingActionsQueue.poll()) != null) {
                if (("pause".equals(polled.action) || "play".equals(polled.action))
                    && (nowMs - polled.createdAtMs) > 4000L) {
                    continue;
                }
                batch.add(polled);
            }
            if (batch.isEmpty()) {
                mDeliveringCarActions.set(false);
                if (!sPendingActionsQueue.isEmpty()) {
                    tryDeliverPendingCarAction(0);
                }
                return;
            }

            StringBuilder sb = new StringBuilder();
            sb.append("(function() {");
            sb.append("  if (typeof window.onUpBeatCarAction !== 'function') return 'retry';");
            for (CarActionItem item : batch) {
                String safeAction = org.json.JSONObject.quote(item.action);
                String safePayload = org.json.JSONObject.quote(item.payload);
                sb.append("  window.onUpBeatCarAction(").append(safeAction).append(", ").append(safePayload).append(");");
            }
            sb.append("  return 'ok';");
            sb.append("})();");

            try {
                wv.evaluateJavascript(sb.toString(), value -> {
                    boolean delivered = value != null && value.contains("ok");
                    if (!delivered) {
                        requeueCarActionBatch(batch);
                    }
                    mDeliveringCarActions.set(false);
                    if (delivered) {
                        if (!sPendingActionsQueue.isEmpty()) {
                            tryDeliverPendingCarAction(0);
                        }
                    } else if (attempt < 100 && !sPendingActionsQueue.isEmpty()) {
                        mHandler.postDelayed(() -> tryDeliverPendingCarAction(attempt + 1), 350);
                    }
                });
            } catch (Throwable t) {
                requeueCarActionBatch(batch);
                mDeliveringCarActions.set(false);
                if (attempt < 100 && !sPendingActionsQueue.isEmpty()) {
                    mHandler.postDelayed(() -> tryDeliverPendingCarAction(attempt + 1), 350);
                }
            }
        });
    }

    /** Re-queues an undelivered batch at the front in reverse order to preserve FIFO ordering. */
    private static void requeueCarActionBatch(java.util.List<CarActionItem> batch) {
        long retryNowMs = SystemClock.elapsedRealtime();
        for (int i = batch.size() - 1; i >= 0; i--) {
            CarActionItem item = batch.get(i);
            if (("pause".equals(item.action) || "play".equals(item.action))
                && (retryNowMs - item.createdAtMs) > 4000L) {
                continue;
            }
            sPendingActionsQueue.addFirst(item);
        }
    }

    @Override
    public void onPause() {
        super.onPause();
        if (this.bridge != null && this.bridge.getWebView() != null) {
            this.bridge.getWebView().onResume();
            this.bridge.getWebView().resumeTimers();
        }
    }

    @Override
    public void onStop() {
        super.onStop();
        // Keep Chromium AwContents alive and streaming even when phone screen is turned off in car
        if (this.bridge != null && this.bridge.getWebView() != null) {
            this.bridge.getWebView().onResume();
            this.bridge.getWebView().resumeTimers();
        }
    }

    @Override
    public void onDestroy() {
        super.onDestroy();
        if (sInstance == this) {
            sInstance = null;
        }
    }

    public class UpBeatJsBridge {
        @JavascriptInterface
        public String getLocalAudioBaseUrl() {
            return UpBeatMediaService.ensureLocalAudioProxyStarted(MainActivity.this.getApplicationContext());
        }

        @JavascriptInterface
        public void readyForCarActions() {
            mHandler.post(() -> {
                tryDeliverPendingCarAction(0);
                tryDeliverPendingDeepLink(0);
            });
        }

        @JavascriptInterface
        public void updatePlayback(boolean isPlaying, String title, String artist) {
            updatePlayback(isPlaying, title, artist, "", 0, 0);
        }

        @JavascriptInterface
        public void updatePlayback(boolean isPlaying, String title, String artist, String artUrl, long durationSec, long positionSec) {
            UpBeatMediaService.updatePlayback(
                MainActivity.this,
                isPlaying,
                title,
                artist,
                artUrl,
                durationSec,
                positionSec
            );
        }

        @JavascriptInterface
        public void syncQueue(String queueJson) {
            UpBeatMediaService.saveQueue(MainActivity.this, queueJson);
        }

        @JavascriptInterface
        public void syncFavorites(String favoritesJson) {
            UpBeatMediaService.saveFavorites(MainActivity.this, favoritesJson);
        }

        @JavascriptInterface
        public void syncMixes(String mixesJson) {
            UpBeatMediaService.saveMixes(MainActivity.this, mixesJson);
        }

        @JavascriptInterface
        public void syncDownloads(String downloadsJson) {
            if (downloadsJson == null) return;
            try {
                UpBeatMediaService.updateDownloads(MainActivity.this, downloadsJson);
            } catch (Exception ignored) {}
        }

        @JavascriptInterface
        public void syncRepeatMode(String mode) {
            UpBeatMediaService.setRepeatMode(MainActivity.this, mode);
        }

        @JavascriptInterface
        public void openExternalUrl(String url) {
            if (url == null) return;
            String trimmed = url.trim();
            if (trimmed.isEmpty()) return;
            try {
                android.net.Uri uri = android.net.Uri.parse(trimmed);
                String scheme = uri.getScheme();
                if (scheme == null || (!"http".equalsIgnoreCase(scheme) && !"https".equalsIgnoreCase(scheme))) {
                    return;
                }
                Intent intent = new Intent(Intent.ACTION_VIEW, uri);
                intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                MainActivity.this.startActivity(intent);
            } catch (Exception ignored) {}
        }
    }
}
