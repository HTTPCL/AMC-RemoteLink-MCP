package com.amc.remotelink;

import android.app.Application;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.content.Intent;

import org.json.JSONArray;

/** 应用级单例：偏好、API 客户端、SSE 管理器与设置表单 schema 缓存。 */
public class App extends Application {
    public static final String CHANNEL_STATUS = "amc_status";
    public static final String CHANNEL_ALERTS = "amc_alerts";

    private static App instance;
    private Prefs prefs;
    private ApiClient api;
    private SseManager sse;
    private JSONArray schemaCache;

    @Override
    public void onCreate() {
        super.onCreate();
        instance = this;
        prefs = new Prefs(this);
        api = new ApiClient(prefs);
        sse = new SseManager(this, prefs);
        createNotificationChannels();
    }

    public static App get() {
        return instance;
    }

    public Prefs prefs() {
        return prefs;
    }

    public ApiClient api() {
        return api;
    }

    public SseManager sse() {
        return sse;
    }

    public JSONArray getSchemaCache() {
        return schemaCache;
    }

    public void setSchemaCache(JSONArray schemaCache) {
        this.schemaCache = schemaCache;
    }

    /** 退出配对：停止 SSE、清除本地令牌并停掉提醒服务。 */
    public void logoutLocal() {
        sse.stop();
        prefs.clearAuth();
        KeepAliveScheduler.cancel(this);
        try {
            stopService(new Intent(this, AlertService.class));
        } catch (Exception ignored) {
        }
    }

    private void createNotificationChannels() {
        NotificationManager manager = getSystemService(NotificationManager.class);
        if (manager == null) {
            return;
        }
        NotificationChannel status = new NotificationChannel(
                CHANNEL_STATUS, "连接状态", NotificationManager.IMPORTANCE_LOW);
        status.setDescription("保持与电脑端审批台的中继连接");
        status.setShowBadge(false);
        status.setSound(null, null);
        manager.createNotificationChannel(status);

        NotificationChannel alerts = new NotificationChannel(
                CHANNEL_ALERTS, "审批提醒", NotificationManager.IMPORTANCE_HIGH);
        alerts.setDescription("待审批、AI 需人工确认、超时预警等提醒");
        alerts.enableVibration(true);
        alerts.setVibrationPattern(new long[]{0, 250, 120, 250});
        alerts.enableLights(true);
        alerts.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
        manager.createNotificationChannel(alerts);
    }
}
