package com.amc.remotelink;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/** 接收看门狗 / 重启闹钟：提醒服务不在运行时重新拉起。 */
public class KeepAliveReceiver extends BroadcastReceiver {
    public static final String ACTION_WATCHDOG = "com.amc.remotelink.action.WATCHDOG";
    public static final String ACTION_RESTART = "com.amc.remotelink.action.RESTART";

    @Override
    public void onReceive(Context context, Intent intent) {
        App app = App.get();
        if (app == null || !app.prefs().isPaired()) {
            return;
        }
        // 无论服务是否存活都再拉一次：服务存活时会走 onStartCommand 让 SSE 自愈。
        AlertService.start(context);
        KeepAliveScheduler.schedule(context);
    }
}
