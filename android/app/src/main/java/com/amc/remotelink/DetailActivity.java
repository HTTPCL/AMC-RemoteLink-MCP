package com.amc.remotelink;

import android.content.Intent;
import android.graphics.Color;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.text.InputType;
import android.text.TextUtils;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowManager;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.TextView;

import androidx.appcompat.app.AppCompatActivity;

import com.google.android.material.appbar.MaterialToolbar;
import com.google.android.material.button.MaterialButton;
import com.google.android.material.dialog.MaterialAlertDialogBuilder;

import org.json.JSONArray;
import org.json.JSONObject;

import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/** 审批详情：查看明细/输出/AI 审核，并对 pending 条目执行允许、拒绝、延长。 */
public class DetailActivity extends AppCompatActivity {
    private String itemId;
    private App app;
    private Prefs prefs;
    private ApiClient api;
    private ExecutorService io;
    private Handler main;
    private boolean destroyed;
    private boolean busy;
    private JSONObject item;
    private int extendMax = 3;
    private int extendUsed = 0;

    private MaterialToolbar toolbar;
    private TextView tvTitle;
    private TextView tvStatus;
    private TextView tvId;
    private LinearLayout metaContainer;
    private LinearLayout linesContainer;
    private TextView tvOutput;
    private TextView tvError;
    private View actionBar;
    private MaterialButton btnAllow;
    private MaterialButton btnDeny;
    private MaterialButton btnExtend;

    private final SseManager.Listener sseListener = new SseManager.Listener() {
        @Override
        public void onEvent(String event, String data) {
            if ("approval-created".equals(event)
                    || "approval-attention".equals(event)
                    || "approval-warn".equals(event)
                    || "approval-resolved".equals(event)
                    || "settings-changed".equals(event)
                    || "__auth_invalid__".equals(event)) {
                if ("__auth_invalid__".equals(event)) {
                    main.post(DetailActivity.this::handleAuthInvalid);
                } else {
                    loadDetail();
                }
            }
        }

        @Override
        public void onConnection(boolean connected, String detail) {
        }
    };

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        itemId = getIntent().getStringExtra("id");
        if (itemId == null || itemId.isEmpty()) {
            finish();
            return;
        }
        app = App.get();
        prefs = app.prefs();
        api = app.api();
        io = Executors.newSingleThreadExecutor();
        main = new Handler(Looper.getMainLooper());
        setContentView(R.layout.activity_detail);
        Ui.applyInsets(this);
        toolbar = findViewById(R.id.toolbar);
        toolbar.setNavigationOnClickListener(view -> finish());
        tvTitle = findViewById(R.id.tvTitle);
        tvStatus = findViewById(R.id.tvStatus);
        tvId = findViewById(R.id.tvId);
        metaContainer = findViewById(R.id.metaContainer);
        linesContainer = findViewById(R.id.linesContainer);
        tvOutput = findViewById(R.id.tvOutput);
        tvError = findViewById(R.id.tvError);
        actionBar = findViewById(R.id.actionBar);
        btnAllow = findViewById(R.id.btnAllow);
        btnDeny = findViewById(R.id.btnDeny);
        btnExtend = findViewById(R.id.btnExtend);
        btnAllow.setOnClickListener(view -> confirmAllow());
        btnDeny.setOnClickListener(view -> promptDeny());
        btnExtend.setOnClickListener(view -> doExtend());
    }

    @Override
    protected void onStart() {
        super.onStart();
        app.sse().addListener(sseListener);
        app.sse().start();
        loadAll();
    }

    @Override
    protected void onStop() {
        super.onStop();
        if (app != null) {
            app.sse().removeListener(sseListener);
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

    private void loadAll() {
        io.execute(() -> {
            try {
                JSONObject settingsResponse = api.get("/api/settings");
                JSONObject settings = settingsResponse.optJSONObject("settings");
                JSONObject agent = settings == null ? null : settings.optJSONObject("agent");
                final int max = agent == null ? 3 : agent.optInt("extendMax", 3);
                main.post(() -> extendMax = Math.max(0, max));
            } catch (ApiException error) {
                if (error.status == 401) {
                    main.post(this::handleAuthInvalid);
                    return;
                }
            } catch (Exception ignored) {
            }
            loadDetailInternal();
        });
    }

    private void loadDetail() {
        io.execute(this::loadDetailInternal);
    }

    private void loadDetailInternal() {
        try {
            String encoded = URLEncoder.encode(itemId, StandardCharsets.UTF_8.name());
            JSONObject detail = api.get("/api/history/" + encoded);
            main.post(() -> {
                if (destroyed) {
                    return;
                }
                item = detail;
                render();
            });
        } catch (ApiException error) {
            if (error.status == 401) {
                main.post(this::handleAuthInvalid);
                return;
            }
            main.post(() -> showLoadError(error.getMessage()));
        } catch (Exception error) {
            main.post(() -> showLoadError("加载详情失败：" + ApiClient.describeError(error)));
        }
    }

    private void showLoadError(String message) {
        if (destroyed) {
            return;
        }
        setBusy(false);
        tvError.setVisibility(View.VISIBLE);
        tvError.setText(message);
        if (item == null) {
            tvOutput.setText("（无法加载该条目）");
            tvOutput.setTextColor(Ui.COLOR_MUTED);
            actionBar.setVisibility(View.GONE);
        }
    }

    private void render() {
        if (item == null) {
            return;
        }
        String status = item.optString("approvalStatus", "");
        tvTitle.setText(item.optString("title", "操作请求"));
        Ui.styleBadge(tvStatus, status);
        tvId.setText("条目 " + item.optString("id", itemId));

        JSONObject execution = item.optJSONObject("execution");
        String execStatus = item.optString("executionStatus", "");
        String execText = Ui.executionStatusLabel(execStatus);
        if (execution != null && execution.has("exitCode") && !execution.isNull("exitCode")) {
            execText += "（退出码 " + execution.optInt("exitCode") + "）";
        }

        metaContainer.removeAllViews();
        addMetaRow("条目", Ui.shortId(item.optString("id", itemId)));
        addMetaRow("Agent", item.optString("agent", "—"));
        addMetaRow("来源", Ui.sourceLabel(item.optString("kind", "")));
        addMetaRow("目标", item.optString("target", "—"));
        addMetaRow("创建", Ui.formatTime(item.optLong("createdAt", 0)));
        addMetaRow("执行", execText);

        linesContainer.removeAllViews();
        JSONArray lines = item.optJSONArray("lines");
        if (lines != null) {
            for (int i = 0; i < lines.length(); i++) {
                JSONObject line = lines.optJSONObject(i);
                if (line != null) {
                    addLineRow(line.optString("label", ""), line.optString("text", ""));
                }
            }
        }
        JSONObject ai = item.optJSONObject("aiReview");
        if (ai != null) {
            addLineRow("AI 审核", Ui.aiReviewSummary(ai));
        }
        if (linesContainer.getChildCount() == 0) {
            TextView empty = new TextView(this);
            empty.setText("（无明细）");
            empty.setTextColor(Ui.COLOR_MUTED);
            empty.setTextSize(13);
            linesContainer.addView(empty);
        }

        String output = null;
        if (execution != null && execution.has("output") && !execution.isNull("output")) {
            output = execution.optString("output", "");
        }
        if (output == null) {
            tvOutput.setText("（执行中/无输出）");
            tvOutput.setTextColor(Ui.COLOR_MUTED);
        } else if (output.isEmpty()) {
            tvOutput.setText("（无输出）");
            tvOutput.setTextColor(Ui.COLOR_MUTED);
        } else {
            tvOutput.setText(output);
            tvOutput.setTextColor(Color.parseColor("#C8D3DF"));
        }

        String error = execution != null && execution.has("error") && !execution.isNull("error")
                ? execution.optString("error", "") : "";
        if (error.isEmpty()) {
            tvError.setVisibility(View.GONE);
        } else {
            tvError.setVisibility(View.VISIBLE);
            tvError.setText(error);
        }

        boolean pending = "pending".equals(status);
        actionBar.setVisibility(pending ? View.VISIBLE : View.GONE);
        updateActionButtons();
    }

    private void updateActionButtons() {
        boolean extendDisabled = extendUsed >= extendMax;
        btnAllow.setEnabled(!busy);
        btnDeny.setEnabled(!busy);
        btnExtend.setEnabled(!busy && !extendDisabled);
        btnExtend.setText(extendDisabled ? "已达延长上限" : "再等一会儿");
    }

    private void setBusy(boolean value) {
        busy = value;
        updateActionButtons();
    }

    private void addMetaRow(String label, String value) {
        LinearLayout row = new LinearLayout(this);
        row.setOrientation(LinearLayout.HORIZONTAL);
        row.setPadding(0, Ui.dp(this, 4), 0, Ui.dp(this, 4));
        TextView tvLabel = new TextView(this);
        tvLabel.setText(label);
        tvLabel.setTextColor(Ui.COLOR_MUTED);
        tvLabel.setTextSize(12.5f);
        LinearLayout.LayoutParams labelLp = new LinearLayout.LayoutParams(Ui.dp(this, 58), ViewGroup.LayoutParams.WRAP_CONTENT);
        row.addView(tvLabel, labelLp);
        TextView tvValue = new TextView(this);
        tvValue.setText(value == null || value.isEmpty() ? "—" : value);
        tvValue.setTextColor(Ui.COLOR_TEXT);
        tvValue.setTextSize(13);
        tvValue.setTextIsSelectable(true);
        row.addView(tvValue, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        metaContainer.addView(row);
    }

    private void addLineRow(String label, String text) {
        LinearLayout block = new LinearLayout(this);
        block.setOrientation(LinearLayout.VERTICAL);
        block.setPadding(0, Ui.dp(this, 7), 0, Ui.dp(this, 7));
        TextView tvLabel = new TextView(this);
        tvLabel.setText(label == null ? "" : label);
        tvLabel.setTextColor(Ui.COLOR_MUTED);
        tvLabel.setTextSize(11.5f);
        block.addView(tvLabel);
        TextView tvText = new TextView(this);
        tvText.setText(text == null ? "" : text);
        tvText.setTextColor(Ui.COLOR_TEXT);
        tvText.setTextSize(13);
        tvText.setLineSpacing(Ui.dp(this, 2), 1f);
        tvText.setTextIsSelectable(true);
        tvText.setPadding(0, Ui.dp(this, 3), 0, 0);
        block.addView(tvText);
        linesContainer.addView(block);
        View divider = new View(this);
        divider.setLayoutParams(new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 1));
        divider.setBackgroundColor(Color.parseColor("#1F2A3A"));
        linesContainer.addView(divider);
    }

    private void confirmAllow() {
        if (item == null || busy) {
            return;
        }
        new MaterialAlertDialogBuilder(this)
                .setTitle("允许执行？")
                .setMessage(item.optString("title", "操作请求") + "\n" + item.optString("target", ""))
                .setNegativeButton("取消", null)
                .setPositiveButton("允许", (dialog, which) -> submitDecision("allow", null))
                .show();
    }

    private void promptDeny() {
        if (item == null || busy) {
            return;
        }
        final EditText input = new EditText(this);
        input.setHint("拒绝原因（可留空）");
        input.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_MULTI_LINE);
        input.setTextColor(Ui.COLOR_TEXT);
        input.setHintTextColor(Ui.COLOR_MUTED);
        FrameLayout container = new FrameLayout(this);
        int margin = Ui.dp(this, 24);
        FrameLayout.LayoutParams lp = new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        lp.leftMargin = margin;
        lp.rightMargin = margin;
        lp.topMargin = Ui.dp(this, 8);
        container.addView(input, lp);
        new MaterialAlertDialogBuilder(this)
                .setTitle("拒绝执行")
                .setView(container)
                .setNegativeButton("取消", null)
                .setPositiveButton("拒绝", (dialog, which) -> {
                    String reason = input.getText().toString().trim();
                    submitDecision("deny", reason.isEmpty() ? null : reason);
                })
                .show();
    }

    private void submitDecision(String decision, String reason) {
        if (busy) {
            return;
        }
        setBusy(true);
        io.execute(() -> {
            try {
                JSONObject body = new JSONObject();
                body.put("id", itemId);
                body.put("decision", decision);
                if (reason != null) {
                    body.put("reason", reason);
                }
                JSONObject result = api.post("/api/decide", body);
                final boolean ok = result.optBoolean("ok", false);
                main.post(() -> {
                    if (destroyed) {
                        return;
                    }
                    setBusy(false);
                    if (!ok) {
                        new MaterialAlertDialogBuilder(this)
                                .setTitle("未生效")
                                .setMessage("该条目已处理，决策未生效")
                                .setPositiveButton("知道了", null)
                                .show();
                    }
                    loadDetail();
                });
            } catch (ApiException error) {
                if (error.status == 401) {
                    main.post(this::handleAuthInvalid);
                    return;
                }
                main.post(() -> {
                    setBusy(false);
                    showActionError(error.getMessage());
                });
            } catch (Exception error) {
                main.post(() -> {
                    setBusy(false);
                    showActionError(ApiClient.describeError(error));
                });
            }
        });
    }

    private void doExtend() {
        if (busy) {
            return;
        }
        setBusy(true);
        io.execute(() -> {
            try {
                JSONObject body = new JSONObject();
                body.put("id", itemId);
                JSONObject result = api.post("/api/extend", body);
                final boolean ok = result.optBoolean("ok", false);
                main.post(() -> {
                    if (destroyed) {
                        return;
                    }
                    setBusy(false);
                    if (ok) {
                        extendUsed += 1;
                    } else {
                        extendUsed = extendMax;
                        new MaterialAlertDialogBuilder(this)
                                .setTitle("无法延长")
                                .setMessage("无法再延长（已达上限或条目已处理）")
                                .setPositiveButton("知道了", null)
                                .show();
                    }
                    loadDetail();
                });
            } catch (ApiException error) {
                if (error.status == 401) {
                    main.post(this::handleAuthInvalid);
                    return;
                }
                main.post(() -> {
                    setBusy(false);
                    showActionError(error.getMessage());
                });
            } catch (Exception error) {
                main.post(() -> {
                    setBusy(false);
                    showActionError(ApiClient.describeError(error));
                });
            }
        });
    }

    private void showActionError(String message) {
        if (destroyed) {
            return;
        }
        new MaterialAlertDialogBuilder(this)
                .setTitle("操作失败")
                .setMessage(message == null || message.isEmpty() ? "未知错误" : message)
                .setPositiveButton("知道了", null)
                .show();
    }

    private void handleAuthInvalid() {
        if (destroyed) {
            return;
        }
        app.logoutLocal();
        Ui.toast(this, "配对已失效，请重新配对");
        Intent intent = new Intent(this, PairActivity.class);
        intent.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TASK);
        startActivity(intent);
        finish();
    }
}
