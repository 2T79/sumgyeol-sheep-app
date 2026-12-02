package com.sumgyeol.sheep;

import android.Manifest;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.os.PowerManager;
import android.provider.Settings;
import android.util.Base64;

import androidx.core.content.ContextCompat;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

import org.json.JSONObject;

import java.io.File;
import java.io.FileInputStream;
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
            // Brief grace wait for worker thread to flush any active clip WAV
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
}
