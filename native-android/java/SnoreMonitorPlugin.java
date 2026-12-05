package com.sumgyeol.sheep;

import android.Manifest;
import android.content.Intent;
import android.content.pm.PackageInfo;
import android.net.Uri;
import android.os.Build;
import android.os.PowerManager;
import android.provider.Settings;
import android.util.Base64;

import androidx.core.content.ContextCompat;
import androidx.core.content.FileProvider;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.HashSet;
import java.util.Set;

@CapacitorPlugin(
        name = "SnoreMonitor",
        permissions = {
                @Permission(alias = "microphone", strings = { Manifest.permission.RECORD_AUDIO }),
                @Permission(alias = "notifications", strings = { Manifest.permission.POST_NOTIFICATIONS })
        }
)
public class SnoreMonitorPlugin extends Plugin {

    private static final String DEFAULT_GITHUB_REPO = "2T79/sumgyeol-sheep-app";

    // In-app updater shared progress state
    private static volatile String updateState = "idle"; // idle | downloading | ready | error
    private static volatile int updateProgress = 0;
    private static volatile String updateError = "";

    @PluginMethod
    public void startMonitoring(PluginCall call) {
        if (getPermissionState("microphone") != PermissionState.GRANTED) {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                requestPermissionForAliases(new String[]{"microphone", "notifications"}, call, "permsCallback");
            } else {
                requestPermissionForAlias("microphone", call, "permsCallback");
            }
            return;
        }
        launchForegroundService(call);
    }

    @PermissionCallback
    private void permsCallback(PluginCall call) {
        if (getPermissionState("microphone") == PermissionState.GRANTED) {
            launchForegroundService(call);
        } else {
            JSObject ret = new JSObject();
            ret.put("started", false);
            ret.put("error", "마이크 권한을 허용해야 코골이를 측정할 수 있어요.");
            call.resolve(ret);
        }
    }

    private void launchForegroundService(PluginCall call) {
        try {
            Intent intent = new Intent(getContext(), SnoreMonitorService.class);
            intent.putExtra("sensitivityOffset", call.getInt("sensitivityOffset", 11));
            intent.putExtra("snoreCooldownMin", call.getInt("snoreCooldownMin", 5));
            intent.putExtra("snoreDurationSec", call.getInt("snoreDurationSec", 30));
            intent.putExtra("apneaMinPauseSec", call.getInt("apneaMinPauseSec", 10));
            intent.putExtra("apneaDropDb", call.getInt("apneaDropDb", 15));
            intent.putExtra("delayMin", call.getInt("delayMin", 0));

            ContextCompat.startForegroundService(getContext(), intent);

            JSObject ret = new JSObject();
            ret.put("started", true);
            ret.put("startTs", System.currentTimeMillis());
            call.resolve(ret);
        } catch (Exception e) {
            JSObject ret = new JSObject();
            ret.put("started", false);
            ret.put("error", "백그라운드 서비스 시작 오류: " + e.getMessage());
            call.resolve(ret);
        }
    }

    @PluginMethod
    public void stopMonitoring(PluginCall call) {
        try {
            Intent intent = new Intent(getContext(), SnoreMonitorService.class);
            getContext().stopService(intent);
            for (int i = 0; i < 15 && SnoreMonitorService.isRunning; i++) {
                try {
                    Thread.sleep(100);
                } catch (InterruptedException ignored) {}
            }
            JSONObject summary = SnoreMonitorService.buildFinalSessionJson();
            JSObject ret = JSObject.fromJSONObject(summary);
            call.resolve(ret);
        } catch (Exception e) {
            call.reject("측정 종료 중 오류: " + e.getMessage());
        }
    }

    @PluginMethod
    public void getStatus(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("active", SnoreMonitorService.isRunning);
        ret.put("startTs", SnoreMonitorService.startTs);
        ret.put("currentDb", Math.round(SnoreMonitorService.currentDb));
        ret.put("clipCount", SnoreMonitorService.getClipCount());
        ret.put("startBattery", SnoreMonitorService.startBattery);
        ret.put("currentBattery", SnoreMonitorService.currentBattery);
        ret.put("charging", SnoreMonitorService.currentCharging);
        ret.put("statusMsg", SnoreMonitorService.liveStatusMsg);
        ret.put("cooldownMsg", SnoreMonitorService.liveCooldownMsg);
        ret.put("mood", SnoreMonitorService.liveMood);
        call.resolve(ret);
    }

    @PluginMethod
    public void getStorageStats(PluginCall call) {
        File dir = new File(getContext().getFilesDir(), "clips");
        int count = 0;
        long bytes = 0;
        if (dir.exists() && dir.isDirectory()) {
            File[] files = dir.listFiles();
            if (files != null) {
                for (File f : files) {
                    if (f.isFile()) {
                        count++;
                        bytes += f.length();
                    }
                }
            }
        }
        JSObject ret = new JSObject();
        ret.put("count", count);
        ret.put("bytes", bytes);
        call.resolve(ret);
    }

    @PluginMethod
    public void deleteClips(PluginCall call) {
        JSArray paths = call.getArray("paths");
        int removed = 0;
        File clipsDir = new File(getContext().getFilesDir(), "clips");
        if (paths != null) {
            try {
                String canonicalDir = clipsDir.getCanonicalPath();
                for (int i = 0; i < paths.length(); i++) {
                    String p = paths.getString(i);
                    if (p == null || p.isEmpty()) continue;
                    File f = new File(p);
                    if (f.exists() && f.getCanonicalPath().startsWith(canonicalDir)) {
                        if (f.delete()) removed++;
                    }
                }
            } catch (Exception ignored) {}
        }
        JSObject ret = new JSObject();
        ret.put("removed", removed);
        call.resolve(ret);
    }

    @PluginMethod
    public void clearUnstarredNativeClips(PluginCall call) {
        JSArray keepArr = call.getArray("keepPaths");
        Set<String> keepSet = new HashSet<>();
        if (keepArr != null) {
            for (int i = 0; i < keepArr.length(); i++) {
                try {
                    String p = keepArr.getString(i);
                    if (p != null) keepSet.add(new File(p).getCanonicalPath());
                } catch (Exception ignored) {}
            }
        }
        int removed = 0;
        File clipsDir = new File(getContext().getFilesDir(), "clips");
        if (clipsDir.exists() && clipsDir.isDirectory()) {
            File[] files = clipsDir.listFiles();
            if (files != null) {
                for (File f : files) {
                    try {
                        if (f.isFile() && !keepSet.contains(f.getCanonicalPath())) {
                            if (f.delete()) removed++;
                        }
                    } catch (Exception ignored) {}
                }
            }
        }
        JSObject ret = new JSObject();
        ret.put("removed", removed);
        call.resolve(ret);
    }

    @PluginMethod
    public void readClipBase64(PluginCall call) {
        String filePath = call.getString("filePath");
        if (filePath == null || filePath.isEmpty()) {
            call.reject("Missing filePath");
            return;
        }
        try {
            File clipsDir = new File(getContext().getFilesDir(), "clips");
            File f = new File(filePath);
            if (!f.exists() || !f.getCanonicalPath().startsWith(clipsDir.getCanonicalPath())) {
                call.reject("File not found");
                return;
            }
            byte[] data = new byte[(int) f.length()];
            try (FileInputStream fis = new FileInputStream(f)) {
                int read = 0;
                while (read < data.length) {
                    int n = fis.read(data, read, data.length - read);
                    if (n < 0) break;
                    read += n;
                }
            }
            String b64 = Base64.encodeToString(data, Base64.NO_WRAP);
            JSObject ret = new JSObject();
            ret.put("dataUrl", "data:audio/wav;base64," + b64);
            call.resolve(ret);
        } catch (Exception e) {
            call.reject("Read failed: " + e.getMessage());
        }
    }

    @PluginMethod
    public void requestBatteryOptimizationExemption(PluginCall call) {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                PowerManager pm = (PowerManager) getContext().getSystemService(android.content.Context.POWER_SERVICE);
                String pkg = getContext().getPackageName();
                if (pm != null && !pm.isIgnoringBatteryOptimizations(pkg)) {
                    Intent intent = new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS);
                    intent.setData(Uri.parse("package:" + pkg));
                    intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                    getContext().startActivity(intent);
                }
            }
            JSObject ret = new JSObject();
            ret.put("ok", true);
            call.resolve(ret);
        } catch (Exception e) {
            call.resolve(new JSObject());
        }
    }

    // =========================================================
    // v8 IN-APP SELF-UPDATER VIA GITHUB RELEASES
    // =========================================================

    private long getInstalledVersionCode() {
        try {
            PackageInfo pi = getContext().getPackageManager().getPackageInfo(getContext().getPackageName(), 0);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                return pi.getLongVersionCode();
            }
            return pi.versionCode;
        } catch (Exception e) {
            return 0L;
        }
    }

    private String getInstalledVersionName() {
        try {
            PackageInfo pi = getContext().getPackageManager().getPackageInfo(getContext().getPackageName(), 0);
            return pi.versionName != null ? pi.versionName : "8.0.0";
        } catch (Exception e) {
            return "8.0.0";
        }
    }

    @PluginMethod
    public void getAppVersion(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("versionCode", getInstalledVersionCode());
        ret.put("versionName", getInstalledVersionName());
        ret.put("packageName", getContext().getPackageName());
        call.resolve(ret);
    }

    private HttpURLConnection openWithRedirects(String urlStr, int maxHops) throws Exception {
        String currentUrl = urlStr;
        for (int hop = 0; hop <= maxHops; hop++) {
            URL u = new URL(currentUrl);
            HttpURLConnection conn = (HttpURLConnection) u.openConnection();
            conn.setInstanceFollowRedirects(false);
            conn.setConnectTimeout(10000);
            conn.setReadTimeout(20000);
            conn.setRequestProperty("User-Agent", "SumgyeolSheep-Android/8.0");
            conn.setRequestProperty("Cache-Control", "no-cache");
            int code = conn.getResponseCode();
            if (code == HttpURLConnection.HTTP_MOVED_TEMP
                    || code == HttpURLConnection.HTTP_MOVED_PERM
                    || code == HttpURLConnection.HTTP_SEE_OTHER
                    || code == 307 || code == 308) {
                String loc = conn.getHeaderField("Location");
                conn.disconnect();
                if (loc == null || loc.isEmpty()) {
                    throw new Exception("Redirect without Location header");
                }
                currentUrl = new URL(u, loc).toString();
                continue;
            }
            return conn;
        }
        throw new Exception("Too many redirects");
    }

    private String readStreamToString(InputStream is) throws Exception {
        StringBuilder sb = new StringBuilder();
        try (BufferedReader br = new BufferedReader(new InputStreamReader(is, StandardCharsets.UTF_8))) {
            String line;
            while ((line = br.readLine()) != null) {
                sb.append(line).append('\n');
            }
        }
        return sb.toString().trim();
    }

    @PluginMethod
    public void checkAppUpdate(PluginCall call) {
        final String repo = call.getString("repo", DEFAULT_GITHUB_REPO);
        new Thread(() -> {
            long curCode = getInstalledVersionCode();
            String curName = getInstalledVersionName();
            JSObject ret = new JSObject();
            ret.put("currentVersionCode", curCode);
            ret.put("currentVersionName", curName);

            HttpURLConnection conn = null;
            try {
                // Primary: direct latest release version.json (no API rate limit!)
                String verJsonUrl = "https://github.com/" + repo + "/releases/latest/download/version.json?t=" + System.currentTimeMillis();
                conn = openWithRedirects(verJsonUrl, 6);
                int status = conn.getResponseCode();

                if (status == HttpURLConnection.HTTP_OK) {
                    String body = readStreamToString(conn.getInputStream());
                    JSONObject obj = new JSONObject(body);
                    long latestCode = obj.optLong("versionCode", 0L);
                    String latestName = obj.optString("versionName", "");
                    String apkUrl = obj.optString("apkUrl", "https://github.com/" + repo + "/releases/latest/download/sumgyeol-sheep-latest.apk");
                    String notes = obj.optString("notes", "");
                    String publishedAt = obj.optString("publishedAt", "");
                    boolean signed = obj.optBoolean("signed", true);

                    ret.put("ok", true);
                    ret.put("hasUpdate", latestCode > curCode);
                    ret.put("latestVersionCode", latestCode);
                    ret.put("latestVersionName", latestName);
                    ret.put("apkUrl", apkUrl);
                    ret.put("notes", notes);
                    ret.put("publishedAt", publishedAt);
                    ret.put("signed", signed);
                    call.resolve(ret);
                    return;
                }
                conn.disconnect();
                conn = null;

                // Fallback: GitHub Releases REST API
                String apiUrl = "https://api.github.com/repos/" + repo + "/releases/latest";
                conn = openWithRedirects(apiUrl, 4);
                int apiStatus = conn.getResponseCode();
                if (apiStatus == HttpURLConnection.HTTP_OK) {
                    String body = readStreamToString(conn.getInputStream());
                    JSONObject rel = new JSONObject(body);
                    String tagName = rel.optString("tag_name", "").replaceFirst("^v", "");
                    String notes = rel.optString("body", "");
                    String publishedAt = rel.optString("published_at", "");
                    String apkUrl = "";
                    JSONArray assets = rel.optJSONArray("assets");
                    if (assets != null) {
                        for (int i = 0; i < assets.length(); i++) {
                            JSONObject a = assets.getJSONObject(i);
                            String name = a.optString("name", "");
                            if (name.endsWith(".apk")) {
                                apkUrl = a.optString("browser_download_url", "");
                                break;
                            }
                        }
                    }
                    long parsedCode = 0L;
                    String[] parts = tagName.split("\\.");
                    if (parts.length >= 3) {
                        try {
                            parsedCode = 100L + Long.parseLong(parts[2].replaceAll("[^0-9]", ""));
                        } catch (Exception ignored) {}
                    }
                    ret.put("ok", !apkUrl.isEmpty());
                    ret.put("hasUpdate", !apkUrl.isEmpty() && (parsedCode > curCode || !tagName.equals(curName)));
                    ret.put("latestVersionCode", parsedCode);
                    ret.put("latestVersionName", tagName);
                    ret.put("apkUrl", apkUrl);
                    ret.put("notes", notes);
                    ret.put("publishedAt", publishedAt);
                    ret.put("signed", true);
                    call.resolve(ret);
                    return;
                }

                ret.put("ok", false);
                ret.put("httpCode", apiStatus);
                if (apiStatus == 404) {
                    ret.put("error", "GitHub 저장소가 아직 비공개(Private)이거나 배포된 릴리즈가 없어요.");
                } else {
                    ret.put("error", "업데이트 서버 응답 오류 (HTTP " + apiStatus + ")");
                }
                call.resolve(ret);
            } catch (Exception e) {
                ret.put("ok", false);
                ret.put("error", "네트워크 연결을 확인해 주세요 (" + e.getMessage() + ")");
                call.resolve(ret);
            } finally {
                if (conn != null) conn.disconnect();
            }
        }, "SumgyeolUpdateCheck").start();
    }

    @PluginMethod
    public void downloadAndInstallUpdate(PluginCall call) {
        final String apkUrl = call.getString("apkUrl", "");
        if (apkUrl == null || apkUrl.isEmpty()) {
            JSObject ret = new JSObject();
            ret.put("started", false);
            ret.put("error", "다운로드 주소가 비어 있어요.");
            call.resolve(ret);
            return;
        }

        // Android 8+ requires explicit "Install unknown apps" toggle for this app
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                && !getContext().getPackageManager().canRequestPackageInstalls()) {
            try {
                Intent permIntent = new Intent(
                        Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                        Uri.parse("package:" + getContext().getPackageName())
                );
                permIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                getContext().startActivity(permIntent);
            } catch (Exception ignored) {}
            JSObject ret = new JSObject();
            ret.put("started", false);
            ret.put("needsInstallPermission", true);
            ret.put("message", "'이 출처 허용' 스위치를 켠 뒤 뒤로 돌아와 업데이트 버튼을 한 번 더 눌러주세요.");
            call.resolve(ret);
            return;
        }

        if ("downloading".equals(updateState)) {
            JSObject ret = new JSObject();
            ret.put("started", true);
            ret.put("alreadyDownloading", true);
            call.resolve(ret);
            return;
        }

        updateState = "downloading";
        updateProgress = 0;
        updateError = "";

        JSObject ret = new JSObject();
        ret.put("started", true);
        call.resolve(ret);

        new Thread(() -> {
            HttpURLConnection conn = null;
            try {
                File updatesDir = new File(getContext().getCacheDir(), "updates");
                if (!updatesDir.exists()) updatesDir.mkdirs();
                File apkFile = new File(updatesDir, "sumgyeol-update.apk");
                if (apkFile.exists()) apkFile.delete();

                conn = openWithRedirects(apkUrl, 6);
                int status = conn.getResponseCode();
                if (status != HttpURLConnection.HTTP_OK) {
                    throw new Exception("다운로드 실패 (HTTP " + status + ")");
                }

                long totalLen = -1L;
                try {
                    String cl = conn.getHeaderField("Content-Length");
                    if (cl != null && !cl.trim().isEmpty()) {
                        totalLen = Long.parseLong(cl.trim());
                    }
                } catch (Exception ignored) {}
                long downloaded = 0L;
                byte[] buf = new byte[16384];

                try (InputStream is = conn.getInputStream();
                     FileOutputStream fos = new FileOutputStream(apkFile)) {
                    int n;
                    while ((n = is.read(buf)) != -1) {
                        fos.write(buf, 0, n);
                        downloaded += n;
                        if (totalLen > 0) {
                            updateProgress = (int) Math.min(99, (downloaded * 100L) / totalLen);
                        } else {
                            // Indeterminate progress fallback
                            updateProgress = Math.min(95, (int) (downloaded / 65536L));
                        }
                    }
                    fos.flush();
                }

                if (apkFile.length() < 500_000L) {
                    apkFile.delete();
                    throw new Exception("다운로드된 파일이 올바른 APK가 아닙니다.");
                }

                updateProgress = 100;
                updateState = "ready";

                Uri apkUri = FileProvider.getUriForFile(
                        getContext(),
                        getContext().getPackageName() + ".fileprovider",
                        apkFile
                );
                Intent installIntent = new Intent(Intent.ACTION_VIEW);
                installIntent.setDataAndType(apkUri, "application/vnd.android.package-archive");
                installIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_GRANT_READ_URI_PERMISSION);
                getContext().startActivity(installIntent);
            } catch (Exception e) {
                updateError = e.getMessage() != null ? e.getMessage() : "업데이트 다운로드 오류";
                updateState = "error";
            } finally {
                if (conn != null) conn.disconnect();
            }
        }, "SumgyeolApkDownloader").start();
    }

    @PluginMethod
    public void getUpdateProgress(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("state", updateState);
        ret.put("progress", updateProgress);
        ret.put("error", updateError);
        call.resolve(ret);
    }
}
