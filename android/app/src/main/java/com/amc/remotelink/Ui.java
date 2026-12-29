package com.amc.remotelink;

import android.app.Activity;
import android.content.Context;
import android.graphics.Color;
import android.graphics.drawable.GradientDrawable;
import android.view.View;
import android.widget.TextView;
import android.widget.Toast;

import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowInsetsCompat;

import org.json.JSONObject;

import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.Locale;

/** 通用 UI 与审批条目格式化工具（与桌面审批台 view.js 的展示规则保持一致）。 */
public final class Ui {
    public static final int COLOR_ACCENT = Color.rgb(139, 92, 246);
    public static final int COLOR_OK = Color.rgb(61, 220, 132);
    public static final int COLOR_DANGER = Color.rgb(255, 92, 108);
    public static final int COLOR_WARN = Color.rgb(255, 181, 69);
    public static final int COLOR_MUTED = Color.rgb(139, 152, 165);
    public static final int COLOR_GREEN = Color.rgb(16, 185, 129);
    public static final int COLOR_TEXT = Color.rgb(230, 237, 243);

    private Ui() {
    }

    public static int dp(Context context, float value) {
        return Math.round(value * context.getResources().getDisplayMetrics().density);
    }

    /** targetSdk 35+ 强制 edge-to-edge，这里统一给内容根视图加上系统栏与输入法内边距。 */
    public static void applyInsets(Activity activity) {
        View root = activity.findViewById(android.R.id.content);
        ViewCompat.setOnApplyWindowInsetsListener(root, (view, insets) -> {
            Insets bars = insets.getInsets(WindowInsetsCompat.Type.systemBars());
            Insets ime = insets.getInsets(WindowInsetsCompat.Type.ime());
            view.setPadding(0, bars.top, 0, Math.max(bars.bottom, ime.bottom));
            return insets;
        });
        ViewCompat.requestApplyInsets(root);
    }

    public static int withAlpha(int color, float alpha) {
        int a = Math.round(255 * Math.max(0f, Math.min(1f, alpha)));
        return Color.argb(a, Color.red(color), Color.green(color), Color.blue(color));
    }

    public static String shortId(String id) {
        if (id == null) {
            return "";
        }
        return id.length() > 8 ? id.substring(0, 8) : id;
    }

    public static String resultLabel(String status) {
        String value = status == null ? "" : status;
        switch (value) {
            case "pending":
                return "待审批";
            case "approved":
                return "用户同意";
            case "denied":
                return "用户拒绝";
            case "ai_approved":
                return "AI 审核通过";
            case "timeout_auto_allow":
                return "超时自动同意";
            case "timeout_auto_deny":
                return "超时自动拒绝";
            case "not_processed":
                return "未在等待窗口内处理";
            case "late_approved":
            case "late_denied":
                return "迟到决定";
            default:
                return value.isEmpty() ? "—" : value;
        }
    }

    public static int statusColor(String status) {
        String value = status == null ? "" : status;
        switch (value) {
            case "pending":
                return COLOR_ACCENT;
            case "approved":
            case "ai_approved":
            case "timeout_auto_allow":
                return COLOR_OK;
            case "denied":
            case "timeout_auto_deny":
                return COLOR_DANGER;
            default:
                return COLOR_MUTED;
        }
    }

    public static void styleBadge(TextView view, String status) {
        int color = statusColor(status);
        view.setText(resultLabel(status));
        GradientDrawable bg = new GradientDrawable();
        bg.setCornerRadius(dp(view.getContext(), 20));
        bg.setColor(withAlpha(color, 0.18f));
        view.setBackground(bg);
        view.setTextColor(color);
        int padH = dp(view.getContext(), 9);
        int padV = dp(view.getContext(), 4);
        view.setPadding(padH, padV, padH, padV);
    }

    public static String sourceLabel(String kind) {
        String value = kind == null ? "" : kind;
        switch (value) {
            case "exec":
            case "exec_batch":
            case "read":
            case "write":
            case "upload":
            case "download":
                return "远程执行";
            case "browser":
                return "浏览器";
            case "agent":
                return "子代理";
            case "bridge":
                return "文件桥";
            default:
                return "未知";
        }
    }

    public static String executionStatusLabel(String status) {
        String value = status == null ? "" : status;
        switch (value) {
            case "not_started":
                return "未开始";
            case "running":
                return "执行中";
            case "succeeded":
                return "成功";
            case "failed":
                return "失败";
            case "skipped":
                return "已跳过";
            default:
                return value.isEmpty() ? "—" : value;
        }
    }

    public static String formatTime(long ms) {
        if (ms <= 0) {
            return "—";
        }
        SimpleDateFormat format = new SimpleDateFormat("yyyy/M/d HH:mm:ss", Locale.CHINA);
        return format.format(new Date(ms));
    }

    public static String formatAiDuration(Object durationMs) {
        if (!(durationMs instanceof Number)) {
            return "";
        }
        double ms = ((Number) durationMs).doubleValue();
        if (ms < 0 || Double.isNaN(ms) || Double.isInfinite(ms)) {
            return "";
        }
        if (ms < 1000) {
            return Math.round(ms) + " 毫秒";
        }
        return String.format(Locale.CHINA, "%.1f 秒", ms / 1000.0);
    }

    public static String aiReviewSummary(JSONObject ai) {
        if (ai == null) {
            return "";
        }
        String status = ai.optString("status", "");
        String risk = ai.optString("risk", "");
        String riskText = risk.isEmpty() ? "" : "风险 " + risk.toUpperCase(Locale.ROOT);
        String duration = formatAiDuration(ai.has("durationMs") && !ai.isNull("durationMs") ? ai.opt("durationMs") : null);
        String meta = riskText;
        if (!duration.isEmpty()) {
            meta = meta.isEmpty() ? "耗时 " + duration : meta + "，耗时 " + duration;
        }
        String metaText = meta.isEmpty() ? "" : "（" + meta + "）";
        String durationText = duration.isEmpty() ? "" : "（耗时 " + duration + "）";
        String reason = ai.optString("reason", "");
        String reasonText = reason.isEmpty() ? "" : "：" + reason;
        switch (status) {
            case "reviewing":
                return "AI 审核中…";
            case "allowed":
                return "AI 已放行" + metaText + reasonText;
            case "flagged":
                return "AI 认为需人工确认" + metaText + reasonText;
            case "error":
                String error = ai.optString("error", "");
                return "AI 审核失败" + durationText + "，需人工确认：" + (error.isEmpty() ? "未知错误" : error);
            case "skipped":
                return "AI 审核未完成" + durationText + reasonText;
            default:
                return status;
        }
    }

    public static void toast(Context context, String message) {
        if (context != null && message != null && !message.isEmpty()) {
            Toast.makeText(context, message, Toast.LENGTH_LONG).show();
        }
    }
}
