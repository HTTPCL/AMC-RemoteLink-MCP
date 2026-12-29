package com.amc.remotelink;

import android.app.Activity;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.os.PowerManager;
import android.provider.Settings;

import androidx.core.app.NotificationManagerCompat;

import com.google.android.material.dialog.MaterialAlertDialogBuilder;

/** 后台实时提醒辅助：电池优化白名单、通知权限与各厂商自启动设置入口。 */
public class KeepAliveHelper {
    private KeepAliveHelper() {
    }

    public static boolean isIgnoringBatteryOptimizations(Context context) {
        if (Build.VERSION.SDK_INT < 23) {
            return true;
        }
        try {
            PowerManager pm = (PowerManager) context.getSystemService(Context.POWER_SERVICE);
            return pm != null && pm.isIgnoringBatteryOptimizations(context.getPackageName());
        } catch (Exception ignored) {
            return false;
        }
    }

    public static boolean notificationsEnabled(Context context) {
        try {
            return NotificationManagerCompat.from(context).areNotificationsEnabled();
        } catch (Exception ignored) {
            return false;
        }
    }

    public static boolean isXiaomi() {
        String brand = String.valueOf(Build.MANUFACTURER).toLowerCase();
        String brand2 = String.valueOf(Build.BRAND).toLowerCase();
        return brand.contains("xiaomi") || brand.contains("redmi") || brand.contains("poco")
                || brand2.contains("xiaomi") || brand2.contains("redmi") || brand2.contains("poco")
                || !String.valueOf(System.getProperty("ro.miui.ui.version.name", "")).isEmpty();
    }

    public static boolean isHuawei() {
        String brand = String.valueOf(Build.MANUFACTURER).toLowerCase();
        return brand.contains("huawei") || brand.contains("honor");
    }

    public static boolean isVivo() {
        return String.valueOf(Build.MANUFACTURER).toLowerCase().contains("vivo");
    }

    public static boolean isOppo() {
        String brand = String.valueOf(Build.MANUFACTURER).toLowerCase();
        return brand.contains("oppo") || brand.contains("oneplus") || brand.contains("realme");
    }

    /** 跳到系统“忽略电池优化”授权框，失败则退回应用详情。 */
    public static void openBatterySettings(Activity activity) {
        if (Build.VERSION.SDK_INT >= 23) {
            if (isXiaomi()) {
                try {
                    Intent intent = new Intent();
                    intent.setComponent(new ComponentName("com.miui.powerkeeper",
                            "com.miui.powerkeeper.ui.HiddenAppsConfigActivity"));
                    intent.putExtra("package_name", activity.getPackageName());
                    intent.putExtra("package_label", "AMC Remote");
                    activity.startActivity(intent);
                    return;
                } catch (Exception ignored) {
                    // 新版 HyperOS 可能没有该页面，退回系统电池优化请求
                }
            }
            try {
                Intent intent = new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS,
                        Uri.parse("package:" + activity.getPackageName()));
                activity.startActivity(intent);
                return;
            } catch (Exception ignored) {
            }
        }
        openAppDetails(activity);
    }

    public static void openAppDetails(Activity activity) {
        try {
            Intent intent = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                    Uri.parse("package:" + activity.getPackageName()));
            activity.startActivity(intent);
        } catch (Exception ignored) {
        }
    }

    public static void openAutoStartSettings(Activity activity) {
        if (isXiaomi()) {
            try {
                Intent intent = new Intent();
                intent.setComponent(new ComponentName("com.miui.securitycenter",
                        "com.miui.permcenter.autostart.AutoStartManagementActivity"));
                activity.startActivity(intent);
                return;
            } catch (Exception ignored) {
            }
        } else if (isHuawei()) {
            try {
                Intent intent = new Intent();
                intent.setComponent(new ComponentName("com.huawei.systemmanager",
                        "com.huawei.systemmanager.startupmgr.ui.StartupNormalAppListActivity"));
                activity.startActivity(intent);
                return;
            } catch (Exception ignored) {
            }
        } else if (isVivo()) {
            try {
                Intent intent = new Intent();
                intent.setComponent(new ComponentName("com.iqoo.secure",
                        "com.iqoo.secure.ui.phoneoptimize.AddWhiteListActivity"));
                activity.startActivity(intent);
                return;
            } catch (Exception ignored) {
            }
        } else if (isOppo()) {
            try {
                Intent intent = new Intent();
                intent.setComponent(new ComponentName("com.coloros.safecenter",
                        "com.coloros.safecenter.permission.startup.StartupAppListActivity"));
                activity.startActivity(intent);
                return;
            } catch (Exception ignored) {
            }
        }
        openAppDetails(activity);
    }

    public static void openNotificationSettings(Activity activity) {
        try {
            Intent intent = new Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS);
            intent.putExtra(Settings.EXTRA_APP_PACKAGE, activity.getPackageName());
            activity.startActivity(intent);
        } catch (Exception ignored) {
            openAppDetails(activity);
        }
    }

    private static String vendorTips() {
        if (isXiaomi()) {
            return "小米 / Redmi（MIUI / HyperOS）请务必完成：\n"
                    + "1. 应用设置 → 自启动：开启\n"
                    + "2. 省电策略：选择「无限制」\n"
                    + "3. 多任务界面长按或下拉锁定本应用\n"
                    + "4. 允许通知，并开启「悬浮通知」";
        }
        if (isHuawei()) {
            return "华为 / 荣耀请在「应用启动管理」中关闭自动管理，允许自启动、关联启动和后台活动，并将电池优化设为「不允许」。";
        }
        if (isVivo() || isOppo()) {
            return "请在「自启动 / 后台运行」管理中允许本应用，并在电池设置中允许后台高耗电 / 忽略电池优化。";
        }
        return "请在系统设置中允许本应用自启动并关闭电池优化限制，保持「AMC RemoteLink」常驻通知不被清理。";
    }

    public static void showDialog(Activity activity) {
        boolean ignoring = isIgnoringBatteryOptimizations(activity);
        boolean notifyOn = notificationsEnabled(activity);
        StringBuilder message = new StringBuilder();
        message.append("后台实时提醒需要以下条件：\n");
        message.append("• 通知权限：").append(notifyOn ? "已开启" : "未开启（无法弹出提醒）").append("\n");
        message.append("• 电池优化：").append(ignoring ? "已允许后台运行" : "受系统限制（可能延迟提醒）").append("\n\n");
        message.append(vendorTips());
        MaterialAlertDialogBuilder builder = new MaterialAlertDialogBuilder(activity)
                .setTitle("后台实时提醒设置")
                .setMessage(message.toString())
                .setNeutralButton("关闭", null);
        boolean vendor = isXiaomi() || isHuawei() || isVivo() || isOppo();
        builder.setNegativeButton(vendor ? "自启动设置" : "应用设置",
                (dialog, which) -> {
                    if (vendor) {
                        openAutoStartSettings(activity);
                    } else {
                        openAppDetails(activity);
                    }
                });
        if (!notifyOn) {
            builder.setPositiveButton("开启通知", (dialog, which) -> openNotificationSettings(activity));
        } else if (vendor) {
            builder.setPositiveButton("省电策略", (dialog, which) -> openBatterySettings(activity));
        } else {
            builder.setPositiveButton("忽略电池优化", (dialog, which) -> openBatterySettings(activity));
        }
        builder.show();
    }
}
