package com.amc.remotelink;

import android.content.Intent;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.view.View;
import android.widget.TextView;

import androidx.appcompat.app.AppCompatActivity;

import com.google.android.material.appbar.MaterialToolbar;
import com.google.android.material.button.MaterialButton;
import com.google.android.material.dialog.MaterialAlertDialogBuilder;

import org.json.JSONObject;

import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/** 工具页：连接信息、轮换访问密钥、停止 daemon、退出配对。 */
public class ToolsActivity extends AppCompatActivity {
    private App app;
    private Prefs prefs;
    private ApiClient api;
    private ExecutorService io;
    private Handler main;
    private boolean destroyed;
    private boolean busy;

    private MaterialToolbar toolbar;
    private TextView tvConnInfo;
    private MaterialButton btnKeepAlive;
    private MaterialButton btnRotateKey;
    private MaterialButton btnStopDaemon;
    private MaterialButton btnLogout;
    private TextView tvToolStatus;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        app = App.get();
        prefs = app.prefs();
        api = app.api();
        io = Executors.newSingleThreadExecutor();
        main = new Handler(Looper.getMainLooper());
        setContentView(R.layout.activity_tools);
        Ui.applyInsets(this);
        toolbar = findViewById(R.id.toolbar);
        tvConnInfo = findViewById(R.id.tvConnInfo);
        btnKeepAlive = findViewById(R.id.btnKeepAlive);
        btnRotateKey = findViewById(R.id.btnRotateKey);
        btnStopDaemon = findViewById(R.id.btnStopDaemon);
        btnLogout = findViewById(R.id.btnLogout);
        tvToolStatus = findViewById(R.id.tvToolStatus);
        toolbar.setNavigationOnClickListener(view -> finish());
        btnKeepAlive.setOnClickListener(view -> KeepAliveHelper.showDialog(this));
        btnRotateKey.setOnClickListener(view -> confirmRotateKey());
        btnStopDaemon.setOnClickListener(view -> confirmStopDaemon());
        btnLogout.setOnClickListener(view -> confirmLogout());
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (tvConnInfo != null) {
            loadInfo();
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

    private void loadInfo() {
        tvConnInfo.setText("正在加载连接信息…");
        io.execute(() -> {
            try {
                JSONObject me = api.me();
                final JSONObject finalMe = me;
                main.post(() -> {
                    if (destroyed) {
                        return;
                    }
                    JSONObject phone = finalMe.optJSONObject("phone");
                    JSONObject device = finalMe.optJSONObject("device");
                    StringBuilder text = new StringBuilder();
                    text.append("中继网关：").append(prefs.getBaseUrl());
                    if (phone != null) {
                        text.append("\n手机：").append(phone.optString("name", prefs.getPhoneName()));
                    }
                    if (device != null) {
                        boolean online = device.optBoolean("online", false);
                        text.append("\n电脑：").append(device.optString("name", prefs.getDeviceName()))
                                .append(" · ").append(online ? "在线" : "离线");
                        long lastSeen = device.optLong("lastSeenAt", 0);
                        if (lastSeen > 0) {
                            text.append("\n最近上线：").append(Ui.formatTime(lastSeen));
                        }
                    }
                    text.append("\n通知权限：").append(KeepAliveHelper.notificationsEnabled(this)
                            ? "已开启" : "未开启（无法弹出提醒）");
                    text.append("\n后台运行：").append(KeepAliveHelper.isIgnoringBatteryOptimizations(this)
                            ? "已忽略电池优化" : "受系统限制（点“后台保活设置”）");
                    tvConnInfo.setText(text.toString());
                });
            } catch (ApiException error) {
                if (error.status == 401) {
                    main.post(this::handleAuthInvalid);
                    return;
                }
                main.post(() -> {
                    if (!destroyed) {
                        tvConnInfo.setText("连接信息加载失败：" + error.getMessage());
                    }
                });
            } catch (Exception error) {
                main.post(() -> {
                    if (!destroyed) {
                        tvConnInfo.setText("连接信息加载失败：" + ApiClient.describeError(error));
                    }
                });
            }
        });
    }

    private void confirmRotateKey() {
        new MaterialAlertDialogBuilder(this)
                .setTitle("轮换访问密钥")
                .setMessage("轮换后电脑端旧的审批台登录会失效，并生成新的本机审批台访问链接；手机配对不受影响。确认继续？")
                .setNegativeButton("取消", null)
                .setPositiveButton("轮换", (dialog, which) ->
                        runTool("/api/key/rotate", "访问密钥已轮换，本机审批台访问链接已更新", true))
                .show();
    }

    private void confirmStopDaemon() {
        new MaterialAlertDialogBuilder(this)
                .setTitle("停止电脑端 daemon")
                .setMessage("只有电脑端待审批为空时才会成功；停止后需要你在电脑上重新启动 AMC RemoteLink 才能继续远程控制。确认继续？")
                .setNegativeButton("取消", null)
                .setPositiveButton("停止", (dialog, which) ->
                        runTool("/api/daemon/stop", "已请求停止电脑端 daemon", false))
                .show();
    }

    private void confirmLogout() {
        new MaterialAlertDialogBuilder(this)
                .setTitle("退出配对")
                .setMessage("退出后将清除手机上的配对令牌，并立即断开与电脑的连接；如需再次使用请重新生成配对码。")
                .setNegativeButton("取消", null)
                .setPositiveButton("退出配对", (dialog, which) -> doLogout())
                .show();
    }

    private void runTool(String path, String successMessage, boolean refreshInfo) {
        if (busy) {
            return;
        }
        busy = true;
        setButtonsEnabled(false);
        tvToolStatus.setText("正在执行…");
        io.execute(() -> {
            try {
                api.post(path, new JSONObject());
                main.post(() -> {
                    if (destroyed) {
                        return;
                    }
                    busy = false;
                    setButtonsEnabled(true);
                    tvToolStatus.setText(successMessage);
                    Ui.toast(this, successMessage);
                    if (refreshInfo) {
                        loadInfo();
                    }
                });
            } catch (ApiException error) {
                if (error.status == 401) {
                    main.post(this::handleAuthInvalid);
                    return;
                }
                main.post(() -> {
                    if (destroyed) {
                        return;
                    }
                    busy = false;
                    setButtonsEnabled(true);
                    tvToolStatus.setText("操作失败：" + error.getMessage());
                });
            } catch (Exception error) {
                main.post(() -> {
                    if (destroyed) {
                        return;
                    }
                    busy = false;
                    setButtonsEnabled(true);
                    tvToolStatus.setText("操作失败：" + ApiClient.describeError(error));
                });
            }
        });
    }

    private void setButtonsEnabled(boolean enabled) {
        btnRotateKey.setEnabled(enabled);
        btnStopDaemon.setEnabled(enabled);
        btnLogout.setEnabled(enabled);
    }

    private void doLogout() {
        if (busy) {
            return;
        }
        busy = true;
        setButtonsEnabled(false);
        tvToolStatus.setText("正在退出配对…");
        io.execute(() -> {
            try {
                api.logout();
            } catch (Exception ignored) {
            }
            main.post(() -> {
                if (destroyed) {
                    return;
                }
                app.logoutLocal();
                Intent intent = new Intent(this, PairActivity.class);
                intent.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TASK);
                startActivity(intent);
                finish();
            });
        });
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
