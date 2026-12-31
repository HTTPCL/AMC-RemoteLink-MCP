package com.amc.remotelink;

import android.content.Context;
import android.net.ConnectivityManager;
import android.net.Network;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.concurrent.CopyOnWriteArrayList;

/** 维护到中继网关 /api/events 的单条 SSE 长连接，自动重连并把事件转到主线程。 */
public class SseManager {
    public interface Listener {
        void onEvent(String event, String data);

        void onConnection(boolean connected, String detail);
    }

    private static final int CONNECT_TIMEOUT_MS = 10_000;
    /** 网关每 15 秒发一次心跳；连续 3 次没收到任何数据就判定连接已死并重连。 */
    private static final int READ_TIMEOUT_MS = 45_000;
    private static final long NETWORK_DEBOUNCE_MS = 600;
    private static final long NETWORK_START_GRACE_MS = 2_000;

    private final Prefs prefs;
    private final ConnectivityManager connectivityManager;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final List<Listener> listeners = new CopyOnWriteArrayList<>();
    private volatile boolean running;
    private volatile boolean connected;
    private volatile HttpURLConnection activeConn;
    private Thread thread;
    private int generation;
    private ConnectivityManager.NetworkCallback networkCallback;
    private volatile long startedAt;

    private final Runnable networkRestartRunnable = new Runnable() {
        @Override
        public void run() {
            if (!running) {
                return;
            }
            if (SystemClock.elapsedRealtime() - startedAt < NETWORK_START_GRACE_MS) {
                return;
            }
            restart();
        }
    };

    public SseManager(Context context, Prefs prefs) {
        this.prefs = prefs;
        this.connectivityManager = (ConnectivityManager) context.getApplicationContext()
                .getSystemService(Context.CONNECTIVITY_SERVICE);
    }

    public void addListener(Listener listener) {
        if (!listeners.contains(listener)) {
            listeners.add(listener);
        }
        if (connected) {
            main.post(() -> listener.onConnection(true, null));
        }
    }

    public void removeListener(Listener listener) {
        listeners.remove(listener);
    }

    public boolean isConnected() {
        return connected;
    }

    public synchronized void start() {
        if (!prefs.isPaired()) {
            return;
        }
        // 线程异常退出时 running 可能仍为 true，这里以线程实际存活为准，允许重新拉起。
        if (running && thread != null && thread.isAlive()) {
            return;
        }
        running = true;
        connected = false;
        startedAt = SystemClock.elapsedRealtime();
        registerNetworkCallback();
        final int gen = ++generation;
        thread = new Thread(() -> loop(gen), "amc-sse");
        thread.setDaemon(true);
        thread.start();
    }

    public synchronized void stop() {
        running = false;
        generation++;
        main.removeCallbacks(networkRestartRunnable);
        unregisterNetworkCallback();
        HttpURLConnection conn = activeConn;
        if (conn != null) {
            try {
                conn.disconnect();
            } catch (Exception ignored) {
            }
        }
        if (thread != null) {
            thread.interrupt();
        }
        thread = null;
        connected = false;
    }

    public synchronized void restart() {
        stop();
        start();
    }

    private void registerNetworkCallback() {
        if (connectivityManager == null || networkCallback != null) {
            return;
        }
        try {
            ConnectivityManager.NetworkCallback callback = new ConnectivityManager.NetworkCallback() {
                @Override
                public void onAvailable(Network network) {
                    onNetworkChanged();
                }

                @Override
                public void onLost(Network network) {
                    onNetworkChanged();
                }
            };
            connectivityManager.registerDefaultNetworkCallback(callback);
            networkCallback = callback;
        } catch (Exception ignored) {
            networkCallback = null;
        }
    }

    private void unregisterNetworkCallback() {
        if (networkCallback != null && connectivityManager != null) {
            try {
                connectivityManager.unregisterNetworkCallback(networkCallback);
            } catch (Exception ignored) {
            }
        }
        networkCallback = null;
    }

    /** 网络切换或恢复时立刻重建连接，避免卡在旧连接或退避等待里。 */
    private void onNetworkChanged() {
        if (!running) {
            return;
        }
        main.removeCallbacks(networkRestartRunnable);
        main.postDelayed(networkRestartRunnable, NETWORK_DEBOUNCE_MS);
    }

    private void loop(int gen) {
        long backoff = 1000;
        while (running && gen == generation) {
            HttpURLConnection conn = null;
            boolean gotData = false;
            try {
                String base = ApiClient.normalizeBaseUrl(prefs.getBaseUrl());
                String token = prefs.getToken();
                if (token.isEmpty()) {
                    break;
                }
                conn = (HttpURLConnection) new URL(base + "/api/events").openConnection();
                conn.setRequestProperty("Authorization", "Bearer " + token);
                conn.setRequestProperty("Accept", "text/event-stream");
                conn.setRequestProperty("Cache-Control", "no-cache");
                conn.setConnectTimeout(CONNECT_TIMEOUT_MS);
                conn.setReadTimeout(READ_TIMEOUT_MS);
                activeConn = conn;
                int status = conn.getResponseCode();
                if (gen != generation || !running) {
                    break;
                }
                if (status == 401) {
                    connected = false;
                    main.post(() -> {
                        if (gen == generation) {
                            dispatchEvent("__auth_invalid__", "{}");
                            dispatchConnection(false, "auth");
                            stop();
                        }
                    });
                    break;
                }
                if (status != 200) {
                    throw new IllegalStateException("HTTP " + status);
                }
                setConnected(gen, true, null);
                BufferedReader reader = new BufferedReader(
                        new InputStreamReader(conn.getInputStream(), StandardCharsets.UTF_8));
                try {
                    String line;
                    String event = "message";
                    StringBuilder data = new StringBuilder();
                    while (running && gen == generation) {
                        line = reader.readLine();
                        if (line == null) {
                            break;
                        }
                        if (!gotData) {
                            gotData = true;
                            backoff = 1000;
                        }
                        if (line.isEmpty()) {
                            if (data.length() > 0) {
                                final String ev = event;
                                final String payload = data.toString();
                                main.post(() -> {
                                    if (gen == generation) {
                                        dispatchEvent(ev, payload);
                                    }
                                });
                            }
                            event = "message";
                            data.setLength(0);
                            continue;
                        }
                        if (line.startsWith(":")) {
                            continue;
                        }
                        int idx = line.indexOf(':');
                        String field = idx < 0 ? line : line.substring(0, idx);
                        String value = idx < 0 ? "" : line.substring(idx + 1);
                        if (value.startsWith(" ")) {
                            value = value.substring(1);
                        }
                        if ("event".equals(field)) {
                            event = value;
                        } else if ("data".equals(field)) {
                            if (data.length() > 0) {
                                data.append('\n');
                            }
                            data.append(value);
                        }
                    }
                } finally {
                    reader.close();
                }
                if (!running || gen != generation) {
                    break;
                }
                throw new IllegalStateException("连接已关闭");
            } catch (Exception error) {
                if (!running || gen != generation) {
                    break;
                }
                setConnected(gen, false, ApiClient.describeError(error));
                try {
                    Thread.sleep(backoff);
                } catch (InterruptedException interrupted) {
                    break;
                }
                backoff = Math.min(backoff * 2, 8000);
            } finally {
                if (activeConn == conn) {
                    activeConn = null;
                }
                if (conn != null) {
                    try {
                        conn.disconnect();
                    } catch (Exception ignored) {
                    }
                }
            }
        }
    }

    private void setConnected(int gen, boolean value, String detail) {
        if (gen != generation) {
            return;
        }
        boolean changed = connected != value;
        connected = value;
        if (changed) {
            main.post(() -> {
                if (gen == generation) {
                    dispatchConnection(value, detail);
                }
            });
        }
    }

    private void dispatchEvent(String event, String data) {
        for (Listener listener : listeners) {
            try {
                listener.onEvent(event, data);
            } catch (Exception ignored) {
            }
        }
    }

    private void dispatchConnection(boolean connected, String detail) {
        for (Listener listener : listeners) {
            try {
                listener.onConnection(connected, detail);
            } catch (Exception ignored) {
            }
        }
    }
}
