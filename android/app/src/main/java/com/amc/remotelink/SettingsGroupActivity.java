package com.amc.remotelink;

import android.content.Intent;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.text.InputType;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.widget.ArrayAdapter;
import android.widget.LinearLayout;
import android.widget.Spinner;
import android.widget.TextView;

import androidx.appcompat.app.AppCompatActivity;

import com.google.android.material.appbar.MaterialToolbar;
import com.google.android.material.button.MaterialButton;
import com.google.android.material.dialog.MaterialAlertDialogBuilder;
import com.google.android.material.materialswitch.MaterialSwitch;
import com.google.android.material.textfield.TextInputEditText;
import com.google.android.material.textfield.TextInputLayout;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/** 按 daemon 返回的 settings schema 动态渲染一组设置项并保存。 */
public class SettingsGroupActivity extends AppCompatActivity {
    private static class Binding {
        String key;
        String label;
        String control;
        MaterialSwitch toggle;
        TextInputEditText edit;
        Spinner spinner;
        String[] optionValues;
        int min = Integer.MIN_VALUE;
        int max = Integer.MAX_VALUE;
    }

    private String groupId;
    private App app;
    private Prefs prefs;
    private ApiClient api;
    private ExecutorService io;
    private Handler main;
    private boolean destroyed;
    private boolean loaded;
    private boolean saving;

    private MaterialToolbar toolbar;
    private TextView tvDesc;
    private LinearLayout fieldsContainer;
    private MaterialButton btnSave;
    private JSONObject groupSchema;
    private JSONObject serverSettings;
    private final List<Binding> bindings = new ArrayList<>();

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        groupId = getIntent().getStringExtra("group_id");
        if (groupId == null || groupId.isEmpty()) {
            finish();
            return;
        }
        app = App.get();
        prefs = app.prefs();
        api = app.api();
        io = Executors.newSingleThreadExecutor();
        main = new Handler(Looper.getMainLooper());
        setContentView(R.layout.activity_settings_group);
        Ui.applyInsets(this);
        toolbar = findViewById(R.id.toolbar);
        tvDesc = findViewById(R.id.tvDesc);
        fieldsContainer = findViewById(R.id.fieldsContainer);
        btnSave = findViewById(R.id.btnSave);
        toolbar.setNavigationOnClickListener(view -> finish());
        btnSave.setEnabled(false);
        btnSave.setOnClickListener(view -> save());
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
                JSONArray groups = app.getSchemaCache();
                if (groups == null) {
                    JSONObject schemaResponse = api.get("/api/settings/schema");
                    groups = schemaResponse.optJSONArray("groups");
                    if (groups != null) {
                        app.setSchemaCache(groups);
                    }
                }
                JSONObject found = findGroup(groups, groupId);
                JSONObject settingsResponse = api.get("/api/settings");
                JSONObject settings = settingsResponse.optJSONObject("settings");
                final JSONObject finalGroup = found;
                main.post(() -> {
                    if (destroyed) {
                        return;
                    }
                    groupSchema = finalGroup;
                    serverSettings = settings;
                    if (groupSchema == null) {
                        Ui.toast(this, "未找到该设置分组，请刷新后重试");
                        finish();
                        return;
                    }
                    populate();
                });
            } catch (ApiException error) {
                if (error.status == 401) {
                    main.post(this::handleAuthInvalid);
                    return;
                }
                main.post(() -> failAndFinish(error.getMessage()));
            } catch (Exception error) {
                main.post(() -> failAndFinish("加载设置失败：" + ApiClient.describeError(error)));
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

    private static JSONObject findGroup(JSONArray groups, String id) {
        if (groups == null) {
            return null;
        }
        for (int i = 0; i < groups.length(); i++) {
            JSONObject group = groups.optJSONObject(i);
            if (group != null && id.equals(group.optString("id", ""))) {
                return group;
            }
        }
        return null;
    }

    private void populate() {
        toolbar.setTitle(groupSchema.optString("title", "设置"));
        String desc = groupSchema.optString("description", "");
        if (desc.isEmpty() && groupSchema.optBoolean("restartRequired", false)) {
            desc = "此组设置修改后需要重启 daemon 才会生效。";
        }
        if (!desc.isEmpty()) {
            tvDesc.setVisibility(View.VISIBLE);
            tvDesc.setText(desc);
        } else {
            tvDesc.setVisibility(View.GONE);
        }
        fieldsContainer.removeAllViews();
        bindings.clear();
        JSONArray fields = groupSchema.optJSONArray("fields");
        if (fields == null) {
            return;
        }
        for (int i = 0; i < fields.length(); i++) {
            JSONObject field = fields.optJSONObject(i);
            if (field == null) {
                continue;
            }
            String key = field.optString("key", "");
            String label = field.optString("label", key);
            String control = field.optString("control", "text");
            Object current = valueAt(serverSettings, key);
            if ("toggle".equals(control)) {
                MaterialSwitch sw = new MaterialSwitch(this);
                sw.setText(label);
                sw.setTextColor(Ui.COLOR_TEXT);
                sw.setTextSize(14);
                sw.setChecked(boolValue(current));
                LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
                lp.topMargin = Ui.dp(this, 8);
                lp.bottomMargin = Ui.dp(this, 4);
                fieldsContainer.addView(sw, lp);
                Binding binding = new Binding();
                binding.key = key;
                binding.label = label;
                binding.control = control;
                binding.toggle = sw;
                bindings.add(binding);
            } else if ("select".equals(control)) {
                addSelectField(field, key, label, current);
            } else {
                addTextField(field, key, label, control, current);
            }
        }
        loaded = true;
        btnSave.setEnabled(true);
    }

    private void addTextField(JSONObject field, String key, String label, String control, Object current) {
        TextInputLayout til = (TextInputLayout) getLayoutInflater().inflate(R.layout.view_field_text, fieldsContainer, false);
        TextInputEditText edit = til.findViewById(R.id.editText);
        til.setHint(label);
        String placeholder = field.optString("placeholder", "");
        if (!placeholder.isEmpty()) {
            til.setPlaceholderText(placeholder);
        }
        String hint = field.optString("hint", "");
        if (!hint.isEmpty()) {
            til.setHelperText(hint);
        }
        if ("number".equals(control)) {
            edit.setInputType(InputType.TYPE_CLASS_NUMBER);
            if (current instanceof Number) {
                edit.setText(String.valueOf(((Number) current).longValue()));
            } else if (current != null) {
                edit.setText(String.valueOf(current));
            }
        } else if ("password".equals(control)) {
            edit.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_PASSWORD);
            til.setEndIconMode(TextInputLayout.END_ICON_PASSWORD_TOGGLE);
            edit.setText(stringValue(current));
        } else if ("textarea".equals(control)) {
            edit.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_MULTI_LINE);
            edit.setGravity(Gravity.TOP);
            edit.setMinLines(3);
            edit.setMaxLines(8);
            edit.setSingleLine(false);
            edit.setText(stringValue(current));
        } else {
            edit.setInputType(InputType.TYPE_CLASS_TEXT);
            edit.setText(stringValue(current));
        }
        fieldsContainer.addView(til);
        Binding binding = new Binding();
        binding.key = key;
        binding.label = label;
        binding.control = control;
        binding.edit = edit;
        if (field.has("min") && !field.isNull("min")) {
            binding.min = field.optInt("min", Integer.MIN_VALUE);
        }
        if (field.has("max") && !field.isNull("max")) {
            binding.max = field.optInt("max", Integer.MAX_VALUE);
        }
        bindings.add(binding);
    }

    private void addSelectField(JSONObject field, String key, String label, Object current) {
        LinearLayout wrapper = new LinearLayout(this);
        wrapper.setOrientation(LinearLayout.VERTICAL);
        LinearLayout.LayoutParams wrapperLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        wrapperLp.topMargin = Ui.dp(this, 14);
        wrapper.setLayoutParams(wrapperLp);

        TextView tvLabel = new TextView(this);
        tvLabel.setText(label);
        tvLabel.setTextColor(Ui.COLOR_MUTED);
        tvLabel.setTextSize(12.5f);
        wrapper.addView(tvLabel);

        JSONArray options = field.optJSONArray("options");
        List<String> labels = new ArrayList<>();
        List<String> values = new ArrayList<>();
        if (options != null) {
            for (int i = 0; i < options.length(); i++) {
                JSONObject option = options.optJSONObject(i);
                if (option != null) {
                    values.add(option.optString("value", ""));
                    labels.add(option.optString("label", option.optString("value", "")));
                }
            }
        }
        Spinner spinner = new Spinner(this);
        ArrayAdapter<String> adapter = new ArrayAdapter<>(this, android.R.layout.simple_spinner_item, labels);
        adapter.setDropDownViewResource(android.R.layout.simple_spinner_dropdown_item);
        spinner.setAdapter(adapter);
        String currentText = stringValue(current);
        for (int i = 0; i < values.size(); i++) {
            if (values.get(i).equals(currentText)) {
                spinner.setSelection(i);
                break;
            }
        }
        LinearLayout.LayoutParams spinnerLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        spinnerLp.topMargin = Ui.dp(this, 2);
        wrapper.addView(spinner, spinnerLp);
        fieldsContainer.addView(wrapper);

        Binding binding = new Binding();
        binding.key = key;
        binding.label = label;
        binding.control = "select";
        binding.spinner = spinner;
        binding.optionValues = values.toArray(new String[0]);
        bindings.add(binding);
    }

    private void save() {
        if (!loaded || saving) {
            return;
        }
        JSONObject patch = new JSONObject();
        try {
            for (Binding binding : bindings) {
                Object value;
                if ("toggle".equals(binding.control)) {
                    value = binding.toggle.isChecked();
                } else if ("select".equals(binding.control)) {
                    int index = binding.spinner.getSelectedItemPosition();
                    if (index < 0 || index >= binding.optionValues.length) {
                        throw new IllegalArgumentException("请选择「" + binding.label + "」");
                    }
                    value = binding.optionValues[index];
                } else if ("number".equals(binding.control)) {
                    String text = binding.edit.getText() == null ? "" : binding.edit.getText().toString().trim();
                    if (text.isEmpty()) {
                        throw new IllegalArgumentException("「" + binding.label + "」不能为空");
                    }
                    long parsed;
                    try {
                        parsed = Long.parseLong(text);
                    } catch (NumberFormatException error) {
                        throw new IllegalArgumentException("「" + binding.label + "」必须是整数");
                    }
                    if (parsed < Integer.MIN_VALUE || parsed > Integer.MAX_VALUE) {
                        throw new IllegalArgumentException("「" + binding.label + "」超出范围");
                    }
                    if (binding.min != Integer.MIN_VALUE && parsed < binding.min) {
                        throw new IllegalArgumentException("「" + binding.label + "」不能小于 " + binding.min);
                    }
                    if (binding.max != Integer.MAX_VALUE && parsed > binding.max) {
                        throw new IllegalArgumentException("「" + binding.label + "」不能大于 " + binding.max);
                    }
                    value = parsed;
                } else {
                    String text = binding.edit.getText() == null ? "" : binding.edit.getText().toString();
                    value = text;
                }
                putNested(patch, binding.key, value);
            }
        } catch (IllegalArgumentException error) {
            new MaterialAlertDialogBuilder(this)
                    .setTitle("输入有误")
                    .setMessage(error.getMessage())
                    .setPositiveButton("知道了", null)
                    .show();
            return;
        } catch (Exception error) {
            Ui.toast(this, "构建保存内容失败：" + ApiClient.describeError(error));
            return;
        }
        saving = true;
        btnSave.setEnabled(false);
        btnSave.setText("正在保存…");
        io.execute(() -> {
            try {
                JSONObject result = api.post("/api/settings", patch);
                final String applied = result.optString("applied", "hot");
                final JSONObject next = result.optJSONObject("settings");
                main.post(() -> {
                    if (destroyed) {
                        return;
                    }
                    saving = false;
                    btnSave.setEnabled(true);
                    btnSave.setText("保存修改");
                    if (next != null) {
                        serverSettings = next;
                        applyValues(next);
                    }
                    Ui.toast(this, "restart".equals(applied) ? "已保存，需重启 daemon 生效" : "已保存");
                });
            } catch (ApiException error) {
                if (error.status == 401) {
                    main.post(this::handleAuthInvalid);
                    return;
                }
                main.post(() -> {
                    saving = false;
                    btnSave.setEnabled(true);
                    btnSave.setText("保存修改");
                    showSaveError(error.getMessage());
                });
            } catch (Exception error) {
                main.post(() -> {
                    saving = false;
                    btnSave.setEnabled(true);
                    btnSave.setText("保存修改");
                    showSaveError(ApiClient.describeError(error));
                });
            }
        });
    }

    private void applyValues(JSONObject settings) {
        for (Binding binding : bindings) {
            Object current = valueAt(settings, binding.key);
            if ("toggle".equals(binding.control)) {
                binding.toggle.setChecked(boolValue(current));
            } else if ("select".equals(binding.control)) {
                String text = stringValue(current);
                for (int i = 0; i < binding.optionValues.length; i++) {
                    if (binding.optionValues[i].equals(text)) {
                        binding.spinner.setSelection(i);
                        break;
                    }
                }
            } else if ("number".equals(binding.control)) {
                if (current instanceof Number) {
                    binding.edit.setText(String.valueOf(((Number) current).longValue()));
                }
            } else {
                binding.edit.setText(stringValue(current));
            }
        }
    }

    private void showSaveError(String message) {
        if (destroyed) {
            return;
        }
        new MaterialAlertDialogBuilder(this)
                .setTitle("保存失败")
                .setMessage(message == null || message.isEmpty() ? "未知错误" : message)
                .setPositiveButton("知道了", null)
                .show();
    }

    private static void putNested(JSONObject root, String key, Object value) throws Exception {
        String[] parts = key.split("\\.");
        JSONObject target = root;
        for (int i = 0; i < parts.length - 1; i++) {
            JSONObject next = target.optJSONObject(parts[i]);
            if (next == null) {
                next = new JSONObject();
                target.put(parts[i], next);
            }
            target = next;
        }
        target.put(parts[parts.length - 1], value);
    }

    private static Object valueAt(JSONObject root, String key) {
        if (root == null) {
            return null;
        }
        String[] parts = key.split("\\.");
        JSONObject current = root;
        for (int i = 0; i < parts.length; i++) {
            if (current == null) {
                return null;
            }
            if (i == parts.length - 1) {
                Object value = current.opt(parts[i]);
                return value == JSONObject.NULL ? null : value;
            }
            current = current.optJSONObject(parts[i]);
        }
        return null;
    }

    private static boolean boolValue(Object value) {
        if (value instanceof Boolean) {
            return (Boolean) value;
        }
        return value != null && "true".equalsIgnoreCase(String.valueOf(value));
    }

    private static String stringValue(Object value) {
        if (value == null) {
            return "";
        }
        if (value instanceof Number) {
            double d = ((Number) value).doubleValue();
            if (d == Math.rint(d)) {
                return String.valueOf(((Number) value).longValue());
            }
            return String.valueOf(value);
        }
        return String.valueOf(value);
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
