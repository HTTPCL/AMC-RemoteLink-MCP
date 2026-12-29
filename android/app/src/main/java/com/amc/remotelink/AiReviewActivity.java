package com.amc.remotelink;

import android.content.Intent;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.view.View;
import android.widget.EditText;
import android.widget.TextView;

import androidx.appcompat.app.AppCompatActivity;

import com.google.android.material.appbar.MaterialToolbar;
import com.google.android.material.button.MaterialButton;
import com.google.android.material.dialog.MaterialAlertDialogBuilder;
import com.google.android.material.materialswitch.MaterialSwitch;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/** AI 自动审核配置：可获取模型列表、选择模型并直接测试。 */
public class AiReviewActivity extends AppCompatActivity {
    private App app;
    private ApiClient api;
    private ExecutorService io;
    private Handler main;
    private boolean destroyed;
    private boolean loaded;
    private boolean saving;
    private boolean testing;
    private boolean fetching;

    private MaterialToolbar toolbar;
    private MaterialSwitch swEnabled;
    private TextView tvIntro;
    private EditText etBaseUrl;
    private EditText etApiKey;
    private EditText etModel;
    private EditText etTimeout;
    private EditText etRules;
    private MaterialButton btnFetchModels;
    private MaterialButton btnPickModel;
    private MaterialButton btnSave;
    private MaterialButton btnTest;
    private TextView tvTestResult;
    private final List<String> fetchedModels = new ArrayList<>();

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        app = App.get();
        api = app.api();
        io = Executors.newSingleThreadExecutor();
        main = new Handler(Looper.getMainLooper());
        setContentView(R.layout.activity_ai_review);
        Ui.applyInsets(this);
        toolbar = findViewById(R.id.toolbar);
        toolbar.setNavigationOnClickListener(view -> finish());
        swEnabled = findViewById(R.id.swEnabled);
        tvIntro = findViewById(R.id.tvIntro);
        etBaseUrl = findViewById(R.id.etBaseUrl);
        etApiKey = findViewById(R.id.etApiKey);
        etModel = findViewById(R.id.etModel);
        etTimeout = findViewById(R.id.etTimeout);
        etRules = findViewById(R.id.etRules);
        btnFetchModels = findViewById(R.id.btnFetchModels);
        btnPickModel = findViewById(R.id.btnPickModel);
        btnSave = findViewById(R.id.btnSave);
        btnTest = findViewById(R.id.btnTest);
        tvTestResult = findViewById(R.id.tvTestResult);
        tvIntro.setText(loadIntro());
        updateBusyUi();
        btnSave.setOnClickListener(view -> save());
        btnTest.setOnClickListener(view -> test());
        btnFetchModels.setOnClickListener(view -> fetchModels());
        btnPickModel.setOnClickListener(view -> pickModel());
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

    private String loadIntro() {
        JSONArray groups = app.getSchemaCache();
        if (groups != null) {
            for (int i = 0; i < groups.length(); i++) {
                JSONObject group = groups.optJSONObject(i);
                if (group != null && "aiReview".equals(group.optString("id", ""))) {
                    String desc = group.optString("description", "");
                    if (!desc.isEmpty()) {
                        return desc;
                    }
                }
            }
        }
        return "开启后，进入审批队列的请求会先交给 AI 审核：低风险自动放行，AI 标记有问题或审核失败时才提醒人工确认。审批明细会发送到配置的 AI 接口，API Key 明文保存在电脑的 settings.json。";
    }

    private void updateBusyUi() {
        btnSave.setEnabled(!saving && !testing && !fetching && loaded);
        btnTest.setEnabled(!saving && !testing && !fetching && loaded);
        btnFetchModels.setEnabled(!saving && !testing && !fetching && loaded);
        btnFetchModels.setText(fetching ? "获取中…" : "获取模型");
        btnTest.setText(testing ? "测试中…" : "测试 AI 审核");
        btnSave.setText(saving ? "保存中…" : "保存");
    }

    private void load() {
        io.execute(() -> {
            try {
                JSONObject response = api.get("/api/settings");
                JSONObject settings = response.optJSONObject("settings");
                JSONObject ai = settings == null ? null : settings.optJSONObject("aiReview");
                main.post(() -> {
                    if (destroyed) {
                        return;
                    }
                    if (ai != null) {
                        swEnabled.setChecked(ai.optBoolean("enabled", false));
                        etBaseUrl.setText(ai.optString("baseUrl", ""));
                        etApiKey.setText(ai.optString("apiKey", ""));
                        etModel.setText(ai.optString("model", ""));
                        etTimeout.setText(String.valueOf(ai.optInt("timeoutSeconds", 30)));
                        etRules.setText(ai.optString("rules", ""));
                    }
                    loaded = true;
                    updateBusyUi();
                });
            } catch (ApiException error) {
                if (error.status == 401) {
                    main.post(this::handleAuthInvalid);
                    return;
                }
                main.post(() -> failAndFinish(error.getMessage()));
            } catch (Exception error) {
                main.post(() -> failAndFinish("加载 AI 配置失败：" + ApiClient.describeError(error)));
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

    private JSONObject buildPayload(boolean requireModel) throws Exception {
        String baseUrl = etBaseUrl.getText().toString().trim();
        String apiKey = etApiKey.getText().toString().trim();
        String model = etModel.getText().toString().trim();
        String timeoutText = etTimeout.getText().toString().trim();
        String rules = etRules.getText().toString();
        if (baseUrl.isEmpty()) {
            throw new IllegalArgumentException("请填写 AI API Base URL");
        }
        if (apiKey.isEmpty()) {
            throw new IllegalArgumentException("请填写 AI API Key");
        }
        if (requireModel && model.isEmpty()) {
            throw new IllegalArgumentException("请填写或选择 AI 审核模型");
        }
        long timeoutValue;
        try {
            timeoutValue = Long.parseLong(timeoutText);
        } catch (NumberFormatException error) {
            throw new IllegalArgumentException("AI 审核超时必须是 1-300 的整数");
        }
        if (timeoutValue < 1 || timeoutValue > 300) {
            throw new IllegalArgumentException("AI 审核超时必须在 1-300 秒之间");
        }
        JSONObject body = new JSONObject();
        body.put("baseUrl", baseUrl);
        body.put("apiKey", apiKey);
        body.put("model", model);
        body.put("timeoutSeconds", timeoutValue);
        body.put("rules", rules);
        return body;
    }

    private void save() {
        if (!loaded || saving || testing || fetching) {
            return;
        }
        JSONObject body;
        try {
            body = buildPayload(false);
        } catch (IllegalArgumentException error) {
            showInputError(error.getMessage());
            return;
        } catch (Exception error) {
            Ui.toast(this, ApiClient.describeError(error));
            return;
        }
        saving = true;
        updateBusyUi();
        io.execute(() -> {
            try {
                JSONObject patch = new JSONObject();
                JSONObject ai = new JSONObject();
                ai.put("enabled", swEnabled.isChecked());
                ai.put("baseUrl", body.getString("baseUrl"));
                ai.put("apiKey", body.getString("apiKey"));
                ai.put("model", body.getString("model"));
                ai.put("timeoutSeconds", body.getInt("timeoutSeconds"));
                ai.put("rules", body.getString("rules"));
                patch.put("aiReview", ai);
                JSONObject result = api.post("/api/settings", patch);
                final boolean restart = "restart".equals(result.optString("applied", "hot"));
                main.post(() -> {
                    if (destroyed) {
                        return;
                    }
                    saving = false;
                    updateBusyUi();
                    Ui.toast(this, restart ? "已保存，需重启 daemon 生效" : "AI 自动审核配置已保存");
                });
            } catch (ApiException error) {
                if (error.status == 401) {
                    main.post(this::handleAuthInvalid);
                    return;
                }
                main.post(() -> {
                    saving = false;
                    updateBusyUi();
                    showInputError("保存失败：" + error.getMessage());
                });
            } catch (Exception error) {
                main.post(() -> {
                    saving = false;
                    updateBusyUi();
                    showInputError("保存失败：" + ApiClient.describeError(error));
                });
            }
        });
    }

    private void fetchModels() {
        if (!loaded || saving || testing || fetching) {
            return;
        }
        JSONObject body;
        try {
            body = buildPayload(false);
        } catch (IllegalArgumentException error) {
            showInputError(error.getMessage());
            return;
        } catch (Exception error) {
            Ui.toast(this, ApiClient.describeError(error));
            return;
        }
        fetching = true;
        updateBusyUi();
        showResult("正在请求模型列表…", Ui.COLOR_MUTED);
        io.execute(() -> {
            try {
                JSONObject result = api.post("/api/ai-review/models", body);
                final boolean ok = result.optBoolean("ok", false);
                final String duration = Ui.formatAiDuration(result.has("durationMs") && !result.isNull("durationMs") ? result.opt("durationMs") : null);
                final JSONArray modelsArray = result.optJSONArray("models");
                final List<String> models = new ArrayList<>();
                if (ok && modelsArray != null) {
                    for (int i = 0; i < modelsArray.length(); i++) {
                        String name = modelsArray.optString(i, "").trim();
                        if (!name.isEmpty() && !models.contains(name)) {
                            models.add(name);
                        }
                    }
                }
                final String errorText = result.optString("error", "未知错误");
                main.post(() -> {
                    if (destroyed) {
                        return;
                    }
                    fetching = false;
                    updateBusyUi();
                    if (ok) {
                        fetchedModels.clear();
                        fetchedModels.addAll(models);
                        if (models.isEmpty()) {
                            btnPickModel.setVisibility(View.GONE);
                            showResult("接口未返回任何模型" + (duration.isEmpty() ? "" : "（耗时 " + duration + "）"), Ui.COLOR_WARN);
                        } else {
                            btnPickModel.setVisibility(View.VISIBLE);
                            btnPickModel.setText("选择模型（共 " + models.size() + " 个）");
                            showResult("获取成功：共 " + models.size() + " 个模型" + (duration.isEmpty() ? "" : "（耗时 " + duration + "）"), Ui.COLOR_OK);
                        }
                    } else {
                        showResult("获取模型失败：" + errorText + (duration.isEmpty() ? "" : "（耗时 " + duration + "）"), Ui.COLOR_DANGER);
                    }
                });
            } catch (ApiException error) {
                if (error.status == 401) {
                    main.post(this::handleAuthInvalid);
                    return;
                }
                main.post(() -> {
                    fetching = false;
                    updateBusyUi();
                    showResult("获取模型失败：" + error.getMessage(), Ui.COLOR_DANGER);
                });
            } catch (Exception error) {
                main.post(() -> {
                    fetching = false;
                    updateBusyUi();
                    showResult("获取模型失败：" + ApiClient.describeError(error), Ui.COLOR_DANGER);
                });
            }
        });
    }

    private void pickModel() {
        if (fetchedModels.isEmpty()) {
            return;
        }
        String[] items = fetchedModels.toArray(new String[0]);
        new MaterialAlertDialogBuilder(this)
                .setTitle("选择审核模型")
                .setItems(items, (dialog, which) -> etModel.setText(items[which]))
                .setNegativeButton("取消", null)
                .show();
    }

    private void test() {
        if (!loaded || saving || testing || fetching) {
            return;
        }
        JSONObject body;
        try {
            body = buildPayload(true);
        } catch (IllegalArgumentException error) {
            showInputError(error.getMessage());
            return;
        } catch (Exception error) {
            Ui.toast(this, ApiClient.describeError(error));
            return;
        }
        testing = true;
        updateBusyUi();
        showResult("正在发送示例审批请求测试 AI…", Ui.COLOR_MUTED);
        io.execute(() -> {
            try {
                JSONObject result = api.post("/api/ai-review/test", body);
                final boolean ok = result.optBoolean("ok", false);
                final String duration = Ui.formatAiDuration(result.has("durationMs") && !result.isNull("durationMs") ? result.opt("durationMs") : null);
                final String decision = result.optString("decision", "");
                final String risk = result.optString("risk", "");
                final String reason = result.optString("reason", "");
                final String model = result.optString("model", "");
                final String errorText = result.optString("error", "未知错误");
                main.post(() -> {
                    if (destroyed) {
                        return;
                    }
                    testing = false;
                    updateBusyUi();
                    if (ok) {
                        StringBuilder text = new StringBuilder();
                        text.append("连接成功");
                        if (!duration.isEmpty()) {
                            text.append(" · 耗时 ").append(duration);
                        }
                        if (!model.isEmpty()) {
                            text.append(" · 模型 ").append(model);
                        }
                        text.append("\n审核结论：").append("allow".equals(decision) ? "自动放行（allow）" : "转人工确认（flag）");
                        if (!risk.isEmpty()) {
                            text.append(" · 风险 ").append(risk.toUpperCase(Locale.ROOT));
                        }
                        if (!reason.isEmpty()) {
                            text.append("\n理由：").append(reason);
                        }
                        showResult(text.toString(), Ui.COLOR_OK);
                    } else {
                        showResult("测试失败：" + errorText + (duration.isEmpty() ? "" : "（耗时 " + duration + "）"), Ui.COLOR_DANGER);
                    }
                });
            } catch (ApiException error) {
                if (error.status == 401) {
                    main.post(this::handleAuthInvalid);
                    return;
                }
                main.post(() -> {
                    testing = false;
                    updateBusyUi();
                    showResult("测试失败：" + error.getMessage(), Ui.COLOR_DANGER);
                });
            } catch (Exception error) {
                main.post(() -> {
                    testing = false;
                    updateBusyUi();
                    showResult("测试失败：" + ApiClient.describeError(error), Ui.COLOR_DANGER);
                });
            }
        });
    }

    private void showResult(String text, int color) {
        tvTestResult.setVisibility(View.VISIBLE);
        tvTestResult.setText(text);
        tvTestResult.setTextColor(color);
    }

    private void showInputError(String message) {
        new MaterialAlertDialogBuilder(this)
                .setTitle("提示")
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
