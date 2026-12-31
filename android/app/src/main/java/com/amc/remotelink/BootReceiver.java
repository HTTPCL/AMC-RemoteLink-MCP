package com.amc.remotelink;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/** 开机或应用更新后自动恢复提醒服务（仅已配对时生效）。 */
public class BootReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context context, Intent intent) {
        App app = App.get();
        if (app == null || !app.prefs().isPaired()) {
            return;
        }
        AlertService.start(context);
        KeepAliveScheduler.schedule(context);
    }
}
