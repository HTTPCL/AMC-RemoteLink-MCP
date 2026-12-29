package com.amc.remotelink;

import org.json.JSONException;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;

/** 手机端访问中继网关（以及其转发的电脑端审批接口）的 HTTP 客户端。 */
public class ApiClient {
    private static final int CONNECT_TIMEOUT_MS = 10_000;
    private static final int NORMAL_READ_TIMEOUT_MS = 90_000;
    private static final int LONG_READ_TIMEOUT_MS = 360_000;

    private final Prefs prefs;

    public ApiClient(Prefs prefs) {
        this.prefs = prefs;
    }

    public static String normalizeBaseUrl(String raw) {
        String url = raw == null ? "" : raw.trim();
        if (url.isEmpty()) {
            return "";
        }
        if (!url.startsWith("http://") && !url.startsWith("https://")) {
            url = "https://" + url;
        }
        while (url.endsWith("/")) {
            url = url.substring(0, url.length() - 1);
        }
        return url;
    }

    public JSONObject get(String path) throws IOException, ApiException {
        return request(prefs.getBaseUrl(), prefs.getToken(), "GET", path, null);
    }

    public JSONObject post(String path, JSONObject body) throws IOException, ApiException {
        return request(prefs.getBaseUrl(), prefs.getToken(), "POST", path, body == null ? new JSONObject() : body);
    }

    public JSONObject me() throws IOException, ApiException {
        return get("/api/auth/me");
    }

    public void logout() throws IOException, ApiException {
        post("/api/auth/logout", new JSONObject());
    }

    /** 配对不需要已有令牌。 */
    public static JSONObject pair(String baseUrl, String code, String phoneName) throws IOException, ApiException {
        JSONObject body = new JSONObject();
        try {
            body.put("code", code);
            body.put("name", phoneName);
        } catch (JSONException ignored) {
        }
        return request(normalizeBaseUrl(baseUrl), "", "POST", "/api/auth/pair", body);
    }

    private static JSONObject request(String baseUrl, String token, String method, String path, JSONObject body)
            throws IOException, ApiException {
        String base = normalizeBaseUrl(baseUrl);
        if (base.isEmpty()) {
            throw new IOException("服务器地址为空");
        }
        HttpURLConnection conn = null;
        try {
            conn = (HttpURLConnection) new URL(base + path).openConnection();
            conn.setRequestMethod(method);
            conn.setConnectTimeout(CONNECT_TIMEOUT_MS);
            conn.setReadTimeout(path.startsWith("/api/ai-review/") ? LONG_READ_TIMEOUT_MS : NORMAL_READ_TIMEOUT_MS);
            conn.setRequestProperty("Accept", "application/json");
            if (token != null && !token.isEmpty()) {
                conn.setRequestProperty("Authorization", "Bearer " + token);
            }
            if (body != null) {
                conn.setDoOutput(true);
                byte[] bytes = body.toString().getBytes(StandardCharsets.UTF_8);
                conn.setRequestProperty("Content-Type", "application/json; charset=utf-8");
                conn.setFixedLengthStreamingMode(bytes.length);
                OutputStream out = conn.getOutputStream();
                try {
                    out.write(bytes);
                } finally {
                    out.close();
                }
            }
            int status = conn.getResponseCode();
            InputStream stream = status >= 400 ? conn.getErrorStream() : conn.getInputStream();
            String text = stream == null ? "" : readAll(stream);
            JSONObject json = null;
            if (!text.trim().isEmpty()) {
                try {
                    json = new JSONObject(text);
                } catch (JSONException error) {
                    if (status >= 200 && status < 300) {
                        throw new IOException("服务器响应不是合法 JSON");
                    }
                }
            }
            if (status < 200 || status >= 300) {
                String message;
                if (json != null && !json.isNull("error")) {
                    message = json.optString("error", "HTTP " + status);
                } else if (!text.trim().isEmpty()) {
                    String snippet = text.trim();
                    if (snippet.length() > 160) {
                        snippet = snippet.substring(0, 160) + "…";
                    }
                    message = snippet;
                } else {
                    message = "HTTP " + status;
                }
                throw new ApiException(status, message);
            }
            return json == null ? new JSONObject() : json;
        } finally {
            if (conn != null) {
                conn.disconnect();
            }
        }
    }

    private static String readAll(InputStream stream) throws IOException {
        try {
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buffer = new byte[8192];
            int read;
            while ((read = stream.read(buffer)) != -1) {
                out.write(buffer, 0, read);
            }
            return out.toString("UTF-8");
        } finally {
            stream.close();
        }
    }

    /** 把异常转为适合展示给用户的简短错误信息。 */
    public static String describeError(Throwable error) {
        if (error == null) {
            return "未知错误";
        }
        String message = error.getMessage();
        return message == null || message.isEmpty() ? error.getClass().getSimpleName() : message;
    }
}
