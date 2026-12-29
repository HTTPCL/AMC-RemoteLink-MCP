package com.amc.remotelink;

import android.content.Intent;
import android.graphics.Color;
import android.graphics.Typeface;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.widget.LinearLayout;
import android.widget.TextView;

import androidx.appcompat.app.AppCompatActivity;

import com.google.android.material.appbar.MaterialToolbar;
import com.google.android.material.button.MaterialButton;
import com.google.android.material.card.MaterialCardView;
import com.google.android.material.dialog.MaterialAlertDialogBuilder;
import com.google.android.material.textfield.TextInputEditText;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/** 策略预设管理：保存当前设置、应用、设为默认、删除。 */
public class PresetsActivity extends AppCompatActivity {
    private static final String[] POLICY_KEYS = {
            "sound", "window", "timeout", "agent", "exec",
            "appearance", "history", "browser", "opencode", "log"
    };

    private App app;
    private ApiClient api;
    private ExecutorService io;
    private Handler main;
    private boolean destroyed;
    private boolean loaded;
    private boolean busy;
    private JSONObject settings;
    private JSONArray presets = new JSONArray();
    private String defaultPreset = "";

    private MaterialToolbar toolbar;
    private LinearLayout presetsContainer;
    private TextView tvEmpty;
    private TextInputEditText etName;
    private MaterialButton btnSavePreset;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        app = App.get();
        api = app.api();
        io = Executors.newSingleThreadExecutor();
        main = new Handler(Looper.getMainLooper());
        setContentView(R.layout.activity_presets);
        Ui.applyInsets(this);
        toolbar = findViewById(R.id.toolbar);
        presetsContainer = findViewById(R.id.presetsContainer);
        tvEmpty = findViewById(R.id.tvEmpty);
        etName = findViewById(R.id.etName);
        btnSavePreset = findViewById(R.id.btnSavePreset);
        toolbar.setNavigationOnClickListener(view -> finish());
        btnSavePreset.setEnabled(false);
        btnSavePreset.setOnClickListener(view -> saveCurrentAsPreset());
        load();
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

    private void load() {
        io.execute(() -> {
            try {
                JSONObject response = api.get("/api/settings");
                final JSONObject loadedSettings = response.optJSONObject("settings");
                final JSONArray loadedPresets = response.optJSONArray("presets");
                final String loadedDefault = response.has("defaultPreset") && !response.isNull("defaultPreset")
                        ? response.optString("defaultPreset", "") : "";
                main.post(() -> {
                    if (destroyed) {
                        return;
                    }
                    settings = loadedSettings;
                    presets = loadedPresets == null ? new JSONArray() : loadedPresets;
                    defaultPreset = loadedDefault;
                    loaded = true;
                    btnSavePreset.setEnabled(!busy);
                    render();
                });
            } catch (ApiException error) {
                if (error.status == 401) {
                    main.post(this::handleAuthInvalid);
                    return;
                }
                main.post(() -> failAndFinish(error.getMessage()));
            } catch (Exception error) {
                main.post(() -> failAndFinish("加载预设失败：" + ApiClient.describeError(error)));
            }
        });
    }

    private void failAndFinish(String message) {
        if (destroyed) {
            return;
        }
        Ui.toast(this, message);
        finish();
    }

    private void render() {
        presetsContainer.removeAllViews();
        tvEmpty.setVisibility(presets.length() == 0 ? View.VISIBLE : View.GONE);
        for (int i = 0; i < presets.length(); i++) {
            JSONObject preset = presets.optJSONObject(i);
            if (preset == null) {
                continue;
            }
            final String name = preset.optString("name", "");
            if (name.isEmpty()) {
                continue;
            }
            boolean isDefault = name.equals(defaultPreset);
            MaterialCardView card = new MaterialCardView(this);
            card.setCardBackgroundColor(Color.parseColor("#131A23"));
            card.setRadius(Ui.dp(this, 14));
            card.setStrokeColor(Color.parseColor("#263244"));
            card.setStrokeWidth(Ui.dp(this, 1));
            card.setCardElevation(0f);
            LinearLayout.LayoutParams cardLp = new LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
            cardLp.bottomMargin = Ui.dp(this, 10);
            card.setLayoutParams(cardLp);

            LinearLayout content = new LinearLayout(this);
            content.setOrientation(LinearLayout.VERTICAL);
            content.setPadding(Ui.dp(this, 14), Ui.dp(this, 12), Ui.dp(this, 14), Ui.dp(this, 10));

            LinearLayout titleRow = new LinearLayout(this);
            titleRow.setOrientation(LinearLayout.HORIZONTAL);
            titleRow.setGravity(Gravity.CENTER_VERTICAL);
            TextView tvName = new TextView(this);
            tvName.setText(name);
            tvName.setTextColor(Ui.COLOR_TEXT);
            tvName.setTextSize(15);
            tvName.setTypeface(Typeface.DEFAULT_BOLD);
            titleRow.addView(tvName, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
            if (isDefault) {
                TextView badge = new TextView(this);
                badge.setText("默认");
                badge.setTextSize(11);
                badge.setTextColor(Ui.COLOR_GREEN);
                android.graphics.drawable.GradientDrawable bg = new android.graphics.drawable.GradientDrawable();
                bg.setCornerRadius(Ui.dp(this, 20));
                bg.setColor(Ui.withAlpha(Ui.COLOR_GREEN, 0.18f));
                badge.setBackground(bg);
                int ph = Ui.dp(this, 9);
                int pv = Ui.dp(this, 4);
                badge.setPadding(ph, pv, ph, pv);
                titleRow.addView(badge);
            }
            content.addView(titleRow);

            LinearLayout actions = new LinearLayout(this);
            actions.setOrientation(LinearLayout.HORIZONTAL);
            LinearLayout.LayoutParams actionsLp = new LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
            actionsLp.topMargin = Ui.dp(this, 8);
            actions.setLayoutParams(actionsLp);

            MaterialButton btnApply = smallButton("应用", true);
            btnApply.setOnClickListener(view -> confirmApply(name));
            actions.addView(btnApply, weightedButton());

            MaterialButton btnDefault = smallButton("设为默认", false);
            btnDefault.setEnabled(!isDefault);
            btnDefault.setOnClickListener(view -> setDefault(name));
            actions.addView(btnDefault, weightedButton());

            MaterialButton btnDelete = smallButton("删除", false);
            btnDelete.setTextColor(Ui.COLOR_DANGER);
            btnDelete.setOnClickListener(view -> confirmDelete(name));
            actions.addView(btnDelete, weightedButton());
            content.addView(actions);

            card.addView(content);
            presetsContainer.addView(card);
        }
    }

    private MaterialButton smallButton(String text, boolean primary) {
        MaterialButton button = new MaterialButton(this);
        button.setText(text);
        button.setTextSize(13);
        button.setAllCaps(false);
        button.setMinHeight(0);
        button.setMinimumHeight(0);
        int padH = Ui.dp(this, 10);
        button.setPadding(padH, 0, padH, 0);
        if (!primary) {
            button.setBackgroundTintList(android.content.res.ColorStateList.valueOf(Color.parseColor("#1B2432")));
            button.setTextColor(Ui.COLOR_TEXT);
        }
        return button;
    }

    private LinearLayout.LayoutParams weightedButton() {
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f);
        lp.setMargins(Ui.dp(this, 3), 0, Ui.dp(this, 3), 0);
        return lp;
    }

    private void saveCurrentAsPreset() {
        if (!loaded || busy || settings == null) {
            return;
        }
        final String name = etName.getText() == null ? "" : etName.getText().toString().trim();
        if (name.isEmpty()) {
            Ui.toast(this, "请先填写预设名称");
            return;
        }
        JSONObject policy = new JSONObject();
        try {
            for (String key : POLICY_KEYS) {
                JSONObject section = settings.optJSONObject(key);
                if (section != null) {
                    policy.put(key, section);
                }
            }
            JSONObject body = new JSONObject();
            body.put("action", "save");
            body.put("name", name);
            body.put("policy", policy);
            runPresetAction(body, "已保存预设「" + name + "」", true);
        } catch (Exception error) {
            Ui.toast(this, "构建预设失败：" + ApiClient.describeError(error));
        }
    }

    private void confirmApply(String name) {
        new MaterialAlertDialogBuilder(this)
                .setTitle("应用预设")
                .setMessage("应用预设「" + name + "」？将立即套用到电脑端策略设置。")
                .setNegativeButton("取消", null)
                .setPositiveButton("应用", (dialog, which) -> {
                    try {
                        JSONObject body = new JSONObject();
                        body.put("action", "apply");
                        body.put("name", name);
                        runPresetAction(body, "已应用预设「" + name + "」", false);
                    } catch (Exception ignored) {
                    }
                })
                .show();
    }

    private void setDefault(String name) {
        try {
            JSONObject body = new JSONObject();
            body.put("action", "default");
            body.put("name", name);
            runPresetAction(body, "已设为默认预设「" + name + "」", false);
        } catch (Exception ignored) {
        }
    }

    private void confirmDelete(String name) {
        new MaterialAlertDialogBuilder(this)
                .setTitle("删除预设")
                .setMessage("确认删除预设「" + name + "」？")
                .setNegativeButton("取消", null)
                .setPositiveButton("删除", (dialog, which) -> {
                    try {
                        JSONObject body = new JSONObject();
                        body.put("action", "delete");
                        body.put("name", name);
                        runPresetAction(body, "已删除预设「" + name + "」", false);
                    } catch (Exception ignored) {
                    }
                })
                .show();
    }

    private void runPresetAction(JSONObject body, String successMessage, boolean clearName) {
        if (busy) {
            return;
        }
        busy = true;
        btnSavePreset.setEnabled(false);
        io.execute(() -> {
            try {
                JSONObject result = api.post("/api/presets", body);
                final JSONArray nextPresets = result.optJSONArray("presets");
                final String nextDefault = result.has("defaultPreset") && !result.isNull("defaultPreset")
                        ? result.optString("defaultPreset", "") : "";
                main.post(() -> {
                    if (destroyed) {
                        return;
                    }
                    busy = false;
                    btnSavePreset.setEnabled(true);
                    if (nextPresets != null) {
                        presets = nextPresets;
                    }
                    defaultPreset = nextDefault;
                    if (clearName) {
                        etName.setText("");
                    }
                    render();
                    Ui.toast(this, successMessage);
                });
            } catch (ApiException error) {
                if (error.status == 401) {
                    main.post(this::handleAuthInvalid);
                    return;
                }
                main.post(() -> {
                    busy = false;
                    btnSavePreset.setEnabled(true);
                    showError(error.getMessage());
                });
            } catch (Exception error) {
                main.post(() -> {
                    busy = false;
                    btnSavePreset.setEnabled(true);
                    showError(ApiClient.describeError(error));
                });
            }
        });
    }

    private void showError(String message) {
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
