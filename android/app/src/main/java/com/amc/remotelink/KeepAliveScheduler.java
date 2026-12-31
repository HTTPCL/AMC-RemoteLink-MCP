package com.amc.remotelink;

import android.app.AlarmManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;

/** 保活看门狗：定时检查提醒服务，并在任务被划掉后尽快拉起。 */
public final class KeepAliveScheduler {
    private static final long WATCHDOG_INTERVAL_MS = 15 * 60 * 1000L;
    private static final int REQ_WATCHDOG = 2001;
    private static final int REQ_RESTART = 2002;

    private KeepAliveScheduler() {
    }

    /** 每 15 分钟检查一次（非精确闹钟，不需要额外权限）。 */
    public static void schedule(Context context) {
        try {
            AlarmManager am = (AlarmManager) context.getSystemService(Context.ALARM_SERVICE);
            if (am == null) {
                return;
            }
            am.setInexactRepeating(
                    AlarmManager.RTC_WAKEUP,
                    System.currentTimeMillis() + WATCHDOG_INTERVAL_MS,
                    WATCHDOG_INTERVAL_MS,
                    broadcast(context, REQ_WATCHDOG, KeepAliveReceiver.ACTION_WATCHDOG));
        } catch (Exception ignored) {
        }
    }

    /** 应用任务被划掉后 1.5 秒尝试重新拉起服务。 */
    public static void scheduleRestartSoon(Context context) {
        try {
            AlarmManager am = (AlarmManager) context.getSystemService(Context.ALARM_SERVICE);
            if (am == null) {
                return;
            }
            am.set(
                    AlarmManager.RTC_WAKEUP,
                    System.currentTimeMillis() + 1500,
                    broadcast(context, REQ_RESTART, KeepAliveReceiver.ACTION_RESTART));
        } catch (Exception ignored) {
        }
    }

    public static void cancel(Context context) {
        try {
            AlarmManager am = (AlarmManager) context.getSystemService(Context.ALARM_SERVICE);
            if (am == null) {
                return;
            }
            am.cancel(broadcast(context, REQ_WATCHDOG, KeepAliveReceiver.ACTION_WATCHDOG));
            am.cancel(broadcast(context, REQ_RESTART, KeepAliveReceiver.ACTION_RESTART));
        } catch (Exception ignored) {
        }
    }

    private static PendingIntent broadcast(Context context, int requestCode, String action) {
        Intent intent = new Intent(context, KeepAliveReceiver.class);
        intent.setAction(action);
        return PendingIntent.getBroadcast(
                context,
                requestCode,
                intent,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
    }
}
