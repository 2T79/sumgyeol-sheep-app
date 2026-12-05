package com.sumgyeol.sheep;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.pm.ServiceInfo;
import android.media.AudioFormat;
import android.media.AudioRecord;
import android.media.MediaRecorder;
import android.os.BatteryManager;
import android.os.Build;
import android.os.IBinder;
import android.os.PowerManager;

import androidx.core.app.NotificationCompat;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.File;
import java.io.FileOutputStream;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.text.SimpleDateFormat;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Date;
import java.util.Deque;
import java.util.List;
import java.util.Locale;

public class SnoreMonitorService extends Service {

    private static final String CHANNEL_ID = "sumgyeol_sleep_monitor";
    private static final int NOTIF_ID = 20261;
    private static final int SAMPLE_RATE = 16000;
    private static final int FRAME_SIZE = 4000;        // 0.25s @ 16kHz
    private static final int RING_SECONDS = 50;        // v7: 50s pre-roll buffer (~1.6MB RAM) so 30s+ pauses keep full 8s pre-snore!
    private static final int RING_CAP = SAMPLE_RATE * RING_SECONDS;
    private static final int FFT_SIZE = 512;           // 31.25 Hz/bin @ 16kHz

    // Shared runtime state accessed cleanly by SnoreMonitorPlugin
    public static volatile boolean isRunning = false;
    public static volatile long startTs = 0L;
    public static volatile double currentDb = 0.0;
    public static volatile double totalSnoreSec = 0.0;
    public static volatile double maxDb = 35.0;
    public static volatile int startBattery = -1;
    public static volatile int currentBattery = -1;
    public static volatile boolean startCharging = false;
    public static volatile boolean currentCharging = false;
    public static volatile boolean wasCharging = false;
    public static volatile String liveStatusMsg = "저전력 분석 준비 중...";
    public static volatile String liveCooldownMsg = "📱 화면 꺼도 백그라운드 녹음 유지";
    public static volatile String liveMood = "calm";

    public static final Object STATE_LOCK = new Object();
    public static final List<JSONObject> savedClips = new ArrayList<>();
    public static final List<int[]> activityBuckets = new ArrayList<>(); // [dbSum, count, loudCount]

    private volatile boolean stopRequested = false;
    private Thread workerThread;
    private PowerManager.WakeLock wakeLock;

    // Config params
    private int sensitivityOffset = 11;
    private int snoreCooldownMin = 5;
    private int snoreDurationSec = 30;
    private int apneaMinPauseSec = 10;
    private int apneaDropDb = 15;
    private int delayMin = 0;

    private static class SnoreEvent {
        final long ts;
        final double db;
        SnoreEvent(long ts, double db) {
            this.ts = ts;
            this.db = db;
        }
    }

    private static class GaspCandidate {
        int ticks;
        double peakDb;
        boolean hfSpike;
        double quietAvgDb;
        double preSnoreDb;
        int preSnorePeakDb;
        int pauseSec;
        long startedAt;
    }

    private static class PauseAnalysis {
        final boolean hasSoftBreathing;
        final int breathPeakCount;
        final double pauseSpreadDb;
        final double localFloorDb;

        PauseAnalysis(boolean hasSoftBreathing, int breathPeakCount, double pauseSpreadDb, double localFloorDb) {
            this.hasSoftBreathing = hasSoftBreathing;
            this.breathPeakCount = breathPeakCount;
            this.pauseSpreadDb = pauseSpreadDb;
            this.localFloorDb = localFloorDb;
        }
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null) {
            sensitivityOffset = intent.getIntExtra("sensitivityOffset", 11);
            snoreCooldownMin = intent.getIntExtra("snoreCooldownMin", 5);
            snoreDurationSec = intent.getIntExtra("snoreDurationSec", 30);
            apneaMinPauseSec = intent.getIntExtra("apneaMinPauseSec", 10);
            apneaDropDb = intent.getIntExtra("apneaDropDb", 15);
            delayMin = intent.getIntExtra("delayMin", 0);
        }

        startForegroundNotification();
        acquireWakeLock();

        if (!isRunning) {
            synchronized (STATE_LOCK) {
                savedClips.clear();
                activityBuckets.clear();
            }
            stopRequested = false;
            isRunning = true;
            startTs = System.currentTimeMillis();
            currentDb = 0.0;
            totalSnoreSec = 0.0;
            maxDb = 35.0;
            liveMood = "calm";
            liveStatusMsg = delayMin > 0 ? ("녹음 지연 대기 중 (" + delayMin + "분 뒤 시작)") : "배경 바닥 소음 5초 보정 중...";
            liveCooldownMsg = "📱 화면 꺼도 백그라운드 녹음 유지";

            int[] bat = readBatteryState();
            startBattery = bat[0];
            currentBattery = bat[0];
            startCharging = bat[1] == 1;
            currentCharging = bat[1] == 1;
            wasCharging = startCharging;

            workerThread = new Thread(this::runAudioLoop, "SumgyeolLowPowerAudio");
            workerThread.setPriority(Thread.NORM_PRIORITY);
            workerThread.start();
        }

        return START_STICKY;
    }

    private void startForegroundNotification() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationChannel ch = new NotificationChannel(
                    CHANNEL_ID,
                    "숨결 수면 측정",
                    NotificationManager.IMPORTANCE_LOW
            );
            ch.setDescription("화면이 꺼진 동안 저전력으로 코골이와 무호흡을 분석합니다.");
            NotificationManager nm = getSystemService(NotificationManager.class);
            if (nm != null) nm.createNotificationChannel(ch);
        }

        Intent openIntent = new Intent(this, MainActivity.class);
        openIntent.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        int piFlags = Build.VERSION.SDK_INT >= Build.VERSION_CODES.M
                ? (PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE)
                : PendingIntent.FLAG_UPDATE_CURRENT;
        PendingIntent pi = PendingIntent.getActivity(this, 0, openIntent, piFlags);

        Notification notif = new NotificationCompat.Builder(this, CHANNEL_ID)
                .setContentTitle("숨결 수면 측정 중 🐑")
                .setContentText("화면을 꺼두셔도 저전력으로 밤새 기록하고 있어요")
                .setSmallIcon(getApplicationInfo().icon)
                .setContentIntent(pi)
                .setOngoing(true)
                .setSilent(true)
                .build();

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            startForeground(NOTIF_ID, notif, ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE);
        } else {
            startForeground(NOTIF_ID, notif);
        }
    }

    private void acquireWakeLock() {
        try {
            PowerManager pm = (PowerManager) getSystemService(POWER_SERVICE);
            if (pm != null && wakeLock == null) {
                wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "SumgyeolSheep::AudioMonitor");
                wakeLock.acquire(12L * 60L * 60L * 1000L);
            }
        } catch (Exception ignored) {}
    }

    public int[] readBatteryState() {
        try {
            IntentFilter filter = new IntentFilter(Intent.ACTION_BATTERY_CHANGED);
            Intent st = registerReceiver(null, filter);
            if (st != null) {
                int level = st.getIntExtra(BatteryManager.EXTRA_LEVEL, -1);
                int scale = st.getIntExtra(BatteryManager.EXTRA_SCALE, 100);
                int status = st.getIntExtra(BatteryManager.EXTRA_STATUS, -1);
                int pct = (level >= 0 && scale > 0) ? Math.round((level * 100f) / scale) : -1;
                boolean charging = (status == BatteryManager.BATTERY_STATUS_CHARGING
                        || status == BatteryManager.BATTERY_STATUS_FULL);
                return new int[]{pct, charging ? 1 : 0};
            }
        } catch (Exception ignored) {}
        return new int[]{-1, 0};
    }

    private static double computeFrameDb(short[] samples, int offset, int len) {
        double sumSq = 0.0;
        for (int i = offset; i < offset + len; i++) {
            double norm = samples[i] / 32768.0;
            sumSq += norm * norm;
        }
        double rms = Math.sqrt(sumSq / Math.max(1, len));
        // v7: allow dB down to 10dB so true room silence is separated cleanly from soft breathing!
        return Math.max(10.0, Math.min(92.0, 20.0 * Math.log10(Math.max(rms, 0.00008)) + 92.0));
    }

    private void runAudioLoop() {
        if (delayMin > 0) {
            long waitUntil = System.currentTimeMillis() + delayMin * 60_000L;
            while (!stopRequested && System.currentTimeMillis() < waitUntil) {
                long remSec = Math.max(0, (waitUntil - System.currentTimeMillis()) / 1000L);
                liveStatusMsg = String.format(Locale.US, "녹음 시작까지 %d:%02d 남음 (배터리 절약 대기)", remSec / 60, remSec % 60);
                try {
                    Thread.sleep(1000);
                } catch (InterruptedException e) {
                    break;
                }
            }
        }
        if (stopRequested) return;

        AudioRecord recorder = createRecorder();
        if (recorder == null) {
            liveStatusMsg = "마이크 초기화 실패 — 앱 권한을 확인해 주세요";
            isRunning = false;
            return;
        }

        try {
            recorder.startRecording();
        } catch (Exception e) {
            recorder.release();
            liveStatusMsg = "마이크 시작 실패";
            isRunning = false;
            return;
        }

        short[] frame = new short[FRAME_SIZE];
        short[] ring = new short[RING_CAP];
        int ringHead = 0;
        int ringFilled = 0;

        // Calibration & true room noise floor (10th percentile of last 5 minutes, down to 12dB)
        List<Integer> calibDb = new ArrayList<>(20);
        List<Double> calibHf = new ArrayList<>(20);
        List<Double> calibBreath = new ArrayList<>(20);
        int noiseFloor = 24;
        double baselineHf = 6.0;
        double baselineBreath = 10.0;
        Deque<Integer> floorSamples = new ArrayDeque<>(305);
        Deque<Double> breathFloorSamples = new ArrayDeque<>(155);
        long chunkCount = 0;

        Deque<SnoreEvent> recentSnoreEvents = new ArrayDeque<>();
        Deque<Long> recentShortSnoreTicks = new ArrayDeque<>();

        // Apnea silence trackers
        double quietStreakSec = 0.0;
        double quietDbSum = 0.0;
        int quietDbCount = 0;
        double preSilenceSnoreDb = 0.0;
        int preSilenceSnorePeakDb = 0;
        int preSilenceSnoreCount = 0;
        int midSoundTicks = 0;
        int breathHfTicks = 0;
        GaspCandidate gaspCandidate = null;
        long lastSnoreClipEndTs = 0L;
        long lastApneaTs = 0L;

        // Active capture state
        boolean isCapturing = false;
        String captureType = "snore";
        List<short[]> captureChunks = new ArrayList<>();
        int captureSamples = 0;
        int captureTargetSamples = 0;
        long captureStartTs = 0L;
        double capturePeakDb = 0.0;
        int capturePauseSec = 0;
        int capturePauseStartSec = 0;
        int capturePauseEndSec = 0;
        int capturePreSnoreDb = 0;
        int captureQuietAvgDb = 0;
        int captureGaspDb = 0;
        int captureDropDb = 0;
        int captureApneaConfidence = 0;

        liveStatusMsg = "1단계: 방 바닥 소음 5초 보정 중...";

        while (!stopRequested) {
            int read = recorder.read(frame, 0, FRAME_SIZE);
            if (read <= 0) continue;

            long now = System.currentTimeMillis();
            double dtSec = read / (double) SAMPLE_RATE;

            if (chunkCount % 120 == 0) {
                int[] bat = readBatteryState();
                if (bat[0] >= 0) {
                    currentBattery = bat[0];
                    currentCharging = bat[1] == 1;
                    if (currentCharging) wasCharging = true;
                }
            }

            // 1. Push into 50s RAM ring buffer
            for (int i = 0; i < read; i++) {
                ring[ringHead] = frame[i];
                ringHead = (ringHead + 1) % RING_CAP;
            }
            ringFilled = Math.min(RING_CAP, ringFilled + read);

            // 2. Stage-1 RMS dB calculation (dynamic range down to 10dB)
            double dbExact = computeFrameDb(frame, 0, read);
            int db = (int) Math.round(dbExact);
            currentDb = db;
            if (db > maxDb) maxDb = db;

            // Update 5-min hypnogram bucket
            int bucketIdx = (int) ((now - startTs) / (5L * 60_000L));
            int[] bk;
            synchronized (STATE_LOCK) {
                while (activityBuckets.size() <= bucketIdx) {
                    activityBuckets.add(new int[]{0, 0, 0});
                }
                bk = activityBuckets.get(bucketIdx);
                bk[0] += db;
                bk[1] += 1;
            }

            // 3. Initial 5s (20 chunks) calibration
            if (calibDb.size() < 20) {
                calibDb.add(db);
                double[] sp = computeBandEnergies(frame, read);
                calibHf.add(sp[1]);
                calibBreath.add(sp[3]);
                if (calibDb.size() == 20) {
                    Integer[] sDb = calibDb.toArray(new Integer[0]);
                    Arrays.sort(sDb);
                    noiseFloor = Math.max(12, Math.min(52, sDb[3]));
                    Double[] sHf = calibHf.toArray(new Double[0]);
                    Arrays.sort(sHf);
                    baselineHf = Math.max(2.0, sHf[4]);
                    Double[] sBr = calibBreath.toArray(new Double[0]);
                    Arrays.sort(sBr);
                    baselineBreath = Math.max(3.0, sBr[4]);
                    floorSamples.addLast(noiseFloor);
                    breathFloorSamples.addLast(baselineBreath);
                    liveStatusMsg = "바닥 소음 " + noiseFloor + "dB 보정 완료 · v7 미세호흡 제외 필터 ON";
                }
                continue;
            }

            // Rule 1: True Room Noise Floor (10th percentile over last 5 minutes, floor clamp lowered to 12dB)
            chunkCount++;
            if (chunkCount % 4 == 0) {
                floorSamples.addLast(db);
                if (floorSamples.size() > 300) floorSamples.removeFirst();
                if (floorSamples.size() >= 10 && chunkCount % 20 == 0) {
                    Integer[] arr = floorSamples.toArray(new Integer[0]);
                    Arrays.sort(arr);
                    int p10 = arr[Math.max(0, (int) (arr.length * 0.10))];
                    noiseFloor = Math.max(12, Math.min(52, p10));
                }
            }

            // Periodically refresh baseline breath-band energy during truly quiet moments
            if (chunkCount % 8 == 0 && db <= noiseFloor + 2) {
                double[] qSp = computeBandEnergies(frame, read);
                breathFloorSamples.addLast(qSp[3]);
                if (breathFloorSamples.size() > 150) breathFloorSamples.removeFirst();
                if (breathFloorSamples.size() >= 8) {
                    Double[] bArr = breathFloorSamples.toArray(new Double[0]);
                    Arrays.sort(bArr);
                    baselineBreath = Math.max(2.5, bArr[Math.max(0, (int) (bArr.length * 0.15))]);
                }
            }

            int triggerDb = noiseFloor + sensitivityOffset;

            // 4. Stage-2 Low-frequency snore check (v7: averaged across 3 sub-windows in 0.25s frame)
            boolean isSnoreFrame = false;
            double[] spec = null;
            if (db >= triggerDb) {
                synchronized (STATE_LOCK) {
                    bk[2] += 1;
                }
                spec = computeBandEnergies(frame, read);
                isSnoreFrame = (spec[0] >= 0.23) || (db >= triggerDb + 7);
            }

            // 5. Continuous snore time tracking
            if (isSnoreFrame) {
                totalSnoreSec += dtSec;
                recentSnoreEvents.addLast(new SnoreEvent(now, db));
                recentShortSnoreTicks.addLast(now);
            }
            long cut90 = now - 90_000L;
            while (!recentSnoreEvents.isEmpty() && recentSnoreEvents.peekFirst().ts < cut90) {
                recentSnoreEvents.removeFirst();
            }
            long cut4 = now - 4_000L;
            while (!recentShortSnoreTicks.isEmpty() && recentShortSnoreTicks.peekFirst() < cut4) {
                recentShortSnoreTicks.removeFirst();
            }

            // 6. Active capture accumulation
            if (isCapturing) {
                short[] copy = Arrays.copyOf(frame, read);
                captureChunks.add(copy);
                captureSamples += read;
                if (db > capturePeakDb) capturePeakDb = db;
                if ("apnea".equals(captureType) && db > captureGaspDb) captureGaspDb = db;

                int curSec = captureSamples / SAMPLE_RATE;
                int tgtSec = captureTargetSamples / SAMPLE_RATE;
                liveCooldownMsg = "apnea".equals(captureType)
                        ? ("⚠️ 무호흡 맥락 저장 (" + curSec + "/" + tgtSec + "초)")
                        : ("🔴 코골이 녹음 (" + curSec + "/" + tgtSec + "초)");

                if (captureSamples >= captureTargetSamples) {
                    finalizeClip(
                            captureChunks, captureType, captureStartTs,
                            capturePeakDb, capturePauseSec, capturePauseStartSec, capturePauseEndSec,
                            capturePreSnoreDb, captureQuietAvgDb, captureGaspDb, captureDropDb,
                            captureApneaConfidence
                    );
                    isCapturing = false;
                    captureChunks.clear();
                    if ("apnea".equals(captureType)) {
                        lastApneaTs = now;
                        lastSnoreClipEndTs = now;
                    } else {
                        lastSnoreClipEndTs = now;
                    }
                    liveMood = "calm";
                    liveStatusMsg = "저장 클립 " + getClipCount() + "건 · 저전력 백그라운드 감시 중";
                }
                continue;
            }

            // 7. Track 2 (Priority): v7 Precision Apnea Detection with Soft-Breathing Exclusion & 50s Pre-Roll
            int minDropDb = apneaDropDb;
            int minSurgeDb = minDropDb >= 20 ? 22 : 18;

            if (gaspCandidate != null) {
                if (db >= gaspCandidate.quietAvgDb + minSurgeDb - 3) {
                    gaspCandidate.ticks++;
                    if (db > gaspCandidate.peakDb) gaspCandidate.peakDb = db;
                    if (spec == null) spec = computeBandEnergies(frame, read);
                    if (spec[2] >= 0.14 || spec[1] >= baselineHf * 2.2) gaspCandidate.hfSpike = true;

                    if (gaspCandidate.ticks >= 2) {
                        int finalPeak = (int) Math.round(gaspCandidate.peakDb);
                        int dropDb = (int) Math.round(gaspCandidate.preSnoreDb - gaspCandidate.quietAvgDb);
                        int surgeDb = (int) Math.round(finalPeak - gaspCandidate.quietAvgDb);
                        boolean strongRecovery = (finalPeak >= gaspCandidate.preSnoreDb - 2) || gaspCandidate.hfSpike;

                        if (dropDb >= minDropDb && surgeDb >= minSurgeDb && strongRecovery && (now - lastApneaTs >= 45_000L)) {
                            // v7 CORE CHECK: Scan the actual recorded silence interval in the ring buffer for soft rhythmic breathing!
                            int pauseOnlySec = Math.min(44, Math.max(8, gaspCandidate.pauseSec));
                            short[] pauseSlice = readRingSliceEndingBefore(ring, ringHead, ringFilled, pauseOnlySec, 1);
                            PauseAnalysis pa = analyzePauseForSoftBreathing(pauseSlice, noiseFloor, baselineBreath);

                            if (!pa.hasSoftBreathing) {
                                int conf = computeApneaConfidence(
                                        gaspCandidate.pauseSec,
                                        dropDb,
                                        surgeDb,
                                        gaspCandidate.hfSpike,
                                        pa.breathPeakCount,
                                        pa.pauseSpreadDb,
                                        gaspCandidate.preSnorePeakDb - noiseFloor,
                                        finalPeak >= gaspCandidate.preSnoreDb
                                );

                                // v7: Grab 8s of pre-pause snoring + entire pause (up to 48s pre-roll) + 10s after gasp!
                                int desiredPreSec = Math.min(48, gaspCandidate.pauseSec + 8);
                                short[] pre = readRingLast(ring, ringHead, ringFilled, desiredPreSec);
                                double actualPreSec = pre.length / (double) SAMPLE_RATE;

                                isCapturing = true;
                                captureType = "apnea";
                                captureChunks.clear();
                                if (pre.length > 0) captureChunks.add(pre);
                                captureSamples = pre.length;
                                captureTargetSamples = (int) Math.round((actualPreSec + 10.0) * SAMPLE_RATE);
                                captureStartTs = now - (long) Math.round(actualPreSec * 1000.0);
                                capturePeakDb = finalPeak;
                                capturePauseSec = gaspCandidate.pauseSec;
                                capturePauseEndSec = (int) Math.round(actualPreSec);
                                capturePauseStartSec = Math.max(0, (int) Math.round(actualPreSec - gaspCandidate.pauseSec));
                                capturePreSnoreDb = (int) Math.round(gaspCandidate.preSnoreDb);
                                captureQuietAvgDb = (int) Math.round(Math.min(gaspCandidate.quietAvgDb, pa.localFloorDb + 1.5));
                                captureGaspDb = finalPeak;
                                captureDropDb = Math.max(dropDb, capturePreSnoreDb - captureQuietAvgDb);
                                captureApneaConfidence = conf;
                                liveMood = "apnea";
                                liveStatusMsg = "무호흡 의심 " + conf + "% 감지 (" + capturePauseSec + "초 정지) · 앞뒤 맥락 저장 중";
                            }
                        }
                        // Reset silence state
                        quietStreakSec = 0; quietDbSum = 0; quietDbCount = 0;
                        preSilenceSnoreDb = 0; preSilenceSnorePeakDb = 0; preSilenceSnoreCount = 0;
                        midSoundTicks = 0; breathHfTicks = 0; gaspCandidate = null;
                        if (isCapturing) continue;
                    }
                } else if (now - gaspCandidate.startedAt > 750) {
                    quietStreakSec = 0; quietDbSum = 0; quietDbCount = 0;
                    preSilenceSnoreDb = 0; preSilenceSnorePeakDb = 0; preSilenceSnoreCount = 0;
                    midSoundTicks = 0; breathHfTicks = 0; gaspCandidate = null;
                }
            } else {
                boolean isTrueSilence = (db <= noiseFloor + 3);
                if (isTrueSilence) {
                    if (quietStreakSec == 0.0) {
                        // v7: Require clear snoring IMMEDIATELY before silence (within 15s, or strong within 25s + recent 10s)
                        long cut15 = now - 15_000L;
                        long cut25 = now - 25_000L;
                        long cut10 = now - 10_000L;
                        double sumPre = 0;
                        int cnt15 = 0, cnt25 = 0, cnt10 = 0;
                        double peakPre = 0;
                        for (SnoreEvent ev : recentSnoreEvents) {
                            if (ev.ts >= cut25) {
                                sumPre += ev.db;
                                cnt25++;
                                if (ev.db > peakPre) peakPre = ev.db;
                            }
                            if (ev.ts >= cut15) cnt15++;
                            if (ev.ts >= cut10) cnt10++;
                        }
                        if ((cnt15 >= 8) || (cnt25 >= 12 && cnt10 >= 4)) {
                            preSilenceSnoreDb = sumPre / Math.max(1, cnt25);
                            preSilenceSnorePeakDb = (int) Math.round(peakPre);
                            preSilenceSnoreCount = cnt25;
                        } else {
                            preSilenceSnoreDb = 0;
                            preSilenceSnorePeakDb = 0;
                            preSilenceSnoreCount = 0;
                        }
                    }

                    if (preSilenceSnoreCount >= 8) {
                        if (quietStreakSec >= 2.0) {
                            double[] hfSp = computeBandEnergies(frame, read);
                            boolean softBreathBand = hfSp[3] > Math.max(baselineBreath * 2.3, baselineBreath + 8.0);
                            boolean softHfExhale = hfSp[1] > Math.max(baselineHf * 2.1, baselineHf + 6.0);
                            if (softHfExhale || softBreathBand) {
                                breathHfTicks++;
                            } else {
                                breathHfTicks = 0;
                            }
                            if (breathHfTicks >= 2) {
                                quietStreakSec = 0; quietDbSum = 0; quietDbCount = 0;
                                preSilenceSnoreDb = 0; preSilenceSnorePeakDb = 0; preSilenceSnoreCount = 0;
                                midSoundTicks = 0; breathHfTicks = 0;
                            }
                        }
                        if (preSilenceSnoreCount >= 8) {
                            quietStreakSec += dtSec;
                            quietDbSum += dbExact;
                            quietDbCount++;
                            midSoundTicks = 0;
                            if (quietStreakSec > 42.0) {
                                quietStreakSec = 0; quietDbSum = 0; quietDbCount = 0;
                                preSilenceSnoreDb = 0; preSilenceSnorePeakDb = 0; preSilenceSnoreCount = 0;
                            }
                        }
                    }
                } else {
                    double quietAvg = quietDbCount > 0 ? (quietDbSum / quietDbCount) : noiseFloor;
                    double dropSoFar = preSilenceSnoreDb - quietAvg;
                    double surgeNow = db - quietAvg;

                    if (quietStreakSec >= apneaMinPauseSec
                            && quietStreakSec <= 42.0
                            && preSilenceSnoreCount >= 8
                            && dropSoFar >= minDropDb
                            && surgeNow >= minSurgeDb
                            && (now - lastApneaTs >= 45_000L)) {
                        if (spec == null) spec = computeBandEnergies(frame, read);
                        GaspCandidate gc = new GaspCandidate();
                        gc.ticks = 1;
                        gc.peakDb = db;
                        gc.hfSpike = (spec[2] >= 0.14 || spec[1] >= baselineHf * 2.2);
                        gc.quietAvgDb = quietAvg;
                        gc.preSnoreDb = preSilenceSnoreDb;
                        gc.preSnorePeakDb = preSilenceSnorePeakDb;
                        gc.pauseSec = (int) Math.round(quietStreakSec);
                        gc.startedAt = now;
                        gaspCandidate = gc;
                    } else if (db > noiseFloor + 4) {
                        midSoundTicks++;
                        if (midSoundTicks >= 2 || db >= triggerDb) {
                            quietStreakSec = 0; quietDbSum = 0; quietDbCount = 0;
                            preSilenceSnoreDb = 0; preSilenceSnorePeakDb = 0; preSilenceSnoreCount = 0;
                            midSoundTicks = 0; breathHfTicks = 0;
                        }
                    }
                }
            }

            // 8. Track 1: General Snore Recording (default: 1 clip per 5 min, 30s long)
            long cooldownMs = snoreCooldownMin * 60_000L;
            long sinceLast = (lastSnoreClipEndTs > 0) ? (now - lastSnoreClipEndTs) : Long.MAX_VALUE;
            if (recentShortSnoreTicks.size() >= 6 && sinceLast >= cooldownMs) {
                short[] pre = readRingLast(ring, ringHead, ringFilled, 5);
                double actualPreSec = pre.length / (double) SAMPLE_RATE;

                isCapturing = true;
                captureType = "snore";
                captureChunks.clear();
                if (pre.length > 0) captureChunks.add(pre);
                captureSamples = pre.length;
                captureTargetSamples = snoreDurationSec * SAMPLE_RATE;
                captureStartTs = now - (long) Math.round(actualPreSec * 1000.0);
                capturePeakDb = db;
                capturePauseSec = 0;
                capturePauseStartSec = 0;
                capturePauseEndSec = 0;
                capturePreSnoreDb = 0;
                captureQuietAvgDb = 0;
                captureGaspDb = 0;
                captureDropDb = 0;
                captureApneaConfidence = 0;
                liveMood = "snoring";
                liveStatusMsg = "코골이 감지 · " + snoreDurationSec + "초 녹음 중 🫧";
                continue;
            }

            if (sinceLast < cooldownMs) {
                long remSec = Math.max(1, (cooldownMs - sinceLast) / 1000L);
                liveCooldownMsg = String.format(Locale.US, "⏳ 다음 일반 녹음 %d:%02d 후 (통계 기록 중)", remSec / 60, remSec % 60);
            } else {
                liveCooldownMsg = "📱 저전력 백그라운드 감시 중 (바닥 " + noiseFloor + "dB)";
            }
        }

        if (isCapturing && captureSamples >= SAMPLE_RATE * 3) {
            finalizeClip(
                    captureChunks, captureType, captureStartTs,
                    capturePeakDb, capturePauseSec, capturePauseStartSec, capturePauseEndSec,
                    capturePreSnoreDb, captureQuietAvgDb, captureGaspDb, captureDropDb,
                    captureApneaConfidence
            );
        }

        try {
            recorder.stop();
        } catch (Exception ignored) {}
        try {
            recorder.release();
        } catch (Exception ignored) {}

        int[] endBat = readBatteryState();
        if (endBat[0] >= 0) {
            currentBattery = endBat[0];
            currentCharging = endBat[1] == 1;
            if (currentCharging) wasCharging = true;
        }
        isRunning = false;
    }

    // v7: Prioritize MIC (full low-end sensitivity & natural gain) over VOICE_RECOGNITION
    private AudioRecord createRecorder() {
        int minBuf = AudioRecord.getMinBufferSize(
                SAMPLE_RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT
        );
        int bufSize = Math.max(minBuf * 2, FRAME_SIZE * 4);
        int[] sources = new int[]{
                MediaRecorder.AudioSource.MIC,
                MediaRecorder.AudioSource.VOICE_RECOGNITION
        };
        for (int src : sources) {
            try {
                AudioRecord rec = new AudioRecord(
                        src, SAMPLE_RATE, AudioFormat.CHANNEL_IN_MONO,
                        AudioFormat.ENCODING_PCM_16BIT, bufSize
                );
                if (rec.getState() == AudioRecord.STATE_INITIALIZED) {
                    return rec;
                }
                rec.release();
            } catch (SecurityException se) {
                return null;
            } catch (Exception ignored) {}
        }
        return null;
    }

    private static short[] readRingLast(short[] ring, int head, int filled, int seconds) {
        if (filled <= 0) return new short[0];
        int n = Math.min(filled, seconds * SAMPLE_RATE);
        short[] out = new short[n];
        int start = (head - n + RING_CAP) % RING_CAP;
        if (start + n <= RING_CAP) {
            System.arraycopy(ring, start, out, 0, n);
        } else {
            int firstPart = RING_CAP - start;
            System.arraycopy(ring, start, out, 0, firstPart);
            System.arraycopy(ring, 0, out, firstPart, n - firstPart);
        }
        return out;
    }

    private static short[] readRingSliceEndingBefore(short[] ring, int head, int filled, int durationSec, int endBeforeSec) {
        int endOffsetSamples = endBeforeSec * SAMPLE_RATE;
        int durSamples = durationSec * SAMPLE_RATE;
        int available = filled - endOffsetSamples;
        if (available <= SAMPLE_RATE * 4) return new short[0];
        int n = Math.min(available, durSamples);
        int endIdx = (head - endOffsetSamples + RING_CAP) % RING_CAP;
        int startIdx = (endIdx - n + RING_CAP) % RING_CAP;
        short[] out = new short[n];
        if (startIdx + n <= RING_CAP) {
            System.arraycopy(ring, startIdx, out, 0, n);
        } else {
            int firstPart = RING_CAP - startIdx;
            System.arraycopy(ring, startIdx, out, 0, firstPart);
            System.arraycopy(ring, 0, out, firstPart, n - firstPart);
        }
        return out;
    }

    /**
     * v7 Soft-Breathing Detector inside candidate silence pause.
     * Detects quiet rhythmic inhale/exhale humps (+3.5dB above pause local floor)
     * or sustained 150~1500Hz soft breathing energy so normal quiet breathing is NOT flagged as apnea.
     */
    private static PauseAnalysis analyzePauseForSoftBreathing(short[] pauseSamples, int noiseFloor, double baselineBreath) {
        int trim = SAMPLE_RATE * 3 / 4; // trim 0.75s at each edge
        if (pauseSamples == null || pauseSamples.length < trim * 2 + FRAME_SIZE * 8) {
            return new PauseAnalysis(false, 0, 2.0, noiseFloor);
        }
        int start = trim;
        int usableLen = pauseSamples.length - trim * 2;
        int subCount = usableLen / FRAME_SIZE;
        if (subCount < 8) {
            return new PauseAnalysis(false, 0, 2.0, noiseFloor);
        }

        double[] dbs = new double[subCount];
        int elevatedBreathFrames = 0;
        short[] tmpFrame = new short[FRAME_SIZE];
        for (int i = 0; i < subCount; i++) {
            int off = start + i * FRAME_SIZE;
            dbs[i] = computeFrameDb(pauseSamples, off, FRAME_SIZE);
            System.arraycopy(pauseSamples, off, tmpFrame, 0, FRAME_SIZE);
            double[] sp = computeBandEnergies(tmpFrame, FRAME_SIZE);
            if (sp[3] >= Math.max(baselineBreath * 2.0, baselineBreath + 6.5)) {
                elevatedBreathFrames++;
            }
        }

        double[] sorted = Arrays.copyOf(dbs, subCount);
        Arrays.sort(sorted);
        double localFloor = sorted[Math.max(0, (int) (subCount * 0.15))];
        double p85 = sorted[Math.min(subCount - 1, (int) (subCount * 0.85))];
        double spreadDb = Math.max(0.0, p85 - localFloor);

        // Smooth with 2-frame moving average to ignore random 0.25s mic jitter
        double[] smooth = new double[subCount];
        smooth[0] = dbs[0];
        for (int i = 1; i < subCount; i++) {
            smooth[i] = 0.5 * (dbs[i - 1] + dbs[i]);
        }

        // Count distinct soft breathing humps >= localFloor + 3.5dB separated by >= 1.5s (6 frames)
        int breathPeaks = 0;
        int lastPeakIdx = -10;
        double peakThresh = localFloor + 3.5;
        for (int i = 1; i < subCount - 1; i++) {
            if (smooth[i] >= peakThresh && smooth[i] >= smooth[i - 1] && smooth[i] >= smooth[i + 1]) {
                if (i - lastPeakIdx >= 6) {
                    breathPeaks++;
                    lastPeakIdx = i;
                }
            }
        }

        double elevatedBreathRatio = elevatedBreathFrames / (double) subCount;
        boolean hasSoftBreathing = (breathPeaks >= 2) || (elevatedBreathRatio >= 0.35);
        return new PauseAnalysis(hasSoftBreathing, breathPeaks, spreadDb, localFloor);
    }

    // v7: 3-window averaged 512-pt FFT returning [lowRatio(90-550Hz), hfAvg(1200-4000Hz), hfRatio, breathBandAvg(150-1500Hz)]
    private static double[] computeBandEnergies(short[] frame, int len) {
        if (len < FFT_SIZE) return new double[]{0, 0, 0, 0};
        int[] offsets;
        if (len >= FFT_SIZE * 4) {
            offsets = new int[]{0, (len - FFT_SIZE) / 2, len - FFT_SIZE};
        } else {
            offsets = new int[]{(len - FFT_SIZE) / 2};
        }

        double sumLowR = 0.0, sumHfAvg = 0.0, sumHfR = 0.0, sumBreathAvg = 0.0;
        double[] re = new double[FFT_SIZE];
        double[] im = new double[FFT_SIZE];

        for (int offset : offsets) {
            for (int i = 0; i < FFT_SIZE; i++) {
                double hann = 0.5 * (1.0 - Math.cos(2.0 * Math.PI * i / (FFT_SIZE - 1)));
                re[i] = (frame[offset + i] / 32768.0) * hann;
                im[i] = 0.0;
            }
            int j = 0;
            for (int i = 1; i < FFT_SIZE; i++) {
                int bit = FFT_SIZE >> 1;
                while ((j & bit) != 0) {
                    j ^= bit;
                    bit >>= 1;
                }
                j ^= bit;
                if (i < j) {
                    double tr = re[i]; re[i] = re[j]; re[j] = tr;
                }
            }
            for (int size = 2; size <= FFT_SIZE; size <<= 1) {
                int half = size >> 1;
                double angle = -2.0 * Math.PI / size;
                double wStepR = Math.cos(angle);
                double wStepI = Math.sin(angle);
                for (int i = 0; i < FFT_SIZE; i += size) {
                    double wR = 1.0, wI = 0.0;
                    for (int k = 0; k < half; k++) {
                        int idx1 = i + k;
                        int idx2 = idx1 + half;
                        double tR = wR * re[idx2] - wI * im[idx2];
                        double tI = wR * im[idx2] + wI * re[idx2];
                        re[idx2] = re[idx1] - tR;
                        im[idx2] = im[idx1] - tI;
                        re[idx1] += tR;
                        im[idx1] += tI;
                        double nextWR = wR * wStepR - wI * wStepI;
                        wI = wR * wStepI + wI * wStepR;
                        wR = nextWR;
                    }
                }
            }

            // Bin width = 31.25 Hz -> 90~550Hz: bins 3..18; 150~1500Hz (breath band): bins 5..48; 1200~4000Hz: bins 38..128
            double lowE = 0.0, hfE = 0.0, breathE = 0.0, totalE = 1e-6;
            int halfN = FFT_SIZE / 2;
            for (int i = 1; i < halfN; i++) {
                double mag = Math.sqrt(re[i] * re[i] + im[i] * im[i]) * 255.0;
                totalE += mag;
                if (i >= 3 && i <= 18) lowE += mag;
                if (i >= 5 && i <= 48) breathE += mag;
                if (i >= 38 && i <= 128) hfE += mag;
            }
            sumLowR += (lowE / totalE);
            sumHfAvg += (hfE / 91.0);
            sumHfR += (hfE / totalE);
            sumBreathAvg += (breathE / 44.0);
        }

        double inv = 1.0 / offsets.length;
        return new double[]{sumLowR * inv, sumHfAvg * inv, sumHfR * inv, sumBreathAvg * inv};
    }

    /**
     * v7 Apnea Confidence % (50% ~ 99%):
     * Prioritizes crisp "loud snoring -> abrupt flat silence -> explosive recovery gasp" patterns
     * rather than giving artificially high scores just for long quiet duration.
     */
    public static int computeApneaConfidence(
            int pauseSec, int dropDb, int surgeDb, boolean hfSpike,
            int breathPeakCount, double pauseSpreadDb, int preSnoreMarginDb, boolean gaspExceedsPre
    ) {
        // 1. Pre-snore cutoff & sharp drop (0 ~ 35 pts)
        double dropScore = Math.min(28.0, Math.max(8.0, 12.0 + Math.max(0, dropDb - 15) * 1.15));
        double preStrengthBonus = Math.min(7.0, Math.max(0.0, (preSnoreMarginDb - 12) * 0.5));

        // 2. Silence purity / flatness inside pause (0 ~ 25 pts)
        double flatScore = Math.max(8.0, Math.min(25.0, 25.0 - Math.max(0.0, pauseSpreadDb - 1.8) * 3.5));
        if (breathPeakCount > 0) flatScore -= (breathPeakCount * 6.0);
        flatScore = Math.max(4.0, flatScore);

        // 3. Explosive recovery gasp & resumption (0 ~ 28 pts)
        double surgeScore = Math.min(18.0, Math.max(6.0, 8.0 + Math.max(0, surgeDb - 18) * 0.85));
        double gaspBonus = (gaspExceedsPre ? 5.0 : 0.0) + (hfSpike ? 5.0 : 0.0);

        // 4. Pause duration sweet spot (0 ~ 12 pts) — 12~26s is classic apnea; 30s+ doesn't inflate score artificially
        double durScore;
        if (pauseSec < 12) durScore = 7.5;
        else if (pauseSec <= 26) durScore = 9.0 + Math.min(3.0, (pauseSec - 12) * 0.25);
        else durScore = 8.0;

        double total = dropScore + preStrengthBonus + flatScore + surgeScore + gaspBonus + durScore;
        return (int) Math.round(Math.max(50.0, Math.min(99.0, total)));
    }

    private void finalizeClip(
            List<short[]> chunks, String type, long clipStartTs,
            double peakDb, int pauseSec, int pauseStartSec, int pauseEndSec,
            int preSnoreDb, int quietAvgDb, int gaspDb, int dropDb, int apneaConfidence
    ) {
        int total = 0;
        for (short[] c : chunks) total += c.length;
        if (total < SAMPLE_RATE * 2) return;

        short[] merged = new short[total];
        int pos = 0;
        for (short[] c : chunks) {
            System.arraycopy(c, 0, merged, pos, c.length);
            pos += c.length;
        }

        File clipsDir = new File(getFilesDir(), "clips");
        if (!clipsDir.exists()) clipsDir.mkdirs();
        String clipId = "nclip_" + clipStartTs + "_" + (int) (Math.random() * 900 + 100);
        File outFile = new File(clipsDir, clipId + ".wav");

        if (!writeWav16kMono(outFile, merged)) return;

        int[] wave = computeWaveform(merged, 32);
        int durationSec = Math.max(2, Math.round(total / (float) SAMPLE_RATE));
        String timeStr = new SimpleDateFormat("HH:mm", Locale.US).format(new Date(clipStartTs));
        int minuteOffset = Math.max(1, (int) Math.round((clipStartTs - startTs) / 60_000.0));

        try {
            JSONObject obj = new JSONObject();
            obj.put("id", clipId);
            obj.put("timeStr", timeStr);
            obj.put("minuteOffset", minuteOffset);
            obj.put("type", type);
            obj.put("durationSec", durationSec);
            obj.put("pauseSec", pauseSec);
            obj.put("pauseStartSec", pauseStartSec);
            obj.put("pauseEndSec", pauseEndSec);
            obj.put("peakDb", Math.round(peakDb));
            obj.put("preSnoreDb", preSnoreDb);
            obj.put("quietAvgDb", quietAvgDb);
            obj.put("gaspDb", gaspDb);
            obj.put("dropDb", dropDb);
            obj.put("apneaConfidence", apneaConfidence);
            obj.put("filePath", outFile.getAbsolutePath());
            JSONArray waveArr = new JSONArray();
            for (int v : wave) waveArr.put(v);
            obj.put("waveform", waveArr);

            synchronized (STATE_LOCK) {
                savedClips.add(obj);
            }
        } catch (Exception ignored) {}
    }

    private static boolean writeWav16kMono(File file, short[] samples) {
        int dataSize = samples.length * 2;
        try (FileOutputStream out = new FileOutputStream(file)) {
            ByteBuffer header = ByteBuffer.allocate(44).order(ByteOrder.LITTLE_ENDIAN);
            header.put("RIFF".getBytes());
            header.putInt(36 + dataSize);
            header.put("WAVE".getBytes());
            header.put("fmt ".getBytes());
            header.putInt(16);
            header.putShort((short) 1);
            header.putShort((short) 1);
            header.putInt(SAMPLE_RATE);
            header.putInt(SAMPLE_RATE * 2);
            header.putShort((short) 2);
            header.putShort((short) 16);
            header.put("data".getBytes());
            header.putInt(dataSize);
            out.write(header.array());

            ByteBuffer pcm = ByteBuffer.allocate(dataSize).order(ByteOrder.LITTLE_ENDIAN);
            for (short s : samples) pcm.putShort(s);
            out.write(pcm.array());
            return true;
        } catch (Exception e) {
            return false;
        }
    }

    private static int[] computeWaveform(short[] samples, int bars) {
        int[] out = new int[bars];
        int step = Math.max(1, samples.length / bars);
        double[] raw = new double[bars];
        double maxRms = 1.0;
        for (int b = 0; b < bars; b++) {
            int s = b * step;
            int e = Math.min(samples.length, s + step);
            double sum = 0.0;
            for (int i = s; i < e; i++) {
                double v = samples[i];
                sum += v * v;
            }
            raw[b] = Math.sqrt(sum / Math.max(1, e - s));
            if (raw[b] > maxRms) maxRms = raw[b];
        }
        for (int b = 0; b < bars; b++) {
            out[b] = (int) Math.max(8, Math.min(100, Math.round((raw[b] / maxRms) * 100.0)));
        }
        return out;
    }

    public static int getClipCount() {
        synchronized (STATE_LOCK) {
            return savedClips.size();
        }
    }

    public static JSONArray buildHypnogram() {
        JSONArray arr = new JSONArray();
        synchronized (STATE_LOCK) {
            if (activityBuckets.size() < 4) {
                int[] fallback = new int[]{3, 1, 0, 0, 1, 2, 1, 0, 1, 2, 1, 3};
                for (int v : fallback) arr.put(v);
                return arr;
            }
            int points = 24;
            int n = activityBuckets.size();
            for (int i = 0; i < points; i++) {
                if (i == 0 || i == points - 1) {
                    arr.put(3);
                    continue;
                }
                int idx = Math.min(n - 1, (int) ((i / (double) points) * n));
                int[] b = activityBuckets.get(idx);
                double loudRatio = b[2] / (double) Math.max(1, b[1]);
                if (loudRatio > 0.32) arr.put(2);
                else if (loudRatio > 0.13) arr.put(1);
                else arr.put(0);
            }
        }
        return arr;
    }

    public static JSONObject buildFinalSessionJson() {
        JSONObject res = new JSONObject();
        try {
            res.put("startTs", startTs);
            res.put("endTs", System.currentTimeMillis());
            res.put("totalSnoreSec", Math.round(totalSnoreSec));
            res.put("maxDb", Math.round(maxDb));
            res.put("startBattery", startBattery);
            res.put("endBattery", currentBattery);
            res.put("startCharging", startCharging);
            res.put("endCharging", currentCharging);
            res.put("wasCharging", wasCharging);
            res.put("hypnogram", buildHypnogram());
            JSONArray clipArr = new JSONArray();
            synchronized (STATE_LOCK) {
                for (JSONObject c : savedClips) clipArr.put(c);
            }
            res.put("clips", clipArr);
        } catch (Exception ignored) {}
        return res;
    }

    @Override
    public void onDestroy() {
        stopRequested = true;
        if (workerThread != null) {
            try {
                workerThread.join(1500);
            } catch (InterruptedException ignored) {}
            workerThread = null;
        }
        isRunning = false;
        if (wakeLock != null && wakeLock.isHeld()) {
            try {
                wakeLock.release();
            } catch (Exception ignored) {}
        }
        wakeLock = null;
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
