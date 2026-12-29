package com.amc.remotelink;

import android.content.Context;
import android.content.SharedPreferences;

/** 本地保存的服务器地址、配对令牌与设备信息。 */
public class Prefs {
    private static final String FILE = "amc_remote";
    private static final String DEFAULT_URL = "";

    private final SharedPreferences sp;

    public Prefs(Context context) {
        this.sp = context.getApplicationContext().getSharedPreferences(FILE, Context.MODE_PRIVATE);
    }

    public String getBaseUrl() {
        String value = sp.getString("base_url", DEFAULT_URL);
        return value == null || value.trim().isEmpty() ? DEFAULT_URL : value;
    }

    public void setBaseUrl(String value) {
        sp.edit().putString("base_url", value).apply();
    }

    public String getToken() {
        String value = sp.getString("token", "");
        return value == null ? "" : value;
    }

    public String getPhoneName() {
        return sp.getString("phone_name", "Android 手机");
    }

    public String getDeviceName() {
        return sp.getString("device_name", "电脑");
    }

    public boolean isPaired() {
        return !getToken().isEmpty();
    }

    public void savePair(String baseUrl, String token, String phoneName, String deviceName) {
        sp.edit()
                .putString("base_url", baseUrl)
                .putString("token", token)
                .putString("phone_name", phoneName)
                .putString("device_name", deviceName)
                .apply();
    }

    public void clearAuth() {
        sp.edit().remove("token").remove("phone_name").remove("device_name").apply();
    }

    public boolean notificationsAsked() {
        return sp.getBoolean("notifications_asked", false);
    }

    public void markNotificationsAsked() {
        sp.edit().putBoolean("notifications_asked", true).apply();
    }

    public boolean keepAliveAsked() {
        return sp.getBoolean("keep_alive_asked", false);
    }

    public void markKeepAliveAsked() {
        sp.edit().putBoolean("keep_alive_asked", true).apply();
    }
}
