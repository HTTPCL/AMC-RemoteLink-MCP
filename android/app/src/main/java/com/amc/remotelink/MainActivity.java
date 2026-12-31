package com.amc.remotelink;

import android.Manifest;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.graphics.Typeface;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.text.TextUtils;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.LayoutInflater;
import android.view.MenuItem;
import android.view.View;
import android.view.ViewGroup;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.TextView;

import androidx.annotation.NonNull;
import androidx.appcompat.app.AppCompatActivity;
import androidx.recyclerview.widget.LinearLayoutManager;
import androidx.recyclerview.widget.RecyclerView;

import com.google.android.material.appbar.MaterialToolbar;
import com.google.android.material.bottomnavigation.BottomNavigationView;
import com.google.android.material.card.MaterialCardView;
import com.google.android.material.dialog.MaterialAlertDialogBuilder;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/** 主界面：待审批 / 历史 / 设置 三个标签页，实时通过 SSE 刷新。 */
public class MainActivity extends AppCompatActivity implements SseManager.Listener {
    private static final int REQ_NOTIFICATIONS = 1001;
    /** 同一次进程内只弹一次「通知权限未开启」引导，避免每次回到前台都打扰。 */
    private static boolean notificationDialogShown = false;

    private App app;
    private Prefs prefs;
    private ApiClient api;
    private ExecutorService io;
    private Handler main;
    private boolean destroyed;
    private boolean loading;
    private boolean reloadQueued;
    private boolean manualRefresh;
    private boolean reloadScheduled;

    private MaterialToolbar toolbar;
    private BottomNavigationView bottomNav;
    private View pagePending;
    private View pageHistory;
    private View pageSettings;
    private RecyclerView listPending;
    private RecyclerView listHistory;
    private TextView emptyPending;
    private TextView emptyHistory;
    private LinearLayout settingsContainer;

    private ApprovalAdapter pendingAdapter;
    private ApprovalAdapter historyAdapter;
    private final List<JSONObject> pendingItems = new ArrayList<>();
    private final List<JSONObject> historyItems = new ArrayList<>();
    private JSONObject meJson;
    private String stateError;

    private final Runnable reloadRunnable = new Runnable() {
        @Override
        public void run() {
            reloadScheduled = false;
            loadAll(false);
        }
    };

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        if (!App.get().prefs().isPaired()) {
            goPair();
            return;
        }
        app = App.get();
        prefs = app.prefs();
        api = app.api();
        io = Executors.newSingleThreadExecutor();
        main = new Handler(Looper.getMainLooper());
        setContentView(R.layout.activity_main);
        Ui.applyInsets(this);
        toolbar = findViewById(R.id.toolbar);
        bottomNav = findViewById(R.id.bottomNav);
        pagePending = findViewById(R.id.pagePending);
        pageHistory = findViewById(R.id.pageHistory);
        pageSettings = findViewById(R.id.pageSettings);
        listPending = findViewById(R.id.listPending);
        listHistory = findViewById(R.id.listHistory);
        emptyPending = findViewById(R.id.emptyPending);
        emptyHistory = findViewById(R.id.emptyHistory);
        settingsContainer = findViewById(R.id.settingsContainer);

        pendingAdapter = new ApprovalAdapter(item -> openDetail(item.optString("id", "")));
        historyAdapter = new ApprovalAdapter(item -> openDetail(item.optString("id", "")));
        listPending.setLayoutManager(new LinearLayoutManager(this));
        listPending.setAdapter(pendingAdapter);
        listHistory.setLayoutManager(new LinearLayoutManager(this));
        listHistory.setAdapter(historyAdapter);

        toolbar.setOnMenuItemClickListener((MenuItem item) -> {
            if (item.getItemId() == R.id.action_refresh) {
                manualRefresh = true;
                loadAll(false);
                return true;
            }
            return false;
        });
        bottomNav.setOnItemSelectedListener(item -> {
            int id = item.getItemId();
            if (id == R.id.nav_history) {
                selectTab(1);
            } else if (id == R.id.nav_settings) {
                selectTab(2);
            } else {
                selectTab(0);
            }
            return true;
        });
        bottomNav.setSelectedItemId(R.id.nav_pending);
        selectTab(0);
        handleOpenIntent(getIntent());
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        handleOpenIntent(intent);
    }

    private void handleOpenIntent(Intent intent) {
        if (intent == null) {
            return;
        }
        String openId = intent.getStringExtra("open_id");
        if (openId != null && !openId.isEmpty()) {
            intent.removeExtra("open_id");
            openDetail(openId);
        }
    }

    private void openDetail(String id) {
        if (id == null || id.isEmpty()) {
            return;
        }
        Intent intent = new Intent(this, DetailActivity.class);
        intent.putExtra("id", id);
        startActivity(intent);
    }

    @Override
    protected void onStart() {
        super.onStart();
        if (!prefs.isPaired()) {
            goPair();
            return;
        }
        app.sse().addListener(this);
        app.sse().start();
        startAlertService();
        maybeRequestNotificationPermission();
        if (Build.VERSION.SDK_INT < 33
                || checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED) {
            maybeShowKeepAliveDialog();
        }
        loadAll(false);
    }

    private void maybeShowKeepAliveDialog() {
        if (prefs == null || prefs.keepAliveAsked()) {
            return;
        }
        prefs.markKeepAliveAsked();
        if (KeepAliveHelper.isIgnoringBatteryOptimizations(this)) {
            return;
        }
        if (!isFinishing()) {
            KeepAliveHelper.showDialog(this);
        }
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, @NonNull String[] permissions, @NonNull int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode != REQ_NOTIFICATIONS) {
            return;
        }
        boolean granted = grantResults.length > 0 && grantResults[0] == PackageManager.PERMISSION_GRANTED;
        if (!granted && app != null && !isFinishing()) {
            new MaterialAlertDialogBuilder(this)
                    .setTitle("通知权限未开启")
                    .setMessage("没有通知权限，待审批提醒无法弹出。请在通知设置中允许 AMC Remote 的通知。")
                    .setNegativeButton("取消", null)
                    .setPositiveButton("去开启", (dialog, which) -> KeepAliveHelper.openNotificationSettings(this))
                    .show();
        }
        maybeShowKeepAliveDialog();
    }

    @Override
    protected void onStop() {
        super.onStop();
        if (app != null) {
            app.sse().removeListener(this);
        }
    }

    @Override
    protected void onDestroy() {
        destroyed = true;
        if (main != null) {
            main.removeCallbacksAndMessages(null);
        }
        if (io != null) {
            io.shutdownNow();
        }
        super.onDestroy();
    }

    private void maybeRequestNotificationPermission() {
        if (Build.VERSION.SDK_INT < 33
                || checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED) {
            return;
        }
        if (!prefs.notificationsAsked()) {
            prefs.markNotificationsAsked();
            requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, REQ_NOTIFICATIONS);
            return;
        }
        // 之前询问过但仍未授权（被拒绝或关闭）：给一次明确的开启引导，不能静默失效。
        if (!notificationDialogShown && !isFinishing()) {
            notificationDialogShown = true;
            new MaterialAlertDialogBuilder(this)
                    .setTitle("通知权限未开启")
                    .setMessage("没有通知权限，待审批提醒不会弹出。请在系统设置中允许 AMC RemoteLink 发送通知。")
                    .setNegativeButton("稍后", null)
                    .setPositiveButton("去开启", (dialog, which) -> KeepAliveHelper.openNotificationSettings(this))
                    .show();
        }
    }

    private void startAlertService() {
        AlertService.start(this);
        KeepAliveScheduler.schedule(this);
    }

    private void selectTab(int index) {
        pagePending.setVisibility(index == 0 ? View.VISIBLE : View.GONE);
        pageHistory.setVisibility(index == 1 ? View.VISIBLE : View.GONE);
        pageSettings.setVisibility(index == 2 ? View.VISIBLE : View.GONE);
    }

    private void loadAll(boolean quiet) {
        if (loading) {
            reloadQueued = true;
            return;
        }
        loading = true;
        io.execute(() -> {
            JSONObject me = null;
            String meError = null;
            JSONObject state = null;
            String stateErr = null;
            JSONArray schema = app.getSchemaCache();
            try {
                me = api.me();
            } catch (ApiException error) {
                if (error.status == 401) {
                    main.post(this::handleAuthInvalid);
                    loading = false;
                    return;
                }
                meError = error.getMessage();
            } catch (Exception error) {
                meError = ApiClient.describeError(error);
            }
            try {
                state = api.get("/api/state");
            } catch (ApiException error) {
                if (error.status == 401) {
                    main.post(this::handleAuthInvalid);
                    loading = false;
                    return;
                }
                stateErr = error.getMessage();
            } catch (Exception error) {
                stateErr = ApiClient.describeError(error);
            }
            if (schema == null) {
                try {
                    JSONObject schemaJson = api.get("/api/settings/schema");
                    JSONArray groups = schemaJson.optJSONArray("groups");
                    if (groups != null) {
                        app.setSchemaCache(groups);
                        schema = groups;
                    }
                } catch (Exception ignored) {
                }
            }
            final JSONObject finalMe = me;
            final String finalMeError = meError;
            final JSONObject finalState = state;
            final String finalStateError = stateErr;
            final JSONArray finalSchema = schema;
            main.post(() -> applyLoaded(finalMe, finalMeError, finalState, finalStateError, finalSchema));
        });
    }

    private void applyLoaded(
            JSONObject me,
            String meError,
            JSONObject state,
            String stateErr,
            JSONArray schema) {
        loading = false;
        if (destroyed) {
            return;
        }
        if (me != null) {
            meJson = me;
        }
        stateError = stateErr;
        if (state != null) {
            pendingItems.clear();
            JSONArray pending = state.optJSONArray("pending");
            if (pending != null) {
                for (int i = 0; i < pending.length(); i++) {
                    JSONObject item = pending.optJSONObject(i);
                    if (item != null) {
                        pendingItems.add(item);
                    }
                }
            }
            historyItems.clear();
            JSONArray history = state.optJSONArray("history");
            if (history != null) {
                for (int i = 0; i < history.length(); i++) {
                    JSONObject item = history.optJSONObject(i);
                    if (item != null) {
                        historyItems.add(item);
                    }
                }
            }
            pendingAdapter.submit(pendingItems);
            historyAdapter.submit(historyItems);
            emptyPending.setVisibility(pendingItems.isEmpty() ? View.VISIBLE : View.GONE);
            emptyHistory.setVisibility(historyItems.isEmpty() ? View.VISIBLE : View.GONE);
        }
        if (schema != null) {
            renderSettingsMenu(schema);
        }
        updateSubtitle();
        if (manualRefresh) {
            manualRefresh = false;
            if (stateErr != null) {
                Ui.toast(this, stateErr);
            } else if (meError != null) {
                Ui.toast(this, meError);
            } else {
                Ui.toast(this, "已刷新");
            }
        }
        if (reloadQueued) {
            reloadQueued = false;
            scheduleReload(300);
        }
    }

    private void updateSubtitle() {
        boolean online = false;
        if (meJson != null) {
            JSONObject device = meJson.optJSONObject("device");
            online = device != null && device.optBoolean("online", false);
        }
        StringBuilder text = new StringBuilder();
        if (!app.sse().isConnected()) {
            text.append("实时连接重连中 · ");
        }
        if (stateError != null) {
            text.append("电脑离线或无法连接");
        } else {
            text.append(online ? "电脑在线" : "电脑离线");
            text.append(" · 待审批 ").append(pendingItems.size()).append(" 条");
        }
        toolbar.setSubtitle(text.toString());
    }

    private void scheduleReload(long delayMs) {
        if (destroyed || main == null) {
            return;
        }
        if (reloadScheduled) {
            return;
        }
        reloadScheduled = true;
        main.postDelayed(reloadRunnable, delayMs);
    }

    @Override
    public void onEvent(String event, String data) {
        if ("__auth_invalid__".equals(event)) {
            main.post(this::handleAuthInvalid);
            return;
        }
        if ("approval-created".equals(event)
                || "approval-attention".equals(event)
                || "approval-warn".equals(event)
                || "approval-resolved".equals(event)
                || "settings-changed".equals(event)
                || "device-status".equals(event)
                || "hello".equals(event)) {
            scheduleReload(150);
        }
    }

    @Override
    public void onConnection(boolean connected, String detail) {
        if (destroyed) {
            return;
        }
        updateSubtitle();
        if (connected) {
            scheduleReload(150);
        }
    }

    private void handleAuthInvalid() {
        if (destroyed) {
            return;
        }
        app.logoutLocal();
        Ui.toast(this, "配对已失效，请重新配对");
        goPair();
    }

    private void goPair() {
        Intent intent = new Intent(this, PairActivity.class);
        intent.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TASK);
        startActivity(intent);
        finish();
    }

    private void renderSettingsMenu(JSONArray groups) {
        settingsContainer.removeAllViews();
        if (meJson != null) {
            JSONObject device = meJson.optJSONObject("device");
            JSONObject phone = meJson.optJSONObject("phone");
            String deviceName = device != null ? device.optString("name", prefs.getDeviceName()) : prefs.getDeviceName();
            String phoneName = phone != null ? phone.optString("name", prefs.getPhoneName()) : prefs.getPhoneName();
            String onlineText = device != null && device.optBoolean("online", false) ? "在线" : "离线";
            MaterialCardView card = new MaterialCardView(this);
            card.setCardBackgroundColor(Color.parseColor("#131A23"));
            card.setRadius(Ui.dp(this, 14));
            card.setStrokeColor(Color.parseColor("#263244"));
            card.setStrokeWidth(Ui.dp(this, 1));
            card.setCardElevation(0f);
            TextView info = new TextView(this);
            int pad = Ui.dp(this, 14);
            info.setPadding(pad, pad, pad, pad);
            info.setTextColor(Ui.COLOR_TEXT);
            info.setTextSize(13);
            info.setLineSpacing(Ui.dp(this, 3), 1f);
            String stateText = stateError == null ? onlineText : "离线或无法连接";
            info.setText("中继网关：" + prefs.getBaseUrl()
                    + "\n已配对手机：" + phoneName
                    + "\n电脑：" + deviceName + " · " + stateText);
            card.addView(info);
            settingsContainer.addView(card);
        }

        addSectionTitle("电脑端设置（修改后即时生效）");
        if (groups != null) {
            for (int i = 0; i < groups.length(); i++) {
                JSONObject group = groups.optJSONObject(i);
                if (group == null) {
                    continue;
                }
                final String groupId = group.optString("id", "");
                String title = group.optString("title", groupId);
                String description = group.optString("description", "");
                if (description.isEmpty()) {
                    JSONArray fields = group.optJSONArray("fields");
                    description = "共 " + (fields == null ? 0 : fields.length()) + " 项设置";
                }
                addMenuRow(title, description, view -> {
                    if ("aiReview".equals(groupId)) {
                        startActivity(new Intent(this, AiReviewActivity.class));
                    } else {
                        Intent intent = new Intent(this, SettingsGroupActivity.class);
                        intent.putExtra("group_id", groupId);
                        startActivity(intent);
                    }
                });
            }
        }
        addSectionTitle("策略与工具");
        addMenuRow("策略预设", "保存 / 应用 / 设为默认 / 删除策略预设", view ->
                startActivity(new Intent(this, PresetsActivity.class)));
        addMenuRow("工具", "连接信息、轮换访问密钥、停止 daemon、退出配对", view ->
                startActivity(new Intent(this, ToolsActivity.class)));
    }

    private void addSectionTitle(String text) {
        TextView title = new TextView(this);
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        lp.topMargin = Ui.dp(this, 18);
        lp.bottomMargin = Ui.dp(this, 6);
        lp.leftMargin = Ui.dp(this, 4);
        title.setLayoutParams(lp);
        title.setText(text);
        title.setTextColor(Ui.COLOR_ACCENT);
        title.setTextSize(12.5f);
        title.setTypeface(Typeface.DEFAULT_BOLD);
        settingsContainer.addView(title);
    }

    private void addMenuRow(String title, String subtitle, View.OnClickListener click) {
        LinearLayout row = new LinearLayout(this);
        row.setOrientation(LinearLayout.HORIZONTAL);
        row.setGravity(Gravity.CENTER_VERTICAL);
        row.setPadding(Ui.dp(this, 16), Ui.dp(this, 14), Ui.dp(this, 10), Ui.dp(this, 14));
        TypedValue ripple = new TypedValue();
        getTheme().resolveAttribute(android.R.attr.selectableItemBackground, ripple, true);
        row.setBackgroundResource(ripple.resourceId);
        row.setClickable(true);
        row.setOnClickListener(click);

        LinearLayout texts = new LinearLayout(this);
        texts.setOrientation(LinearLayout.VERTICAL);
        TextView tvTitle = new TextView(this);
        tvTitle.setText(title);
        tvTitle.setTextColor(Ui.COLOR_TEXT);
        tvTitle.setTextSize(15);
        tvTitle.setTypeface(Typeface.DEFAULT_BOLD);
        texts.addView(tvTitle);
        if (subtitle != null && !subtitle.isEmpty()) {
            TextView tvSub = new TextView(this);
            tvSub.setText(subtitle);
            tvSub.setTextColor(Ui.COLOR_MUTED);
            tvSub.setTextSize(12);
            tvSub.setMaxLines(2);
            tvSub.setEllipsize(TextUtils.TruncateAt.END);
            tvSub.setPadding(0, Ui.dp(this, 4), 0, 0);
            texts.addView(tvSub);
        }
        row.addView(texts, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        ImageView chevron = new ImageView(this);
        chevron.setImageResource(R.drawable.ic_chevron_right);
        row.addView(chevron, new LinearLayout.LayoutParams(Ui.dp(this, 22), Ui.dp(this, 22)));
        settingsContainer.addView(row);

        View divider = new View(this);
        divider.setLayoutParams(new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, Math.max(1, Ui.dp(this, 0.7f))));
        divider.setBackgroundColor(Color.parseColor("#263244"));
        settingsContainer.addView(divider);
    }
}
