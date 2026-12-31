package com.amc.remotelink;

import android.app.Notification;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;

import androidx.core.app.NotificationCompat;
import androidx.core.content.ContextCompat;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/** 前台服务：保持 SSE 连接，收到审批事件时发系统通知提醒。 */
public class AlertService extends Service implements SseManager.Listener {
    private static final int STATUS_NOTIFY_ID = 100;
    private static volatile boolean running = false;

    private NotificationManager nm;
    private ExecutorService io;
    private Handler main;
    private boolean destroyed;
    private boolean syncInFlight;
    private boolean deviceOnline = true;
    private boolean connected = false;
    private int nextNotifyId = 1000;
    private final Map<String, Integer> itemNotifyIds = new HashMap<>();

    public static boolean isRunning() {
        return running;
    }

    /** 从 Activity / 广播接收器安全拉起前台提醒服务（后台受限时静默失败）。 */
    public static void start(Context context) {
        try {
            ContextCompat.startForegroundService(context, new Intent(context, AlertService.class));
        } catch (Exception ignored) {
        }
    }

    @Override
    public void onCreate() {
        super.onCreate();
        nm = getSystemService(NotificationManager.class);
        io = Executors.newSingleThreadExecutor();
        main = new Handler(Looper.getMainLooper());
        if (!startForegroundWithStatus(statusText())) {
            stopSelf();
            return;
        }
        running = true;
        KeepAliveScheduler.schedule(this);
        App app = App.get();
        app.sse().addListener(this);
        app.sse().start();
        if (app.prefs().isPaired()) {
            syncFromState();
        }
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (!running || !App.get().prefs().isPaired()) {
            stopSelf();
            return START_NOT_STICKY;
        }
        if (!startForegroundWithStatus(statusText())) {
            stopSelf();
            return START_NOT_STICKY;
        }
        KeepAliveScheduler.schedule(this);
        App.get().sse().start();
        return START_STICKY;
    }

    @Override
    public void onTaskRemoved(Intent rootIntent) {
        super.onTaskRemoved(rootIntent);
        // 用户从多任务里划掉应用后尝试尽快把提醒服务拉回来。
        if (App.get().prefs().isPaired()) {
            KeepAliveScheduler.scheduleRestartSoon(this);
        }
    }

    @Override
    public void onDestroy() {
        running = false;
        destroyed = true;
        App.get().sse().removeListener(this);
        cancelAllAlerts();
        if (main != null) {
            main.removeCallbacksAndMessages(null);
        }
        if (io != null) {
            io.shutdownNow();
        }
        try {
            stopForeground(STOP_FOREGROUND_REMOVE);
        } catch (Exception ignored) {
        }
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    private String statusText() {
        if (!connected) {
            return "正在连接中继网关…";
        }
        return deviceOnline ? "已连接 · 电脑在线，等待审批" : "已连接 · 电脑端连接器离线";
    }

    private Notification buildStatusNotification(String text) {
        Intent intent = new Intent(this, MainActivity.class);
        intent.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        PendingIntent pi = PendingIntent.getActivity(
                this, 1, intent, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        return new NotificationCompat.Builder(this, App.CHANNEL_STATUS)
                .setSmallIcon(R.drawable.ic_notifications)
                .setContentTitle("AMC RemoteLink")
                .setContentText(text)
                .setOngoing(true)
                .setOnlyAlertOnce(true)
                .setPriority(NotificationCompat.PRIORITY_LOW)
                .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
                .setContentIntent(pi)
                .build();
    }

    private boolean startForegroundWithStatus(String text) {
        try {
            Notification notification = buildStatusNotification(text);
            if (Build.VERSION.SDK_INT >= 34) {
                startForeground(STATUS_NOTIFY_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE);
            } else {
                startForeground(STATUS_NOTIFY_ID, notification);
            }
            return true;
        } catch (Exception error) {
            return false;
        }
    }

    private void updateStatusNotification() {
        if (nm == null || destroyed) {
            return;
        }
        try {
            nm.notify(STATUS_NOTIFY_ID, buildStatusNotification(statusText()));
        } catch (Exception ignored) {
        }
    }

    @Override
    public void onConnection(boolean connected, String detail) {
        this.connected = connected;
        updateStatusNotification();
    }

    @Override
    public void onEvent(String event, String data) {
        try {
            if ("__auth_invalid__".equals(event)) {
                App.get().logoutLocal();
                stopSelf();
                return;
            }
            if ("hello".equals(event)) {
                JSONObject json = new JSONObject(data);
                deviceOnline = json.optBoolean("online", true);
                updateStatusNotification();
                // 每次（重）连上事件流都向电脑核对一次待审批，补上离线期间错过的提醒
                syncFromState();
                return;
            }
            if ("device-status".equals(event)) {
                JSONObject json = new JSONObject(data);
                deviceOnline = json.optBoolean("online", true);
                updateStatusNotification();
                return;
            }
            if ("approval-created".equals(event)) {
                JSONObject item = new JSONObject(data);
                JSONObject ai = item.optJSONObject("aiReview");
                boolean waitForAi = false;
                if (ai != null) {
                    String aiStatus = ai.optString("status", "");
                    waitForAi = "reviewing".equals(aiStatus) || "allowed".equals(aiStatus);
                }
                if (!waitForAi) {
                    postAlert(item, "待审批");
                }
                return;
            }
            if ("approval-attention".equals(event)) {
                postAlert(new JSONObject(data), "AI 需人工确认");
                return;
            }
            if ("approval-warn".equals(event)) {
                postAlert(new JSONObject(data), "即将超时");
                return;
            }
            if ("approval-resolved".equals(event)) {
                JSONObject item = new JSONObject(data);
                String id = item.optString("id", "");
                Integer notifyId = itemNotifyIds.remove(id);
                if (notifyId != null && nm != null) {
                    nm.cancel(notifyId);
                }
            }
        } catch (Exception ignored) {
        }
    }

    /** 拉取当前待审批列表，用于重连后补发通知并清理已处理的旧通知。 */
    private void syncFromState() {
        if (syncInFlight || destroyed) {
            return;
        }
        final App app = App.get();
        if (!app.prefs().isPaired()) {
            return;
        }
        syncInFlight = true;
        io.execute(() -> {
            try {
                JSONObject state = app.api().get("/api/state");
                JSONArray pending = state.optJSONArray("pending");
                final List<JSONObject> items = new ArrayList<>();
                if (pending != null) {
                    for (int i = 0; i < pending.length(); i++) {
                        JSONObject item = pending.optJSONObject(i);
                        if (item != null) {
                            items.add(item);
                        }
                    }
                }
                main.post(() -> {
                    syncInFlight = false;
                    if (!destroyed) {
                        applyPendingSnapshot(items);
                    }
                });
            } catch (ApiException error) {
                main.post(() -> {
                    syncInFlight = false;
                    if (destroyed) {
                        return;
                    }
                    if (error.status == 401) {
                        App.get().logoutLocal();
                        stopSelf();
                    }
                });
            } catch (Exception error) {
                main.post(() -> syncInFlight = false);
            }
        });
    }

    private void applyPendingSnapshot(List<JSONObject> items) {
        if (nm == null || destroyed) {
            return;
        }
        Set<String> pendingIds = new HashSet<>();
        for (JSONObject item : items) {
            String id = item.optString("id", "");
            if (id.isEmpty()) {
                continue;
            }
            pendingIds.add(id);
            if (itemNotifyIds.containsKey(id)) {
                continue;
            }
            JSONObject ai = item.optJSONObject("aiReview");
            String aiStatus = ai == null ? "" : ai.optString("status", "");
            // AI 正在审核或已自动放行时不打扰，等待后续 attention 事件或自动放行
            if ("reviewing".equals(aiStatus) || "allowed".equals(aiStatus)) {
                continue;
            }
            String prefix;
            if ("flagged".equals(aiStatus)) {
                prefix = "AI 需人工确认";
            } else if ("error".equals(aiStatus)) {
                prefix = "AI 审核异常，待审批";
            } else {
                prefix = "待审批";
            }
            postAlert(item, prefix);
        }
        for (String id : new ArrayList<>(itemNotifyIds.keySet())) {
            if (!pendingIds.contains(id)) {
                Integer notifyId = itemNotifyIds.remove(id);
                if (notifyId != null) {
                    try {
                        nm.cancel(notifyId);
                    } catch (Exception ignored) {
                    }
                }
            }
        }
    }

    private void cancelAllAlerts() {
        if (nm != null) {
            for (Integer notifyId : itemNotifyIds.values()) {
                try {
                    nm.cancel(notifyId);
                } catch (Exception ignored) {
                }
            }
        }
        itemNotifyIds.clear();
    }

    private void postAlert(JSONObject item, String prefix) {
        if (item == null || nm == null || destroyed) {
            return;
        }
        String itemId = item.optString("id", "");
        if (itemId.isEmpty()) {
            return;
        }
        int notifyId;
        Integer existing = itemNotifyIds.get(itemId);
        if (existing != null) {
            notifyId = existing;
        } else {
            notifyId = nextNotifyId++;
            itemNotifyIds.put(itemId, notifyId);
        }
        String title = item.optString("title", "操作请求");
        String agent = item.optString("agent", "");
        String source = Ui.sourceLabel(item.optString("kind", ""));
        String target = item.optString("target", "");
        String text = prefix + "：" + title;
        if (!target.isEmpty()) {
            text += "\n" + target;
        }
        String shortText = (source.isEmpty() ? "" : source + " · ") + agent
                + (target.isEmpty() ? "" : " · " + target);
        if (shortText.length() > 160) {
            shortText = shortText.substring(0, 160) + "…";
        }
        Intent intent = new Intent(this, MainActivity.class);
        intent.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        intent.putExtra("open_id", itemId);
        PendingIntent pi = PendingIntent.getActivity(
                this, notifyId, intent, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        Notification notification = new NotificationCompat.Builder(this, App.CHANNEL_ALERTS)
                .setSmallIcon(R.drawable.ic_notifications)
                .setContentTitle(prefix + " · " + title)
                .setContentText(shortText)
                .setStyle(new NotificationCompat.BigTextStyle().bigText(text))
                .setPriority(NotificationCompat.PRIORITY_HIGH)
                .setCategory(NotificationCompat.CATEGORY_ALARM)
                .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
                .setAutoCancel(true)
                .setOnlyAlertOnce(false)
                .setContentIntent(pi)
                .build();
        try {
            nm.notify(notifyId, notification);
        } catch (Exception ignored) {
        }
    }
}
