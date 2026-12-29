package com.amc.remotelink;

import android.content.Intent;
import android.os.Build;
import android.os.Bundle;
import android.view.View;
import android.view.inputmethod.EditorInfo;
import android.widget.EditText;
import android.widget.TextView;

import androidx.appcompat.app.AppCompatActivity;

import com.google.android.material.button.MaterialButton;

import org.json.JSONObject;

import java.io.IOException;
import java.util.Locale;

/** 配对页：输入中继网关地址与电脑端生成的一次性配对码。 */
public class PairActivity extends AppCompatActivity {
    private EditText etUrl;
    private EditText etCode;
    private MaterialButton btnPair;
    private TextView tvStatus;
    private boolean busy;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        Prefs prefs = App.get().prefs();
        if (prefs.isPaired()) {
            goMain();
            return;
        }
        setContentView(R.layout.activity_pair);
        Ui.applyInsets(this);
        etUrl = findViewById(R.id.etUrl);
        etCode = findViewById(R.id.etCode);
        btnPair = findViewById(R.id.btnPair);
        tvStatus = findViewById(R.id.tvStatus);
        etUrl.setText(prefs.getBaseUrl());
        btnPair.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View view) {
                submit();
            }
        });
        etCode.setOnEditorActionListener((view, actionId, event) -> {
            if (actionId == EditorInfo.IME_ACTION_DONE || actionId == EditorInfo.IME_ACTION_GO) {
                submit();
                return true;
            }
            return false;
        });
    }

    private void submit() {
        if (busy) {
            return;
        }
        String url = ApiClient.normalizeBaseUrl(etUrl.getText().toString());
        String code = etCode.getText().toString().trim().toUpperCase(Locale.ROOT);
        String normalizedCode = code.replaceAll("[^A-Z0-9]", "");
        if (url.isEmpty()) {
            showStatus("请填写中继网关地址", true);
            return;
        }
        if (!url.startsWith("http://") && !url.startsWith("https://")) {
            showStatus("网关地址必须以 http:// 或 https:// 开头", true);
            return;
        }
        if (normalizedCode.length() != 8) {
            showStatus("请输入 8 位配对码（例如 ABCD-EFGH）", true);
            return;
        }
        setBusy(true);
        showStatus("正在配对…", false);
        final String deviceName = (Build.MANUFACTURER + " " + Build.MODEL).trim();
        final String finalUrl = url;
        new Thread(() -> {
            try {
                JSONObject result = ApiClient.pair(finalUrl, normalizedCode, deviceName);
                final String token = result.optString("token", "");
                if (token.isEmpty()) {
                    throw new IOException("网关响应缺少配对令牌");
                }
                final JSONObject phone = result.optJSONObject("phone");
                final JSONObject device = result.optJSONObject("device");
                final String phoneName = phone != null ? phone.optString("name", "Android 手机") : "Android 手机";
                final String deviceLabel = device != null ? device.optString("name", "电脑") : "电脑";
                App.get().prefs().savePair(finalUrl, token, phoneName, deviceLabel);
                runOnUiThread(() -> {
                    if (!isFinishing()) {
                        goMain();
                    }
                });
            } catch (final ApiException error) {
                runOnUiThread(() -> fail(error.getMessage()));
            } catch (final Exception error) {
                runOnUiThread(() -> fail("无法连接中继网关：" + ApiClient.describeError(error)));
            }
        }, "amc-pair").start();
    }

    private void setBusy(boolean value) {
        busy = value;
        btnPair.setEnabled(!value);
        btnPair.setText(value ? "正在配对…" : "配对并连接");
    }

    private void fail(String message) {
        if (isFinishing()) {
            return;
        }
        setBusy(false);
        showStatus(message, true);
    }

    private void showStatus(String message, boolean error) {
        tvStatus.setVisibility(View.VISIBLE);
        tvStatus.setText(message);
        tvStatus.setTextColor(error ? Ui.COLOR_DANGER : Ui.COLOR_MUTED);
    }

    private void goMain() {
        startActivity(new Intent(this, MainActivity.class));
        finish();
    }
}
