(() => {
  'use strict';

  // =========================================================
  // 1. CONSTANTS & DEFAULT DATA
  // =========================================================
  const STORAGE_KEY = 'sumgyeol_sheep_v1';
  const DRAFT_KEY = 'sumgyeol_sheep_active_draft_v4';

  function withTimeout(promise, ms = 1200, fallback = null) {
    let timer;
    return Promise.race([
      Promise.resolve(promise).catch(() => fallback),
      new Promise((resolve) => { timer = setTimeout(() => resolve(fallback), ms); })
    ]).finally(() => clearTimeout(timer));
  }

  function setText(id, text) {
    const el = document.getElementById(id);
    if (el) el.textContent = text;
  }

  function getNativeSnorePlugin() {
    try {
      if (
        window.Capacitor &&
        typeof window.Capacitor.isNativePlatform === 'function' &&
        window.Capacitor.isNativePlatform() &&
        window.Capacitor.Plugins &&
        window.Capacitor.Plugins.SnoreMonitor
      ) {
        return window.Capacitor.Plugins.SnoreMonitor;
      }
    } catch (e) {}
    return null;
  }

  // v7 Compute Apnea Suspected Probability / Accuracy % (50% ~ 99%)
  // Prioritizes crisp "loud snoring -> abrupt flat silence -> explosive gasp" patterns
  function computeApneaConfidence({
    pauseSec = 10,
    dropDb = 15,
    surgeDb = 18,
    hfSpike = false,
    breathPeakCount = 0,
    pauseSpreadDb = 2.0,
    preSnoreMarginDb = 20,
    gaspExceedsPre = false
  }) {
    const dropScore = Math.min(28, Math.max(8, 12 + Math.max(0, dropDb - 15) * 1.15));
    const preStrengthBonus = Math.min(7, Math.max(0, (preSnoreMarginDb - 12) * 0.5));
    let flatScore = Math.max(8, Math.min(25, 25 - Math.max(0, pauseSpreadDb - 1.8) * 3.5));
    if (breathPeakCount > 0) flatScore = Math.max(4, flatScore - breathPeakCount * 6);
    const surgeScore = Math.min(18, Math.max(6, 8 + Math.max(0, surgeDb - 18) * 0.85));
    const gaspBonus = (gaspExceedsPre ? 5 : 0) + (hfSpike ? 5 : 0);
    let durScore = 7.5;
    if (pauseSec >= 12 && pauseSec <= 26) durScore = 9 + Math.min(3, (pauseSec - 12) * 0.25);
    else if (pauseSec > 26) durScore = 8;
    const total = dropScore + preStrengthBonus + flatScore + surgeScore + gaspBonus + durScore;
    return Math.round(Math.max(50, Math.min(99, total)));
  }

  function getApneaConfidence(clip) {
    if (!clip || clip.type !== 'apnea') return 0;
    if (typeof clip.apneaConfidence === 'number' && clip.apneaConfidence > 0) {
      return Math.round(Math.max(50, Math.min(99, clip.apneaConfidence)));
    }
    const pauseSec = Number(clip.pauseSec || 10);
    const quiet = Number(clip.quietAvgDb || 24);
    const pre = Number(clip.preSnoreDb || (quiet + 18));
    const gasp = Number(clip.gaspDb || clip.peakDb || (quiet + 22));
    const dropDb = Number(clip.dropDb || Math.max(15, pre - quiet));
    const surgeDb = Math.max(18, gasp - quiet);
    return computeApneaConfidence({
      pauseSec,
      dropDb,
      surgeDb,
      hfSpike: !!clip.hfSpike,
      gaspExceedsPre: gasp >= pre
    });
  }

  // Sort clips:
  // 1) Starred (★) ALWAYS at the very top (among starred: apnea highest % -> snore highest dB)
  // 2) Active Suspected Apnea clips sorted by apneaConfidence (%) DESCENDING (most accurate case first!)
  // 3) Active General Snore clips sorted by peakDb DESCENDING
  // 4) Excluded clips at the very bottom
  function sortReportClips(clips) {
    return [...(clips || [])].sort((a, b) => {
      const aStar = a.starred ? 1 : 0;
      const bStar = b.starred ? 1 : 0;
      if (aStar !== bStar) return bStar - aStar;

      const aEx = a.excluded ? 1 : 0;
      const bEx = b.excluded ? 1 : 0;
      if (aEx !== bEx) return aEx - bEx;

      const aAp = a.type === 'apnea' ? 1 : 0;
      const bAp = b.type === 'apnea' ? 1 : 0;
      if (aAp !== bAp) return bAp - aAp;

      if (aAp && bAp) {
        const confDiff = getApneaConfidence(b) - getApneaConfidence(a);
        if (confDiff !== 0) return confDiff;
      }

      const dbDiff = (b.peakDb || 0) - (a.peakDb || 0);
      if (dbDiff !== 0) return dbDiff;
      return (a.minuteOffset || 0) - (b.minuteOffset || 0);
    });
  }
  const DB_NAME = 'SumgyeolAudioDB';
  const DB_STORE = 'clips';
  const PCM_RATE = 16000;
  const RING_SECONDS = 50; // v7: 50s @ 16kHz Int16 = ~1.6MB RAM (preserves 8s pre-snore even for 30s+ pauses)

  const DEFAULT_TAGS = [
    { id: 'rem_dilator', category: 'remedy', name: '비강확장기', emoji: '👃', custom: false },
    { id: 'rem_strip', category: 'remedy', name: '코 확장 테이프', emoji: '🩹', custom: false },
    { id: 'rem_mouth', category: 'remedy', name: '입막음 테이프', emoji: '🤐', custom: false },
    { id: 'rem_side', category: 'remedy', name: '옆으로 자기', emoji: '🛌', custom: false },
    { id: 'rem_pillow', category: 'remedy', name: '경추·높은 베개', emoji: '☁️', custom: false },
    { id: 'rem_humid', category: 'remedy', name: '가습기', emoji: '💧', custom: false },
    { id: 'life_alcohol', category: 'lifestyle', name: '음주', emoji: '🍺', custom: false },
    { id: 'life_late', category: 'lifestyle', name: '야식', emoji: '🍜', custom: false },
    { id: 'life_tired', category: 'lifestyle', name: '피로·과로', emoji: '😮‍💨', custom: false },
    { id: 'life_rhinitis', category: 'lifestyle', name: '비염·코막힘', emoji: '🤧', custom: false },
    { id: 'life_caffeine', category: 'lifestyle', name: '오후 카페인', emoji: '☕', custom: false },
    { id: 'life_workout', category: 'lifestyle', name: '저녁 운동', emoji: '🏃', custom: false },
    { id: 'env_partner', category: 'environment', name: '동침자 있음', emoji: '👥', custom: false },
    { id: 'env_dry', category: 'environment', name: '건조한 방', emoji: '🌵', custom: false },
    { id: 'env_ac', category: 'environment', name: '에어컨·선풍기', emoji: '🌬️', custom: false }
  ];

  const CATEGORY_LABELS = {
    remedy: '✨ 시도한 코골이 해결책',
    lifestyle: '🌿 생활 · 신체 요인',
    environment: '🏠 수면 환경'
  };

  const QUICK_SUGGESTIONS = {
    remedy: [
      { emoji: '🦷', name: '구강장치' },
      { emoji: '🚿', name: '코 세척' },
      { emoji: '💊', name: '비염약 복용' },
      { emoji: '💨', name: '양압기(CPAP)' },
      { emoji: '🧴', name: '비강 스프레이' }
    ],
    lifestyle: [
      { emoji: '🤒', name: '감기 기운' },
      { emoji: '😣', name: '스트레스' },
      { emoji: '🧂', name: '짠 음식' },
      { emoji: '⚖️', name: '체중 변화' }
    ],
    environment: [
      { emoji: '✈️', name: '여행·외박' },
      { emoji: '🐶', name: '반려동물' },
      { emoji: '🪟', name: '창문 열기' }
    ]
  };

  const EMOJI_CHOICES = ['👃', '🦷', '🚿', '💊', '💨', '🩹', '☁️', '💧', '🍺', '🍜', '🤧', '☕', '🏃', '🌙', '⭐', '🏷️'];

  const DEFAULT_SETTINGS = {
    sensitivityOffset: 11,
    autoBlackout: true,
    snoreCooldownMin: 5,
    snoreDurationSec: 30,
    apneaMinPauseSec: 10,
    apneaDropDb: 15
  };

  // =========================================================
  // 2. INDEXEDDB AUDIO CLIP STORE
  // =========================================================
  const ClipStore = {
    db: null,
    async open() {
      if (this.db) return this.db;
      return new Promise((resolve, reject) => {
        const req = indexedDB.open(DB_NAME, 1);
        req.onupgradeneeded = (e) => {
          const db = e.target.result;
          if (!db.objectStoreNames.contains(DB_STORE)) {
            db.createObjectStore(DB_STORE, { keyPath: 'id' });
          }
        };
        req.onsuccess = (e) => { this.db = e.target.result; resolve(this.db); };
        req.onerror = () => reject(req.error);
      });
    },
    async save(id, blob, meta = {}) {
      try {
        const db = await this.open();
        return new Promise((resolve, reject) => {
          const tx = db.transaction(DB_STORE, 'readwrite');
          tx.objectStore(DB_STORE).put({ id, blob, size: blob.size, createdAt: Date.now(), ...meta });
          tx.oncomplete = () => resolve(true);
          tx.onerror = () => reject(tx.error);
        });
      } catch (e) { return false; }
    },
    async get(id) {
      try {
        const db = await this.open();
        return new Promise((resolve) => {
          const tx = db.transaction(DB_STORE, 'readonly');
          const req = tx.objectStore(DB_STORE).get(id);
          req.onsuccess = () => resolve(req.result || null);
          req.onerror = () => resolve(null);
        });
      } catch (e) { return null; }
    },
    async getStats() {
      try {
        const db = await this.open();
        return new Promise((resolve) => {
          const tx = db.transaction(DB_STORE, 'readonly');
          const req = tx.objectStore(DB_STORE).getAll();
          req.onsuccess = () => {
            const list = req.result || [];
            const bytes = list.reduce((a, b) => a + (b.size || 0), 0);
            resolve({ count: list.length, bytes });
          };
          req.onerror = () => resolve({ count: 0, bytes: 0 });
        });
      } catch (e) { return { count: 0, bytes: 0 }; }
    },
    async deleteMany(ids) {
      if (!ids || !ids.length) return 0;
      try {
        const db = await this.open();
        return new Promise((resolve) => {
          const tx = db.transaction(DB_STORE, 'readwrite');
          const store = tx.objectStore(DB_STORE);
          ids.forEach((id) => store.delete(id));
          tx.oncomplete = () => resolve(ids.length);
          tx.onerror = () => resolve(0);
        });
      } catch (e) { return 0; }
    },
    async clearUnstarred(starredIds) {
      try {
        const db = await this.open();
        return new Promise((resolve) => {
          const tx = db.transaction(DB_STORE, 'readwrite');
          const store = tx.objectStore(DB_STORE);
          const req = store.getAllKeys();
          req.onsuccess = () => {
            let removed = 0;
            (req.result || []).forEach((key) => {
              if (!starredIds.has(key)) {
                store.delete(key);
                removed++;
              }
            });
            tx.oncomplete = () => resolve(removed);
          };
        });
      } catch (e) { return 0; }
    }
  };

  // =========================================================
  // 3. PCM WAV ENCODER & WAVEFORM ANALYZER
  // =========================================================
  function encodeWav16kMono(int16Samples, sampleRate = PCM_RATE) {
    const dataBytes = int16Samples.length * 2;
    const buffer = new ArrayBuffer(44 + dataBytes);
    const view = new DataView(buffer);

    const writeStr = (offset, str) => {
      for (let i = 0; i < str.length; i++) view.setUint8(offset + i, str.charCodeAt(i));
    };

    writeStr(0, 'RIFF');
    view.setUint32(4, 36 + dataBytes, true);
    writeStr(8, 'WAVE');
    writeStr(12, 'fmt ');
    view.setUint32(16, 16, true);           // PCM chunk size
    view.setUint16(20, 1, true);            // PCM format
    view.setUint16(22, 1, true);            // Mono
    view.setUint32(24, sampleRate, true);   // Sample rate
    view.setUint32(28, sampleRate * 2, true); // Byte rate
    view.setUint16(32, 2, true);            // Block align
    view.setUint16(34, 16, true);           // Bits per sample
    writeStr(36, 'data');
    view.setUint32(40, dataBytes, true);

    const out = new Int16Array(buffer, 44);
    out.set(int16Samples);
    return new Blob([buffer], { type: 'audio/wav' });
  }

  function computeWaveformBars(int16Samples, barCount = 32) {
    if (!int16Samples || !int16Samples.length) return [];
    const step = Math.max(1, Math.floor(int16Samples.length / barCount));
    const rawRms = [];
    let maxRms = 1;

    for (let b = 0; b < barCount; b++) {
      const start = b * step;
      const end = Math.min(int16Samples.length, start + step);
      let sumSq = 0;
      for (let i = start; i < end; i++) {
        const s = int16Samples[i];
        sumSq += s * s;
      }
      const rms = Math.sqrt(sumSq / Math.max(1, end - start));
      rawRms.push(rms);
      if (rms > maxRms) maxRms = rms;
    }

    return rawRms.map((r) => Math.max(8, Math.min(100, Math.round((r / maxRms) * 100))));
  }

  function mergeInt16Chunks(chunks) {
    let total = 0;
    for (let i = 0; i < chunks.length; i++) total += chunks[i].length;
    const out = new Int16Array(total);
    let offset = 0;
    for (let i = 0; i < chunks.length; i++) {
      out.set(chunks[i], offset);
      offset += chunks[i].length;
    }
    return out;
  }

  // =========================================================
  // 4. BATTERY API HELPER
  // =========================================================
  async function readBatterySnapshot(timeoutMs = 1200) {
    try {
      if (typeof navigator.getBattery !== 'function') return null;
      const b = await withTimeout(navigator.getBattery(), timeoutMs, null);
      if (!b || typeof b.level !== 'number') return null;
      return {
        level: Math.round(b.level * 100),
        charging: !!b.charging,
        manager: b
      };
    } catch (e) {
      return null;
    }
  }

  function formatBatteryBadge(bat) {
    if (!bat || bat.startLevel == null || bat.endLevel == null) return '';
    const diff = bat.endLevel - bat.startLevel;
    if (diff < 0) {
      const rate = bat.drainPerHour ? ` (시간당 ${bat.drainPerHour}%)` : '';
      return `🔋 배터리 ${bat.startLevel}% → ${bat.endLevel}% (${diff}%${rate})`;
    }
    if (diff > 0 || bat.wasCharging) {
      return `⚡ 충전 중 측정 (${bat.startLevel}% → ${bat.endLevel}%)`;
    }
    return `🔋 배터리 ${bat.startLevel}% → ${bat.endLevel}% (변동 없음)`;
  }

  // =========================================================
  // 5. DATE & MATH HELPERS
  // =========================================================
  const fmtDate = (d) => {
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  };

  const parseDate = (str) => {
    const [y, m, d] = str.split('-').map(Number);
    return new Date(y, m - 1, d);
  };

  const addDays = (d, n) => {
    const c = new Date(d.getFullYear(), d.getMonth(), d.getDate());
    c.setDate(c.getDate() + n);
    return c;
  };

  const fmtMinToHM = (min) => {
    const h = Math.floor(min / 60);
    const m = min % 60;
    return `${h}시간 ${m}분`;
  };

  const fmtMinShort = (min) => `${Math.floor(min / 60)}h ${min % 60}m`;

  const fmtSecMS = (sec) => {
    const s = Math.max(0, Math.floor(sec || 0));
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  };

  const dayOfWeekKr = (str) => ['일', '월', '화', '수', '목', '금', '토'][parseDate(str).getDay()];

  function showToast(msg) {
    const el = document.getElementById('toast');
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(showToast._t);
    showToast._t = setTimeout(() => el.classList.remove('show'), 2600);
  }

  function seededRand(seed) {
    let s = seed % 2147483647;
    if (s <= 0) s += 2147483646;
    return () => {
      s = (s * 16807) % 2147483647;
      return (s - 1) / 2147483646;
    };
  }

  // =========================================================
  // 6. ADORABLE SHEEP SVG RENDERER
  // =========================================================
  function renderSheepSvg(mood = 'calm', size = 160) {
    const isSnore = mood === 'snoring';
    const isApnea = mood === 'apnea';
    const isRefreshed = mood === 'refreshed';

    const eyes = isRefreshed
      ? `<path d="M72 95 Q80 85 88 95" stroke="#F7F4EB" stroke-width="4.2" stroke-linecap="round" fill="none"/>
         <path d="M112 95 Q120 85 128 95" stroke="#F7F4EB" stroke-width="4.2" stroke-linecap="round" fill="none"/>`
      : isApnea
      ? `<path d="M72 96 Q80 101 88 94" stroke="#F7F4EB" stroke-width="3.8" stroke-linecap="round" fill="none"/>
         <path d="M112 94 Q120 101 128 96" stroke="#F7F4EB" stroke-width="3.8" stroke-linecap="round" fill="none"/>
         <path d="M73 86 L86 89" stroke="#FFC0C0" stroke-width="2.5" stroke-linecap="round"/>
         <path d="M127 86 L114 89" stroke="#FFC0C0" stroke-width="2.5" stroke-linecap="round"/>`
      : `<path d="M72 94 Q80 103 88 94" stroke="#F7F4EB" stroke-width="4.2" stroke-linecap="round" fill="none"/>
         <path d="M112 94 Q120 103 128 94" stroke="#F7F4EB" stroke-width="4.2" stroke-linecap="round" fill="none"/>`;

    const mouth = isRefreshed
      ? `<path d="M92 108 Q100 118 108 108" stroke="#F7F4EB" stroke-width="3.8" stroke-linecap="round" fill="none"/>`
      : isApnea
      ? `<ellipse cx="100" cy="112" rx="6" ry="5" fill="#FF9E9E" opacity="0.8"/>`
      : `<path d="M93 110 Q100 116 107 110" stroke="#F7F4EB" stroke-width="3.5" stroke-linecap="round" fill="none"/>`;

    const extras = isSnore
      ? `<g class="sleep-bubble">
           <circle cx="114" cy="121" r="10" fill="#9AA8FF" fill-opacity="0.38" stroke="#DCE3FF" stroke-width="2"/>
           <circle cx="111" cy="118" r="2.6" fill="#FFFFFF" opacity="0.85"/>
         </g>
         <text x="142" y="60" fill="#FFE79B" font-size="14" font-weight="800" class="zzz-float">Zzz</text>`
      : isRefreshed
      ? `<g stroke="#FFE79B" stroke-width="3" stroke-linecap="round" opacity="0.9">
           <line x1="100" y1="16" x2="100" y2="28"/>
           <line x1="142" y1="28" x2="134" y2="38"/>
           <line x1="58" y1="28" x2="66" y2="38"/>
         </g>`
      : isApnea
      ? `<circle cx="152" cy="54" r="12" fill="#FF8A8A"/>
         <text x="152" y="59" text-anchor="middle" fill="#1A0B0B" font-size="15" font-weight="900">!</text>`
      : `<text x="144" y="64" fill="#B6C2FF" font-size="12" font-weight="700" class="zzz-float">✦</text>`;

    return `
      <svg width="${size}" height="${size}" viewBox="0 0 200 190" fill="none" xmlns="http://www.w3.org/2000/svg">
        <ellipse cx="100" cy="158" rx="64" ry="18" fill="#9AA8FF" fill-opacity="0.16"/>
        <g fill="#F7F4EB">
          <circle cx="100" cy="64" r="32"/>
          <circle cx="64" cy="80" r="28"/>
          <circle cx="136" cy="80" r="28"/>
          <circle cx="58" cy="116" r="27"/>
          <circle cx="142" cy="116" r="27"/>
          <circle cx="80" cy="136" r="28"/>
          <circle cx="120" cy="136" r="28"/>
          <circle cx="100" cy="104" r="44"/>
        </g>
        <ellipse cx="52" cy="96" rx="14" ry="8" transform="rotate(-24 52 96)" fill="#3E3A4D"/>
        <ellipse cx="148" cy="96" rx="14" ry="8" transform="rotate(24 148 96)" fill="#3E3A4D"/>
        <ellipse cx="100" cy="102" rx="38" ry="33" fill="#3E3A4D"/>
        <circle cx="86" cy="72" r="12" fill="#F7F4EB"/>
        <circle cx="100" cy="68" r="14" fill="#F7F4EB"/>
        <circle cx="114" cy="72" r="12" fill="#F7F4EB"/>
        <ellipse cx="76" cy="108" rx="7.5" ry="4.5" fill="#FFA8B8" opacity="0.58"/>
        <ellipse cx="124" cy="108" rx="7.5" ry="4.5" fill="#FFA8B8" opacity="0.58"/>
        ${eyes}
        ${mouth}
        ${extras}
      </svg>`;
  }

  function renderMiniSheepBadge(score) {
    const bg = score <= 30 ? '#7CE0C3' : score <= 60 ? '#FFC875' : '#FF8A8A';
    const expr = score <= 30
      ? `<path d="M10 15 Q12.5 17.5 15 15" stroke="#F7F4EB" stroke-width="1.5" stroke-linecap="round" fill="none"/>
         <path d="M19 15 Q21.5 17.5 24 15" stroke="#F7F4EB" stroke-width="1.5" stroke-linecap="round" fill="none"/>`
      : score <= 60
      ? `<circle cx="12.5" cy="15.5" r="1.2" fill="#F7F4EB"/><circle cx="21.5" cy="15.5" r="1.2" fill="#F7F4EB"/>
         <circle cx="21" cy="21" r="2.8" fill="#9AA8FF" stroke="#fff" stroke-width="0.8"/>`
      : `<path d="M10 14 L14 16" stroke="#FFB8B8" stroke-width="1.4" stroke-linecap="round"/>
         <path d="M24 14 L20 16" stroke="#FFB8B8" stroke-width="1.4" stroke-linecap="round"/>
         <ellipse cx="17" cy="20" rx="2.3" ry="1.8" fill="#FFB8B8"/>`;
    return `
      <svg width="28" height="28" viewBox="0 0 34 34">
        <circle cx="17" cy="17" r="15" fill="${bg}" fill-opacity="0.22" stroke="${bg}" stroke-width="1.4"/>
        <circle cx="17" cy="12" r="6" fill="#F7F4EB"/>
        <circle cx="11" cy="16" r="5" fill="#F7F4EB"/>
        <circle cx="23" cy="16" r="5" fill="#F7F4EB"/>
        <circle cx="17" cy="21" r="6" fill="#F7F4EB"/>
        <ellipse cx="17" cy="17" rx="8.5" ry="7" fill="#3E3A4D"/>
        <circle cx="17" cy="10.5" r="3" fill="#F7F4EB"/>
        ${expr}
      </svg>`;
  }

  // =========================================================
  // 7. SAMPLE 1-YEAR DATA GENERATOR
  // =========================================================
  function generateSampleSessions() {
    const rand = seededRand(20261122);
    const today = new Date();
    const sessions = [];
    for (let offset = 365; offset >= 1; offset--) {
      if (rand() < 0.12) continue;
      const d = addDays(today, -offset);
      const dateStr = fmtDate(d);
      const progress = (365 - offset) / 365;

      const tags = [];
      if (rand() < 0.16 + progress * 0.34) tags.push('rem_dilator');
      if (rand() < 0.14 + progress * 0.16) tags.push('rem_side');
      if (rand() < 0.18) tags.push('rem_humid');
      if (rand() < 0.12) tags.push('rem_strip');
      if (rand() < 0.17) tags.push('life_alcohol');
      if (rand() < 0.22) tags.push('life_tired');
      if (rand() < 0.14) tags.push('life_rhinitis');
      if (rand() < 0.15) tags.push('life_late');

      let baseScore = 54 - progress * 16 + (rand() * 20 - 10);
      if (tags.includes('rem_dilator')) baseScore -= 14;
      if (tags.includes('rem_side')) baseScore -= 9;
      if (tags.includes('rem_strip')) baseScore -= 7;
      if (tags.includes('rem_humid')) baseScore -= 4;
      if (tags.includes('life_alcohol')) baseScore += 19;
      if (tags.includes('life_tired')) baseScore += 10;
      if (tags.includes('life_rhinitis')) baseScore += 13;
      if (tags.includes('life_late')) baseScore += 7;

      const score = Math.round(Math.max(8, Math.min(94, baseScore)));
      const totalSleepMin = Math.round(355 + rand() * 125);
      const snoreMin = Math.round((score / 100) * totalSleepMin * (0.22 + rand() * 0.08));
      const maxDb = Math.round(46 + (score / 100) * 28 + rand() * 5);
      const apneaCount = score > 62 ? Math.floor(2 + rand() * 6) : score > 45 && rand() < 0.45 ? Math.floor(1 + rand() * 3) : 0;

      const hypnogram = [];
      for (let i = 0; i < 24; i++) {
        if (i === 0 || i === 23) hypnogram.push(3);
        else {
          const cycle = (i % 6);
          if (cycle === 1 || cycle === 2) hypnogram.push(0);
          else if (cycle === 4) hypnogram.push(2);
          else if (rand() < 0.08) hypnogram.push(3);
          else hypnogram.push(1);
        }
      }

      const clipTotal = Math.max(3, Math.min(8, Math.round(score / 12)));
      const clips = [];
      let apLeft = apneaCount;
      for (let c = 0; c < clipTotal; c++) {
        const isAp = apLeft > 0 && (c % 2 === 0 || clipTotal - c <= apLeft);
        if (isAp) apLeft--;
        const minuteOffset = Math.round(((c + 0.5) / clipTotal) * totalSleepMin);
        const hr = (23 + Math.floor((30 + minuteOffset) / 60)) % 24;
        const mn = (30 + minuteOffset) % 60;
        const timeStr = `${String(hr).padStart(2, '0')}:${String(mn).padStart(2, '0')}`;
        const pauseSec = isAp ? Math.round(11 + rand() * 6) : 0;
        const peakVal = isAp ? Math.min(79, maxDb) : Math.round(maxDb - rand() * 10);
        const quietVal = isAp ? Math.round(31 + rand() * 4) : 0;
        const preVal = isAp ? Math.max(quietVal + 18, Math.round(peakVal - 4 - rand() * 4)) : 0;
        clips.push({
          id: `sample_${dateStr}_${c}`,
          timeStr,
          minuteOffset,
          type: isAp ? 'apnea' : 'snore',
          durationSec: isAp ? 35 : 30,
          pauseSec,
          pauseStartSec: isAp ? Math.max(4, 25 - pauseSec) : 0,
          pauseEndSec: isAp ? 25 : 0,
          peakDb: peakVal,
          preSnoreDb: preVal,
          quietAvgDb: quietVal,
          gaspDb: isAp ? peakVal : 0,
          dropDb: isAp ? (preVal - quietVal) : 0,
          apneaConfidence: isAp
            ? computeApneaConfidence({
                pauseSec,
                dropDb: preVal - quietVal,
                surgeDb: peakVal - quietVal,
                hfSpike: rand() > 0.35
              })
            : 0,
          excluded: false,
          starred: false,
          hasAudioBlob: false
        });
      }

      sessions.push({
        id: `sess_${dateStr}`,
        date: dateStr,
        startTime: '23:30',
        endTime: `${String((23 + Math.floor((30 + totalSleepMin) / 60)) % 24).padStart(2, '0')}:${String((30 + totalSleepMin) % 60).padStart(2, '0')}`,
        totalSleepMin,
        snoreMin,
        snoreScore: score,
        maxDb,
        apneaCount,
        tags,
        memo: tags.includes('rem_dilator') && score < 35 ? '비강확장기 착용하고 훨씬 개운하게 잤어요' : '',
        hypnogram,
        clips,
        isSample: true
      });
    }
    return sessions;
  }

  // =========================================================
  // 8. STATE MANAGEMENT
  // =========================================================
  let state = {
    tags: [],
    sessions: [],
    yesterdayTags: ['rem_dilator', 'rem_humid'],
    settings: { ...DEFAULT_SETTINGS }
  };

  let ui = {
    activeTab: 'monitor',
    calYear: new Date().getFullYear(),
    calMonth: new Date().getMonth(),
    selectedDate: null,
    calFilterTag: 'all',
    reportDate: null,
    reportClipFilter: 'all',
    reportZoom: 1,
    insightRange: '14d',
    insightMetric: 'score',
    insightImpactScope: 'selected',
    customStart: null,
    customEnd: null,
    tagSheetMode: 'start',
    draftTags: [],
    draftDelayMin: 0,
    newTagCat: 'remedy',
    newTagEmoji: '👃',
    playingClipId: null,
    pendingDeleteDate: null,
    pendingShortSession: null
  };

  function loadState() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        state.tags = parsed.tags && parsed.tags.length ? parsed.tags : [...DEFAULT_TAGS];
        state.sessions = Array.isArray(parsed.sessions) ? parsed.sessions : generateSampleSessions();
        state.yesterdayTags = parsed.yesterdayTags || ['rem_dilator'];
        state.settings = { ...DEFAULT_SETTINGS, ...(parsed.settings || {}) };
      } else {
        state.tags = [...DEFAULT_TAGS];
        state.sessions = generateSampleSessions();
        saveState();
      }
    } catch (e) {
      state.tags = [...DEFAULT_TAGS];
      state.sessions = generateSampleSessions();
    }

    const latest = getLatestSession();
    if (latest) {
      const d = parseDate(latest.date);
      ui.calYear = d.getFullYear();
      ui.calMonth = d.getMonth();
      ui.selectedDate = latest.date;
    } else {
      ui.selectedDate = fmtDate(new Date());
    }

    const today = new Date();
    ui.customEnd = fmtDate(today);
    ui.customStart = fmtDate(addDays(today, -30));
  }

  function saveState() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    } catch (e) {
      showToast('저장 공간이 부족해요. 설정에서 오래된 클립을 정리해 주세요.');
    }
  }

  function getLatestSession() {
    if (!state.sessions.length) return null;
    return [...state.sessions].sort((a, b) => b.date.localeCompare(a.date))[0];
  }

  function getSessionByDate(dateStr) {
    return state.sessions.find((s) => s.date === dateStr) || null;
  }

  function getTagById(id) {
    return state.tags.find((t) => t.id === id);
  }

  function recalcSessionStats(session) {
    const clips = session.clips || [];
    const activeClips = clips.filter((c) => !c.excluded);
    const apneaCount = activeClips.filter((c) => c.type === 'apnea').length;
    const clipMaxDb = activeClips.length ? Math.max(...activeClips.map((c) => c.peakDb || 45)) : 35;

    if (session.isSample) {
      if (!clips.length) return;
      const ratio = activeClips.length / clips.length;
      if (session._origScore == null) {
        session._origScore = session.snoreScore;
        session._origSnoreMin = session.snoreMin;
      }
      session.snoreScore = Math.round(session._origScore * ratio);
      session.snoreMin = Math.round(session._origSnoreMin * ratio);
      session.apneaCount = apneaCount;
      session.maxDb = clipMaxDb;
    } else {
      // v3 real sessions decouple continuous snore measurement from 5-min sampled clips
      const ratio = clips.length ? activeClips.length / clips.length : 1;
      const baseSnoreSec = session.measuredSnoreSec != null
        ? session.measuredSnoreSec
        : activeClips.reduce((s, c) => s + (c.durationSec || 10), 0);
      const effSnoreSec = Math.round(baseSnoreSec * ratio);
      session.snoreMin = Math.max(0, Math.round(effSnoreSec / 60));
      session.apneaCount = apneaCount;
      session.maxDb = Math.round(Math.max(clipMaxDb, session.measuredMaxDb || 38));

      const snorePct = effSnoreSec / Math.max(60, session.totalSleepMin * 60);
      if (effSnoreSec < 5 && apneaCount === 0) {
        session.snoreScore = 8;
      } else {
        session.snoreScore = Math.round(Math.min(98, Math.max(10, snorePct * 240 + apneaCount * 8 + 10)));
      }
    }
  }

  // =========================================================
  // 9. v3 LOW-POWER PCM RING BUFFER & DUAL-TRACK MONITOR ENGINE
  // =========================================================
  const Monitor = {
    active: false,
    delayTimer: null,
    simTimer: null,
    clockTimer: null,
    checkpointTimer: null,
    blackoutTimer: null,
    isStopping: false,
    usingNative: false,
    nativePollTimer: null,
    wakeLock: null,
    stream: null,
    audioCtx: null,
    analyser: null,
    workletNode: null,
    scriptNode: null,
    silentGain: null,
    freqData: null,
    lowBin: 1,
    highBin: 16,
    hfLowBin: 26,
    hfHighBin: 86,

    // 16kHz Mono PCM Ring Buffer (~832KB RAM, zero disk writes while idle)
    ringBuf: null,
    ringHead: 0,
    ringFilled: 0,

    // Active clip capture state
    isCapturing: false,
    captureType: 'snore', // 'snore' | 'apnea'
    captureChunks: [],
    captureSamples: 0,
    captureTargetSamples: 0,
    captureStartTs: 0,
    capturePeakDb: 0,
    capturePauseSec: 0,
    capturePauseStartSec: 0,
    capturePauseEndSec: 0,
    capturePreSnoreDb: 0,
    captureQuietAvgDb: 0,
    captureGaspDb: 0,
    captureDropDb: 0,
    captureApneaConfidence: 0,

    // v5 Precision Detection & True Noise Floor trackers
    calibSamples: [],
    calibHfSamples: [],
    baselineDb: 36,            // True room noise floor (10th percentile of last 5 min)
    baselineHf: 12,            // Quiet room high-frequency energy baseline
    floorSamples: [],          // 1 sample/sec up to 300 samples (5 min)
    chunkCounter: 0,
    recentSnoreEvents: [],     // { ts, db } of snore frames in last 90s
    recentShortSnoreTicks: [], // timestamps in last 4s (to confirm sustained snore)
    quietStreakSec: 0,
    quietDbSum: 0,
    quietDbCount: 0,
    preSilenceSnoreDb: 0,
    preSilenceSnoreCount: 0,
    midSoundTicks: 0,
    breathHfTicks: 0,
    gaspCandidate: null,       // { ticks, peakDb, hfSpike, quietAvgDb, preSnoreDb, pauseSec, startedAt }
    lastSnoreClipEndTs: 0,
    lastApneaTs: 0,

    // Continuous stats (decoupled from clip sampling!)
    totalSnoreSec: 0,
    sessionMaxDb: 35,
    activityBuckets: [], // 5-minute activity buckets for realistic hypnogram

    // Battery tracking
    batteryMgr: null,
    startBattery: null,
    currentBattery: null,
    wasCharging: false,
    _batHandler: null,

    startTs: 0,
    selectedTags: [],
    memo: '',
    clips: [],
    usingMic: false,

    resetRingBuffer() {
      this.ringBuf = new Int16Array(PCM_RATE * RING_SECONDS);
      this.ringHead = 0;
      this.ringFilled = 0;
    },

    pushToRing(chunk) {
      if (!this.ringBuf || !chunk || !chunk.length) return;
      const len = this.ringBuf.length;
      const n = chunk.length;
      if (n >= len) {
        this.ringBuf.set(chunk.subarray(n - len), 0);
        this.ringHead = 0;
        this.ringFilled = len;
        return;
      }
      const spaceToEnd = len - this.ringHead;
      if (n <= spaceToEnd) {
        this.ringBuf.set(chunk, this.ringHead);
        this.ringHead = (this.ringHead + n) % len;
      } else {
        this.ringBuf.set(chunk.subarray(0, spaceToEnd), this.ringHead);
        this.ringBuf.set(chunk.subarray(spaceToEnd), 0);
        this.ringHead = n - spaceToEnd;
      }
      this.ringFilled = Math.min(len, this.ringFilled + n);
    },

    readRingLast(seconds) {
      if (!this.ringBuf || this.ringFilled === 0) return new Int16Array(0);
      const len = this.ringBuf.length;
      const n = Math.min(this.ringFilled, Math.floor(seconds * PCM_RATE));
      const start = (this.ringHead - n + len) % len;
      const out = new Int16Array(n);
      if (start + n <= len) {
        out.set(this.ringBuf.subarray(start, start + n), 0);
      } else {
        const firstPart = len - start;
        out.set(this.ringBuf.subarray(start), 0);
        out.set(this.ringBuf.subarray(0, n - firstPart), firstPart);
      }
      return out;
    },

    analyzeWebPauseForSoftBreathing(pauseSec) {
      const slice = this.readRingLast(Math.min(45, Math.max(8, pauseSec) + 1));
      const trim = Math.floor(PCM_RATE * 0.75);
      const step = 4000;
      if (slice.length < trim * 2 + step * 8) {
        return { hasSoftBreathing: false, breathPeakCount: 0, pauseSpreadDb: 2.0 };
      }
      const usable = slice.length - trim * 2 - PCM_RATE; // exclude last 1s gasp
      const subCount = Math.floor(usable / step);
      if (subCount < 8) return { hasSoftBreathing: false, breathPeakCount: 0, pauseSpreadDb: 2.0 };
      const dbs = [];
      for (let i = 0; i < subCount; i++) {
        const off = trim + i * step;
        let sq = 0;
        for (let k = off; k < off + step; k++) {
          const n = slice[k] / 32768;
          sq += n * n;
        }
        const r = Math.sqrt(sq / step);
        dbs.push(Math.max(10, Math.min(92, 20 * Math.log10(Math.max(r, 0.00008)) + 92)));
      }
      const sorted = [...dbs].sort((a, b) => a - b);
      const localFloor = sorted[Math.floor(subCount * 0.15)];
      const p85 = sorted[Math.min(subCount - 1, Math.floor(subCount * 0.85))];
      const smooth = dbs.map((v, i) => (i === 0 ? v : 0.5 * (dbs[i - 1] + v)));
      let peaks = 0;
      let lastIdx = -10;
      for (let i = 1; i < subCount - 1; i++) {
        if (smooth[i] >= localFloor + 3.5 && smooth[i] >= smooth[i - 1] && smooth[i] >= smooth[i + 1]) {
          if (i - lastIdx >= 6) {
            peaks++;
            lastIdx = i;
          }
        }
      }
      return { hasSoftBreathing: peaks >= 2, breathPeakCount: peaks, pauseSpreadDb: Math.max(0, p85 - localFloor) };
    },

    async start(tags, delayMin, memo) {
      this.active = true;
      this.selectedTags = [...tags];
      this.memo = memo || '';
      this.clips = [];
      this.startTs = Date.now();
      this.calibSamples = [];
      this.calibHfSamples = [];
      this.baselineDb = 36;
      this.baselineHf = 12;
      this.floorSamples = [];
      this.chunkCounter = 0;
      this.recentSnoreEvents = [];
      this.recentShortSnoreTicks = [];
      this.quietStreakSec = 0;
      this.quietDbSum = 0;
      this.quietDbCount = 0;
      this.preSilenceSnoreDb = 0;
      this.preSilenceSnoreCount = 0;
      this.midSoundTicks = 0;
      this.breathHfTicks = 0;
      this.gaspCandidate = null;
      this.lastSnoreClipEndTs = 0;
      this.lastApneaTs = 0;
      this.totalSnoreSec = 0;
      this.sessionMaxDb = 35;
      this.activityBuckets = [];
      this.isCapturing = false;
      this.captureChunks = [];
      this.resetRingBuffer();

      if (tags.length) {
        state.yesterdayTags = [...tags];
        saveState();
      }

      this.isStopping = false;
      const idleEl = document.getElementById('monitorIdlePanel');
      const actEl = document.getElementById('monitorActivePanel');
      if (idleEl) idleEl.style.display = 'none';
      if (actEl) actEl.style.display = 'block';
      setText('quickStartBtn', '🔴 측정 중');
      setText('liveClipCount', '0건');
      setText('liveElapsed', '00:00');
      this.setMood('calm', '편안히 잠들어 보세요', '저전력 16kHz 호흡 분석을 준비하고 있어요');

      // Start clock & checkpoint auto-save IMMEDIATELY so elapsed time ALWAYS ticks regardless of browser APIs!
      this.startClock();
      this.saveActiveDraft();
      clearInterval(this.checkpointTimer);
      this.checkpointTimer = setInterval(() => {
        if (this.active) this.saveActiveDraft();
      }, 60000);

      const nativePlugin = getNativeSnorePlugin();
      if (nativePlugin) {
        this.usingNative = true;
        this.setMood('calm', '안드로이드 백그라운드 측정 중 🐑', '전원 버튼으로 화면을 완전히 끄고 주무셔도 밤새 기록돼요');
        setText('livePipelineMsg', '네이티브 16kHz 저전력 서비스 시작 중...');
        setText('liveCooldownPill', '📱 화면 꺼도 녹음 유지');

        try {
          const res = await withTimeout(
            nativePlugin.startMonitoring({
              sensitivityOffset: Number(state.settings.sensitivityOffset || 11),
              snoreCooldownMin: Number(state.settings.snoreCooldownMin || 5),
              snoreDurationSec: Number(state.settings.snoreDurationSec || 30),
              apneaMinPauseSec: Number(state.settings.apneaMinPauseSec || 10),
              apneaDropDb: Number(state.settings.apneaDropDb || 15),
              delayMin: Number(delayMin || 0)
            }),
            15000,
            { started: false, error: '권한 요청 시간 초과' }
          );
          if (!res || res.started === false) {
            this.active = false;
            this.usingNative = false;
            clearInterval(this.clockTimer);
            clearInterval(this.checkpointTimer);
            this.clearActiveDraft();
            const idleEl2 = document.getElementById('monitorIdlePanel');
            const actEl2 = document.getElementById('monitorActivePanel');
            if (idleEl2) idleEl2.style.display = 'block';
            if (actEl2) actEl2.style.display = 'none';
            setText('quickStartBtn', '🐑 측정 시작');
            showToast(res && res.error ? res.error : '마이크 권한을 허용해 주세요!');
            return;
          }
          if (res.startTs) this.startTs = res.startTs;
          this.startNativePolling();
          return;
        } catch (err) {
          this.usingNative = false;
          showToast('네이티브 서비스 연결 실패 · 웹 모드로 전환합니다');
        }
      }

      this.usingNative = false;
      // Run battery tracking and wake lock non-blocking with timeouts so they can NEVER freeze the app
      this.initBatteryTracking().catch(() => {});
      this.requestWakeLock().catch(() => {});

      if (delayMin > 0) {
        let remain = delayMin * 60;
        setText('livePipelineMsg', `녹음 지연 대기 중 (${delayMin}분 뒤 자동 시작)`);
        setText('liveCooldownPill', `⏱️ ${delayMin}분 뒤 시작`);
        this.delayTimer = setInterval(() => {
          remain--;
          if (remain <= 0) {
            clearInterval(this.delayTimer);
            this.beginAudioPipeline();
          } else if (!document.body.classList.contains('oled-blackout')) {
            const m = Math.floor(remain / 60);
            const s = String(remain % 60).padStart(2, '0');
            setText('livePipelineMsg', `녹음 시작까지 ${m}:${s} 남음 (배터리 절약 대기)`);
          }
        }, 1000);
      } else {
        this.beginAudioPipeline().catch(() => {});
      }

      if (state.settings.autoBlackout) {
        clearTimeout(this.blackoutTimer);
        this.blackoutTimer = setTimeout(() => {
          if (this.active && !document.body.classList.contains('oled-blackout')) {
            enterOledBlackout(false);
          }
        }, 15000);
      }
    },

    startNativePolling() {
      clearInterval(this.nativePollTimer);
      const poll = async () => {
        if (!this.active || !this.usingNative) return;
        if (document.visibilityState !== 'visible' || document.body.classList.contains('oled-blackout')) return;
        const nativePlugin = getNativeSnorePlugin();
        if (!nativePlugin) return;
        try {
          const st = await withTimeout(nativePlugin.getStatus(), 1000, null);
          if (!st || !st.active) return;
          if (st.startTs) this.startTs = st.startTs;
          this.updateElapsedUI();
          if (typeof st.currentDb === 'number' && st.currentDb > 0) {
            this.updateLiveDbUI(Math.round(st.currentDb));
          }
          setText('liveClipCount', `${st.clipCount || 0}건`);
          if (st.statusMsg) setText('livePipelineMsg', st.statusMsg);
          if (st.cooldownMsg) setText('liveCooldownPill', st.cooldownMsg);
          if (typeof st.currentBattery === 'number' && st.currentBattery >= 0) {
            const diff = typeof st.startBattery === 'number' && st.startBattery >= 0
              ? st.currentBattery - st.startBattery : 0;
            const diffStr = diff === 0 ? '' : diff < 0 ? ` (${diff}%)` : ` (+${diff}%)`;
            setText('liveBatteryPill', `${st.charging ? '⚡' : '🔋'} ${st.currentBattery}%${diffStr}`);
          }
          if (st.mood && st.mood !== this._lastNativeMood) {
            this._lastNativeMood = st.mood;
            if (st.mood === 'apnea') {
              this.setMood('apnea', '무호흡 의심 구간 감지됨', '앞뒤 전체 호흡 맥락을 백그라운드에서 저장 중이에요');
            } else if (st.mood === 'snoring') {
              this.setMood('snoring', '코골이 소리 감지 · 녹음 중 🫧', '저장 후 5분간 녹음 휴식(배터리 절약)');
            } else {
              this.setMood('calm', '안드로이드 백그라운드 측정 중 🐑', '전원 버튼으로 화면을 완전히 끄고 주무셔도 밤새 기록돼요');
            }
          }
        } catch (e) {}
      };
      poll();
      this.nativePollTimer = setInterval(poll, 1000);
    },

    async syncIfNativeRunning() {
      const nativePlugin = getNativeSnorePlugin();
      if (!nativePlugin || this.active) return false;
      try {
        const st = await withTimeout(nativePlugin.getStatus(), 1200, null);
        if (st && st.active) {
          this.active = true;
          this.usingNative = true;
          this.isStopping = false;
          this.startTs = st.startTs || Date.now();
          this.selectedTags = [...state.yesterdayTags];
          const idleEl = document.getElementById('monitorIdlePanel');
          const actEl = document.getElementById('monitorActivePanel');
          if (idleEl) idleEl.style.display = 'none';
          if (actEl) actEl.style.display = 'block';
          setText('quickStartBtn', '🔴 측정 중');
          this.setMood('calm', '안드로이드 백그라운드 측정 중 🐑', '전원 버튼으로 화면을 끄고 주무셔도 밤새 기록돼요');
          this.startClock();
          this.startNativePolling();
          return true;
        }
      } catch (e) {}
      return false;
    },

    async initBatteryTracking() {
      const snap = await readBatterySnapshot(1500);
      const pill = document.getElementById('liveBatteryPill');
      if (!snap) {
        this.startBattery = null;
        this.currentBattery = null;
        this.batteryMgr = null;
        if (pill) pill.textContent = '🔋 배터리 자동 측정 미지원 기기';
        return;
      }
      this.startBattery = { level: snap.level, charging: snap.charging };
      this.currentBattery = { level: snap.level, charging: snap.charging };
      this.wasCharging = snap.charging;
      this.batteryMgr = snap.manager;

      const updateBatUI = () => {
        if (!this.batteryMgr) return;
        const lv = Math.round(this.batteryMgr.level * 100);
        const ch = !!this.batteryMgr.charging;
        this.currentBattery = { level: lv, charging: ch };
        if (ch) this.wasCharging = true;
        if (!document.body.classList.contains('oled-blackout')) {
          const diff = lv - this.startBattery.level;
          const diffStr = diff === 0 ? '' : diff < 0 ? ` (${diff}%)` : ` (+${diff}%)`;
          if (pill) pill.textContent = `${ch ? '⚡' : '🔋'} ${lv}%${diffStr}`;
        }
      };
      this._batHandler = updateBatUI;
      this.batteryMgr.addEventListener('levelchange', updateBatUI);
      this.batteryMgr.addEventListener('chargingchange', updateBatUI);
      updateBatUI();
    },

    async requestWakeLock() {
      try {
        if ('wakeLock' in navigator && navigator.wakeLock && navigator.wakeLock.request) {
          this.wakeLock = await withTimeout(navigator.wakeLock.request('screen'), 1500, null);
        }
      } catch (e) { /* ignored */ }
    },

    async beginAudioPipeline() {
      if (!this.active) return;
      try {
        if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
          throw new Error('NO_MIC_API');
        }
        this.stream = await navigator.mediaDevices.getUserMedia({
          audio: {
            channelCount: 1,
            echoCancellation: false,
            noiseSuppression: false,
            autoGainControl: false
          }
        });
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        this.audioCtx = new AudioCtx();
        if (this.audioCtx.state === 'suspended') {
          await this.audioCtx.resume();
        }
        const src = this.audioCtx.createMediaStreamSource(this.stream);

        this.analyser = this.audioCtx.createAnalyser();
        this.analyser.fftSize = 1024;
        src.connect(this.analyser);

        this.freqData = new Uint8Array(this.analyser.frequencyBinCount);
        const binHz = (this.audioCtx.sampleRate || 48000) / this.analyser.fftSize;
        this.lowBin = Math.max(1, Math.floor(90 / binHz));
        this.highBin = Math.min(this.freqData.length - 1, Math.ceil(550 / binHz));
        this.hfLowBin = Math.max(this.highBin + 2, Math.floor(1200 / binHz));
        this.hfHighBin = Math.min(this.freqData.length - 1, Math.ceil(4000 / binHz));

        // Zero-gain node keeps processor alive on mobile Chrome without audio feedback
        this.silentGain = this.audioCtx.createGain();
        this.silentGain.gain.value = 0;
        this.silentGain.connect(this.audioCtx.destination);

        // Prefer low-power AudioWorklet; fallback cleanly to ScriptProcessorNode if unavailable
        let workletReady = false;
        if (this.audioCtx.audioWorklet && location.protocol.startsWith('http')) {
          try {
            await this.audioCtx.audioWorklet.addModule('pcm-processor.js?v=8');
            this.workletNode = new AudioWorkletNode(this.audioCtx, 'pcm-16k-processor');
            this.workletNode.port.onmessage = (e) => {
              if (this.active && e.data) this.processPcmChunk(e.data);
            };
            src.connect(this.workletNode);
            this.workletNode.connect(this.silentGain);
            workletReady = true;
          } catch (err) {
            workletReady = false;
          }
        }

        if (!workletReady) {
          this.setupScriptProcessorFallback(src);
        }

        this.usingMic = true;
        document.getElementById('livePipelineMsg').textContent = '1단계: 방 배경 소음 5초 보정 중...';
        document.getElementById('liveCooldownPill').textContent = '🎙️ 보정 중...';
      } catch (e) {
        this.usingMic = false;
        document.getElementById('livePipelineMsg').textContent =
          '마이크 권한 미허용 — 아래 테스트 버튼으로 체험 가능';
        document.getElementById('liveCooldownPill').textContent = '🧪 테스트 모드';
        showToast('마이크 권한을 허용하면 실제 코골이가 녹음돼요!');
        this.startSimIdleLoop();
      }
    },

    setupScriptProcessorFallback(src) {
      const ratio = (this.audioCtx.sampleRate || 48000) / PCM_RATE;
      const chunkLen = 4000;
      let outBuf = new Int16Array(chunkLen);
      let outIdx = 0, acc = 0, accCount = 0, phase = 0;

      this.scriptNode = this.audioCtx.createScriptProcessor(4096, 1, 1);
      this.scriptNode.onaudioprocess = (ev) => {
        if (!this.active) return;
        const ch = ev.inputBuffer.getChannelData(0);
        for (let i = 0; i < ch.length; i++) {
          acc += ch[i];
          accCount++;
          phase += 1;
          if (phase >= ratio) {
            phase -= ratio;
            let v = acc / accCount;
            acc = 0;
            accCount = 0;
            if (v > 1) v = 1;
            else if (v < -1) v = -1;
            outBuf[outIdx++] = v < 0 ? (v * 32768) | 0 : (v * 32767) | 0;
            if (outIdx >= chunkLen) {
              const ready = outBuf;
              outBuf = new Int16Array(chunkLen);
              outIdx = 0;
              this.processPcmChunk(ready);
            }
          }
        }
      };
      src.connect(this.scriptNode);
      this.scriptNode.connect(this.silentGain);
    },

    processPcmChunk(pcmChunk) {
      if (!this.active) return;
      const now = Date.now();
      const dtSec = pcmChunk.length / PCM_RATE; // ~0.25s

      // 1. Always push into 26s RAM Ring Buffer (zero disk I/O)
      this.pushToRing(pcmChunk);

      // 2. Compute Stage-1 RMS loudness directly from Int16 PCM
      let sumSq = 0;
      for (let i = 0; i < pcmChunk.length; i++) {
        const norm = pcmChunk[i] / 32768;
        sumSq += norm * norm;
      }
      const rms = Math.sqrt(sumSq / pcmChunk.length);
      const db = Math.max(10, Math.min(92, Math.round(20 * Math.log10(Math.max(rms, 0.00008)) + 92)));

      if (db > this.sessionMaxDb) this.sessionMaxDb = db;

      // Record 5-minute activity bucket for realistic hypnogram
      const bucketIdx = Math.floor((now - this.startTs) / (5 * 60 * 1000));
      if (!this.activityBuckets[bucketIdx]) {
        this.activityBuckets[bucketIdx] = { dbSum: 0, count: 0, loudCount: 0 };
      }
      const bk = this.activityBuckets[bucketIdx];
      bk.dbSum += db;
      bk.count++;

      // Skip ALL DOM updates while OLED blackout is active to save maximum battery
      const isBlackout = document.body.classList.contains('oled-blackout');
      if (!isBlackout) {
        this.updateLiveDbUI(db);
      }

      // Helper to sample HF breath friction energy only when needed (calibration, silence check, or loud spike)
      const measureSpectrum = () => {
        if (!this.analyser || !this.freqData) return { lowRatio: 0, hfAvg: 0, hfRatio: 0 };
        this.analyser.getByteFrequencyData(this.freqData);
        let lowE = 0, hfE = 0, totalE = 1;
        for (let i = 1; i < this.freqData.length; i++) {
          const v = this.freqData[i];
          totalE += v;
          if (i >= this.lowBin && i <= this.highBin) lowE += v;
          if (i >= this.hfLowBin && i <= this.hfHighBin) hfE += v;
        }
        const hfBins = Math.max(1, this.hfHighBin - this.hfLowBin + 1);
        return { lowRatio: lowE / totalE, hfAvg: hfE / hfBins, hfRatio: hfE / totalE };
      };

      // 3. Initial 5s (20 chunks) ambient floor & HF baseline calibration
      if (this.calibSamples.length < 20) {
        this.calibSamples.push(db);
        const sp = measureSpectrum();
        this.calibHfSamples.push(sp.hfAvg);
        if (this.calibSamples.length === 20) {
          const sortedDb = [...this.calibSamples].sort((a, b) => a - b);
          const p10Db = sortedDb[Math.max(0, Math.floor(sortedDb.length * 0.15))];
          this.baselineDb = Math.max(12, Math.min(52, Math.round(p10Db)));
          const sortedHf = [...this.calibHfSamples].sort((a, b) => a - b);
          this.baselineHf = Math.max(3, sortedHf[Math.floor(sortedHf.length * 0.25)] || 8);
          this.floorSamples = [this.baselineDb];
          if (!isBlackout) {
            setText('livePipelineMsg', `바닥 소음 ${this.baselineDb}dB 보정 완료 · 정밀 무호흡 필터 ON`);
            setText('liveCooldownPill', '🎙️ 저전력 감시 중');
          }
        }
        return;
      }

      // Rule 1: True Room Noise Floor (10th percentile over last 5 minutes — never dragged up by snoring!)
      this.chunkCounter++;
      if (this.chunkCounter % 4 === 0) {
        this.floorSamples.push(db);
        if (this.floorSamples.length > 300) this.floorSamples.shift();
        if (this.floorSamples.length >= 10 && this.chunkCounter % 20 === 0) {
          const sorted = [...this.floorSamples].sort((a, b) => a - b);
          const p10 = sorted[Math.floor(sorted.length * 0.10)];
          this.baselineDb = Math.max(12, Math.min(52, Math.round(p10)));
        }
      }

      const noiseFloor = Math.round(this.baselineDb);
      const triggerDb = noiseFloor + Number(state.settings.sensitivityOffset || 11);

      // 4. Stage-2 Low-frequency snore check (only runs when loudness passes Stage-1 threshold)
      let isSnoreFrame = false;
      let spec = null;
      if (db >= triggerDb) {
        bk.loudCount++;
        spec = measureSpectrum();
        isSnoreFrame = spec.lowRatio >= 0.24 || db >= triggerDb + 7;
      }

      // 5. Continuous statistics accumulation (always runs, even during 5-min clip cooldown)
      if (isSnoreFrame) {
        this.totalSnoreSec += dtSec;
        this.recentSnoreEvents.push({ ts: now, db });
        this.recentShortSnoreTicks.push(now);
      }

      const cut90 = now - 90000;
      while (this.recentSnoreEvents.length && this.recentSnoreEvents[0].ts < cut90) {
        this.recentSnoreEvents.shift();
      }
      const cut4 = now - 4000;
      while (this.recentShortSnoreTicks.length && this.recentShortSnoreTicks[0] < cut4) {
        this.recentShortSnoreTicks.shift();
      }

      // 6. If currently capturing a 30s snore or 35s apnea clip, append PCM chunk
      if (this.isCapturing) {
        this.captureChunks.push(pcmChunk);
        this.captureSamples += pcmChunk.length;
        if (db > this.capturePeakDb) this.capturePeakDb = db;
        if (this.captureType === 'apnea' && db > this.captureGaspDb) this.captureGaspDb = db;

        if (!isBlackout) {
          const curSec = Math.round(this.captureSamples / PCM_RATE);
          const tgtSec = Math.round(this.captureTargetSamples / PCM_RATE);
          setText(
            'liveCooldownPill',
            this.captureType === 'apnea'
              ? `⚠️ 무호흡 맥락 저장 (${curSec}/${tgtSec}초)`
              : `🔴 코골이 녹음 (${curSec}/${tgtSec}초)`
          );
        }

        if (this.captureSamples >= this.captureTargetSamples) {
          this.finalizeActiveCapture();
        }
        return;
      }

      // Helper to cleanly reset silence tracking
      const resetSilenceState = () => {
        this.quietStreakSec = 0;
        this.quietDbSum = 0;
        this.quietDbCount = 0;
        this.preSilenceSnoreDb = 0;
        this.preSilenceSnoreCount = 0;
        this.midSoundTicks = 0;
        this.breathHfTicks = 0;
        this.gaspCandidate = null;
      };

      // 7. Track 2 (Priority): v5 Precision Suspected Apnea Detection (All 5 Rules Required)
      const minPauseSec = Number(state.settings.apneaMinPauseSec || 10);
      const minDropDb = Number(state.settings.apneaDropDb || 15);        // 15dB (standard) or 20dB (strict)
      const minSurgeDb = minDropDb >= 20 ? 22 : 18;                      // +18dB (standard) or +22dB (strict)

      // 7A. If a recovery gasp candidate was triggered 0.25s ago, confirm it on tick 2 (0.5s total)
      if (this.gaspCandidate) {
        const gc = this.gaspCandidate;
        if (db >= gc.quietAvgDb + minSurgeDb - 3) {
          gc.ticks++;
          if (db > gc.peakDb) gc.peakDb = db;
          if (!spec) spec = measureSpectrum();
          if (spec.hfRatio >= 0.14 || spec.hfAvg >= this.baselineHf * 2.2) gc.hfSpike = true;

          if (gc.ticks >= 2) {
            const finalPeak = Math.round(gc.peakDb);
            const dropDb = Math.round(gc.preSnoreDb - gc.quietAvgDb);
            const surgeDb = Math.round(finalPeak - gc.quietAvgDb);
            const strongRecovery = finalPeak >= gc.preSnoreDb - 2 || gc.hfSpike;

            if (
              dropDb >= minDropDb &&
              surgeDb >= minSurgeDb &&
              strongRecovery &&
              now - this.lastApneaTs >= 45000
            ) {
              const pa = this.analyzeWebPauseForSoftBreathing(gc.pauseSec);
              if (!pa.hasSoftBreathing) {
                const apneaConfidence = computeApneaConfidence({
                  pauseSec: gc.pauseSec,
                  dropDb,
                  surgeDb,
                  hfSpike: !!gc.hfSpike,
                  breathPeakCount: pa.breathPeakCount,
                  pauseSpreadDb: pa.pauseSpreadDb,
                  preSnoreMarginDb: Math.round(gc.preSnoreDb - noiseFloor),
                  gaspExceedsPre: finalPeak >= gc.preSnoreDb
                });
                const info = {
                  pauseSec: gc.pauseSec,
                  preSnoreDb: Math.round(gc.preSnoreDb),
                  quietAvgDb: Math.round(gc.quietAvgDb),
                  gaspDb: finalPeak,
                  dropDb,
                  apneaConfidence,
                  hfSpike: !!gc.hfSpike
                };
                resetSilenceState();
                this.beginApneaCapture(finalPeak, info);
                return;
              }
            }
            resetSilenceState();
          }
        } else if (now - gc.startedAt > 750) {
          // Single brief click/pop (e.g. door creak) -> reject and reset!
          resetSilenceState();
        }
      } else {
        // 7B. Not currently confirming a gasp -> evaluate silence vs breathing vs explosive recovery
        const isTrueSilence = db <= noiseFloor + 3;

        if (isTrueSilence) {
          // Snapshot pre-silence snoring average right as silence begins
          if (this.quietStreakSec === 0) {
            const cut35 = now - 35000;
            const priorSnores = this.recentSnoreEvents.filter((e) => e.ts >= cut35);
            if (priorSnores.length >= 12) { // >= 3.0s of real snoring in preceding 35s
              const avgPre = priorSnores.reduce((acc, e) => acc + e.db, 0) / priorSnores.length;
              this.preSilenceSnoreDb = avgPre;
              this.preSilenceSnoreCount = priorSnores.length;
            } else {
              this.preSilenceSnoreDb = 0;
              this.preSilenceSnoreCount = 0;
            }
          }

          // Only accumulate silence timer if there was real snoring right before!
          if (this.preSilenceSnoreCount >= 12) {
            // Rule 3: Check for soft high-frequency breathing friction ("스~") during low dB
            if (this.quietStreakSec >= 2.0) {
              const hfSp = measureSpectrum();
              if (hfSp.hfAvg > Math.max(this.baselineHf * 2.1, this.baselineHf + 7)) {
                this.breathHfTicks++;
              } else {
                this.breathHfTicks = 0;
              }
              if (this.breathHfTicks >= 2) {
                // Soft normal exhalation detected -> NOT apnea, reset immediately!
                resetSilenceState();
              }
            }

            if (this.preSilenceSnoreCount >= 12) {
              this.quietStreakSec += dtSec;
              this.quietDbSum += db;
              this.quietDbCount++;
              this.midSoundTicks = 0;
              if (this.quietStreakSec > 45) resetSilenceState();
            }
          }
        } else {
          // Sound rose above true noise floor + 3dB
          const quietAvgDb = this.quietDbCount > 0 ? (this.quietDbSum / this.quietDbCount) : noiseFloor;
          const dropSoFar = this.preSilenceSnoreDb - quietAvgDb;
          const surgeNow = db - quietAvgDb;

          // Rule 2 & 4: Check if this is an explosive recovery gasp after >= minPauseSec of true silence
          if (
            this.quietStreakSec >= minPauseSec &&
            this.quietStreakSec <= 45 &&
            this.preSilenceSnoreCount >= 12 &&
            dropSoFar >= minDropDb &&
            surgeNow >= minSurgeDb &&
            now - this.lastApneaTs >= 45000
          ) {
            if (!spec) spec = measureSpectrum();
            this.gaspCandidate = {
              ticks: 1,
              peakDb: db,
              hfSpike: spec.hfRatio >= 0.14 || spec.hfAvg >= this.baselineHf * 2.2,
              quietAvgDb,
              preSnoreDb: this.preSilenceSnoreDb,
              pauseSec: Math.round(this.quietStreakSec),
              startedAt: now
            };
          } else {
            // Rule 3: Intermediate breathing / soft snoring (> noiseFloor + 4dB for >= 0.5s) immediately resets silence timer!
            if (db > noiseFloor + 4) {
              this.midSoundTicks++;
              if (this.midSoundTicks >= 2 || db >= triggerDb) {
                resetSilenceState();
              }
            }
          }
        }
      }

      // 8. Track 1: General Snore Recording (default: 1 clip per 5 minutes, 30 seconds long)
      const cooldownMs = Number(state.settings.snoreCooldownMin || 5) * 60 * 1000;
      const sinceLastSnoreClip = this.lastSnoreClipEndTs ? now - this.lastSnoreClipEndTs : Infinity;

      if (this.recentShortSnoreTicks.length >= 6 && sinceLastSnoreClip >= cooldownMs) {
        // Confirmed >= 1.5s of snoring within 4 seconds AND 5-min cooldown passed!
        this.beginGeneralSnoreCapture(db);
        return;
      }

      // Update cooldown status pill when screen is visible
      if (!isBlackout) {
        if (sinceLastSnoreClip < cooldownMs) {
          const remSec = Math.ceil((cooldownMs - sinceLastSnoreClip) / 1000);
          document.getElementById('liveCooldownPill').textContent =
            `⏳ 다음 일반 녹음 ${fmtSecMS(remSec)} 후 (통계 기록 중)`;
        } else {
          setText('liveCooldownPill', `🎙️ 저전력 감시 중 (바닥 ${noiseFloor}dB)`);
        }
      }
    },

    beginGeneralSnoreCapture(initialDb) {
      const totalSec = Number(state.settings.snoreDurationSec || 30);
      const preSec = 5;
      const preSamples = this.readRingLast(preSec);
      const actualPreSec = preSamples.length / PCM_RATE;

      this.isCapturing = true;
      this.captureType = 'snore';
      this.captureChunks = preSamples.length ? [preSamples] : [];
      this.captureSamples = preSamples.length;
      this.captureTargetSamples = Math.round(totalSec * PCM_RATE);
      this.captureStartTs = Date.now() - Math.round(actualPreSec * 1000);
      this.capturePeakDb = initialDb;
      this.capturePauseSec = 0;
      this.capturePauseStartSec = 0;
      this.capturePauseEndSec = 0;
      this.capturePreSnoreDb = 0;
      this.captureQuietAvgDb = 0;
      this.captureGaspDb = 0;
      this.captureDropDb = 0;
      this.captureApneaConfidence = 0;

      if (!document.body.classList.contains('oled-blackout')) {
        this.setMood('snoring', `코골이 감지 · ${totalSec}초 녹음 중 🫧`, `저장 후 ${state.settings.snoreCooldownMin || 5}분간 녹음 휴식(배터리 절약)`);
      }
    },

    beginApneaCapture(initialDb, info) {
      const detectedPauseSec = info.pauseSec;
      const preSec = Math.min(48, detectedPauseSec + 8);
      const postSec = 10;
      const preSamples = this.readRingLast(preSec);
      const actualPreSec = preSamples.length / PCM_RATE;

      this.isCapturing = true;
      this.captureType = 'apnea';
      this.captureChunks = preSamples.length ? [preSamples] : [];
      this.captureSamples = preSamples.length;
      this.captureTargetSamples = Math.round((actualPreSec + postSec) * PCM_RATE);
      this.captureStartTs = Date.now() - Math.round(actualPreSec * 1000);
      this.capturePeakDb = initialDb;
      this.capturePauseSec = detectedPauseSec;
      this.capturePauseEndSec = Math.round(actualPreSec);
      this.capturePauseStartSec = Math.max(0, Math.round(actualPreSec - detectedPauseSec));
      this.capturePreSnoreDb = info.preSnoreDb || 0;
      this.captureQuietAvgDb = info.quietAvgDb || 0;
      this.captureGaspDb = info.gaspDb || initialDb;
      this.captureDropDb = info.dropDb || 0;
      this.captureApneaConfidence = info.apneaConfidence || computeApneaConfidence({
        pauseSec: detectedPauseSec,
        dropDb: info.dropDb || 15,
        surgeDb: Math.max(18, (info.gaspDb || initialDb) - (info.quietAvgDb || 34)),
        hfSpike: !!info.hfSpike
      });

      if (!document.body.classList.contains('oled-blackout')) {
        this.setMood(
          'apnea',
          `호흡 정지(${detectedPauseSec}초) 후 헐떡임 감지`,
          `${info.preSnoreDb}dB → ${info.quietAvgDb}dB(-${info.dropDb}dB) → ${info.gaspDb}dB · 35초 저장 중`
        );
      }
    },

    finalizeActiveCapture() {
      if (!this.isCapturing) return;
      this.isCapturing = false;

      const merged = mergeInt16Chunks(this.captureChunks);
      this.captureChunks = [];
      const durationSec = Math.max(2, Math.round(merged.length / PCM_RATE));
      const clipId = `clip_${Date.now()}_${Math.floor(Math.random() * 999)}`;
      const startD = new Date(this.captureStartTs);
      const timeStr = `${String(startD.getHours()).padStart(2, '0')}:${String(startD.getMinutes()).padStart(2, '0')}`;
      const minuteOffset = Math.max(1, Math.round((this.captureStartTs - this.startTs) / 60000));
      const waveform = computeWaveformBars(merged, 32);
      const wavBlob = encodeWav16kMono(merged, PCM_RATE);

      const type = this.captureType;
      const pauseSec = this.capturePauseSec;
      const pauseStartSec = this.capturePauseStartSec;
      const pauseEndSec = this.capturePauseEndSec;
      const peakDb = Math.round(this.capturePeakDb);
      const preSnoreDb = Math.round(this.capturePreSnoreDb || 0);
      const quietAvgDb = Math.round(this.captureQuietAvgDb || 0);
      const gaspDb = Math.round(this.captureGaspDb || peakDb);
      const dropDb = Math.round(this.captureDropDb || Math.max(0, preSnoreDb - quietAvgDb));
      const apneaConfidence = type === 'apnea'
        ? Math.round(this.captureApneaConfidence || computeApneaConfidence({
            pauseSec,
            dropDb,
            surgeDb: Math.max(18, gaspDb - quietAvgDb),
            hfSpike: false
          }))
        : 0;

      if (type === 'apnea') {
        this.lastApneaTs = Date.now();
        this.lastSnoreClipEndTs = Date.now();
      } else {
        this.lastSnoreClipEndTs = Date.now();
      }

      return ClipStore.save(clipId, wavBlob, { type }).then((saved) => {
        this.clips.push({
          id: clipId,
          timeStr,
          minuteOffset,
          type,
          durationSec,
          pauseSec,
          pauseStartSec,
          pauseEndSec,
          peakDb,
          preSnoreDb,
          quietAvgDb,
          gaspDb,
          dropDb,
          apneaConfidence,
          waveform,
          excluded: false,
          starred: false,
          hasAudioBlob: saved
        });
        this.saveActiveDraft();
        if (!document.body.classList.contains('oled-blackout')) {
          setText('liveClipCount', `${this.clips.length}건`);
          this.setMood('calm', '조용히 지켜보고 있어요', `저장 클립 ${this.clips.length}건 · 통계는 밤새 연속 측정 중`);
        }
      }).catch(() => {});
    },

    startSimIdleLoop() {
      this.simTimer = setInterval(() => {
        if (!this.active || document.body.classList.contains('oled-blackout')) return;
        const db = Math.round(30 + Math.random() * 6);
        this.updateLiveDbUI(db);
      }, 600);
    },

    simulateEvent(type) {
      if (!this.active) return;
      const isAp = type === 'apnea';
      const now = new Date();
      const timeStr = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
      const peakDb = isAp ? Math.round(66 + Math.random() * 10) : Math.round(56 + Math.random() * 12);
      const dur = isAp ? 35 : Number(state.settings.snoreDurationSec || 30);
      this.totalSnoreSec += isAp ? 22 : 25;
      if (peakDb > this.sessionMaxDb) this.sessionMaxDb = peakDb;

      this.clips.push({
        id: `sim_${Date.now()}`,
        timeStr,
        minuteOffset: Math.max(1, Math.round((Date.now() - this.startTs) / 60000) + this.clips.length * 10),
        type: isAp ? 'apnea' : 'snore',
        durationSec: dur,
        pauseSec: isAp ? 14 : 0,
        pauseStartSec: isAp ? 11 : 0,
        pauseEndSec: isAp ? 25 : 0,
        peakDb,
        preSnoreDb: isAp ? 61 : 0,
        quietAvgDb: isAp ? 33 : 0,
        gaspDb: isAp ? peakDb : 0,
        dropDb: isAp ? 28 : 0,
        apneaConfidence: isAp
          ? computeApneaConfidence({ pauseSec: 14, dropDb: 28, surgeDb: peakDb - 33, hfSpike: true })
          : 0,
        excluded: false,
        starred: false,
        hasAudioBlob: false
      });
      document.getElementById('liveClipCount').textContent = `${this.clips.length}건`;
      this.updateLiveDbUI(peakDb);
      this.setMood(
        isAp ? 'apnea' : 'snoring',
        isAp ? '무호흡 의심 테스트 감지 (35초)' : `코골이 테스트 감지 (${dur}초) 🫧`,
        '앞뒤 맥락이 포함된 클립이 저장되었어요'
      );
      setTimeout(() => {
        if (this.active && !document.body.classList.contains('oled-blackout')) {
          this.setMood('calm', '조용히 지켜보고 있어요', `현재까지 ${this.clips.length}건의 클립이 기록됨`);
        }
      }, 2800);
    },

    updateLiveDbUI(db) {
      document.getElementById('liveDb').textContent = `${db} dB`;
      const pct = Math.max(8, Math.min(100, ((db - 22) / 65) * 100));
      document.getElementById('liveDbBar').style.width = `${pct}%`;
      const scale = 1 + Math.max(0, (db - 34) / 110);
      document.getElementById('sheepAura').style.transform = `scale(${scale.toFixed(2)})`;
    },

    setMood(mood, title, desc) {
      const wrap = document.getElementById('heroSheep');
      wrap.className = `sheep-wrap mood-${mood}`;
      wrap.innerHTML = renderSheepSvg(mood, 168);
      document.getElementById('monitorStatusTitle').textContent = title;
      document.getElementById('monitorStatusDesc').textContent = desc;
      const aura = document.getElementById('sheepAura');
      aura.style.background =
        mood === 'apnea'
          ? 'radial-gradient(circle, rgba(255,138,138,0.34) 0%, rgba(255,138,138,0) 70%)'
          : mood === 'snoring'
          ? 'radial-gradient(circle, rgba(255,200,117,0.34) 0%, rgba(255,200,117,0) 70%)'
          : 'radial-gradient(circle, rgba(154,168,255,0.32) 0%, rgba(154,168,255,0) 70%)';
    },

    updateElapsedUI() {
      if (!this.startTs) return;
      const diff = Math.max(0, Math.floor((Date.now() - this.startTs) / 1000));
      const h = Math.floor(diff / 3600);
      const m = String(Math.floor((diff % 3600) / 60)).padStart(2, '0');
      const s = String(diff % 60).padStart(2, '0');
      setText('liveElapsed', h > 0 ? `${h}:${m}:${s}` : `${m}:${s}`);
    },

    startClock() {
      clearInterval(this.clockTimer);
      this.updateElapsedUI();
      this.clockTimer = setInterval(() => {
        if (!this.active) return;
        if (document.body.classList.contains('oled-blackout')) return;
        this.updateElapsedUI();
      }, 1000);
    },

    saveActiveDraft() {
      if (!this.active || !this.startTs) return;
      try {
        const draft = {
          startTs: this.startTs,
          lastSavedTs: Date.now(),
          selectedTags: [...this.selectedTags],
          memo: this.memo,
          totalSnoreSec: Math.round(this.totalSnoreSec),
          sessionMaxDb: Math.round(this.sessionMaxDb),
          clips: [...this.clips],
          hypnogram: this.buildHypnogramFromActivity(),
          startBattery: this.startBattery,
          currentBattery: this.currentBattery,
          wasCharging: this.wasCharging
        };
        localStorage.setItem(DRAFT_KEY, JSON.stringify(draft));
      } catch (e) {}
    },

    clearActiveDraft() {
      try { localStorage.removeItem(DRAFT_KEY); } catch (e) {}
    },

    buildHypnogramFromActivity() {
      const valid = this.activityBuckets.filter(Boolean);
      if (valid.length < 4) {
        return Array.from({ length: 12 }, (_, i) => (i === 0 || i === 11 ? 3 : [1, 0, 0, 1, 2, 1][i % 6]));
      }
      // Sample into 24 display points across the night
      const points = 24;
      const out = [];
      for (let i = 0; i < points; i++) {
        if (i === 0 || i === points - 1) { out.push(3); continue; }
        const idx = Math.min(valid.length - 1, Math.floor((i / points) * valid.length));
        const b = valid[idx];
        const loudRatio = b.loudCount / Math.max(1, b.count);
        const avgDb = b.dbSum / Math.max(1, b.count);
        if (loudRatio > 0.35 && avgDb > this.baselineDb + 12) out.push(2); // REM / active snoring
        else if (loudRatio > 0.14) out.push(1); // Light sleep
        else out.push(0); // Quiet / deep sleep
      }
      return out;
    },

    async stop() {
      if (this.isStopping) return;
      if (!this.active) {
        // Failsafe: if UI somehow got stuck on active panel while active=false, restore UI cleanly
        const idleEl = document.getElementById('monitorIdlePanel');
        const actEl = document.getElementById('monitorActivePanel');
        if (idleEl) idleEl.style.display = 'block';
        if (actEl) actEl.style.display = 'none';
        setText('quickStartBtn', '🐑 측정 시작');
        exitOledBlackout();
        return;
      }
      this.isStopping = true;
      this.active = false;

      try {
        clearInterval(this.delayTimer);
        clearInterval(this.simTimer);
        clearInterval(this.clockTimer);
        clearInterval(this.checkpointTimer);
        clearInterval(this.nativePollTimer);
        clearTimeout(this.blackoutTimer);
        exitOledBlackout();

        // Native Android ForegroundService stop path
        const nativePlugin = this.usingNative ? getNativeSnorePlugin() : null;
        if (nativePlugin) {
          this.usingNative = false;
          const nativeRes = await withTimeout(nativePlugin.stopMonitoring(), 5000, null);

          const idleEl = document.getElementById('monitorIdlePanel');
          const actEl = document.getElementById('monitorActivePanel');
          if (idleEl) idleEl.style.display = 'block';
          if (actEl) actEl.style.display = 'none';
          setText('quickStartBtn', '🐑 측정 시작');

          const endTs = (nativeRes && nativeRes.endTs) || Date.now();
          const safeStartTs = (nativeRes && nativeRes.startTs) || this.startTs || (endTs - 60000);
          const elapsedMin = Math.max(1, Math.round((endTs - safeStartTs) / 60000));
          const todayStr = fmtDate(new Date(endTs));
          const startD = new Date(safeStartTs);
          const endD = new Date(endTs);

          let battery = null;
          if (nativeRes && typeof nativeRes.startBattery === 'number' && nativeRes.startBattery >= 0 && nativeRes.endBattery >= 0) {
            const drained = nativeRes.startBattery - nativeRes.endBattery;
            battery = {
              startLevel: nativeRes.startBattery,
              endLevel: nativeRes.endBattery,
              diff: nativeRes.endBattery - nativeRes.startBattery,
              drainPerHour: elapsedMin >= 5 && drained > 0
                ? Math.round((drained / (elapsedMin / 60)) * 10) / 10
                : 0,
              startCharging: !!nativeRes.startCharging,
              endCharging: !!nativeRes.endCharging,
              wasCharging: !!nativeRes.wasCharging
            };
          }

          const nativeClips = (nativeRes && Array.isArray(nativeRes.clips))
            ? nativeRes.clips.map((c) => ({
                id: c.id || `nclip_${Date.now()}_${Math.random()}`,
                timeStr: c.timeStr || '00:00',
                minuteOffset: c.minuteOffset || 1,
                type: c.type === 'apnea' ? 'apnea' : 'snore',
                durationSec: c.durationSec || 30,
                pauseSec: c.pauseSec || 0,
                pauseStartSec: c.pauseStartSec || 0,
                pauseEndSec: c.pauseEndSec || 0,
                peakDb: Math.round(c.peakDb || 55),
                preSnoreDb: Math.round(c.preSnoreDb || 0),
                quietAvgDb: Math.round(c.quietAvgDb || 0),
                gaspDb: Math.round(c.gaspDb || 0),
                dropDb: Math.round(c.dropDb || 0),
                apneaConfidence: c.type === 'apnea' ? (c.apneaConfidence || getApneaConfidence(c)) : 0,
                waveform: Array.isArray(c.waveform) ? c.waveform : [],
                nativePath: c.filePath || '',
                hasAudioBlob: !!c.filePath,
                excluded: false,
                starred: false
              }))
            : [];

          const session = {
            id: `sess_${todayStr}`,
            date: todayStr,
            startTime: `${String(startD.getHours()).padStart(2, '0')}:${String(startD.getMinutes()).padStart(2, '0')}`,
            endTime: `${String(endD.getHours()).padStart(2, '0')}:${String(endD.getMinutes()).padStart(2, '0')}`,
            totalSleepMin: elapsedMin,
            measuredSnoreSec: Math.round((nativeRes && nativeRes.totalSnoreSec) || 0),
            measuredMaxDb: Math.round((nativeRes && nativeRes.maxDb) || 38),
            snoreMin: Math.round(((nativeRes && nativeRes.totalSnoreSec) || 0) / 60),
            snoreScore: 10,
            maxDb: Math.round((nativeRes && nativeRes.maxDb) || 38),
            apneaCount: 0,
            battery,
            tags: [...this.selectedTags],
            memo: this.memo,
            hypnogram: (nativeRes && Array.isArray(nativeRes.hypnogram) && nativeRes.hypnogram.length)
              ? nativeRes.hypnogram
              : [3, 1, 0, 0, 1, 2, 1, 0, 1, 3],
            clips: nativeClips,
            isSample: false
          };

          recalcSessionStats(session);
          this.clearActiveDraft();

          const saveAndShow = (sessObj) => {
            const idx = state.sessions.findIndex((s) => s.date === sessObj.date);
            if (idx >= 0) state.sessions[idx] = sessObj;
            else state.sessions.push(sessObj);
            saveState();
            this.setMood('refreshed', '잘 주무셨나요? 리포트가 완성됐어요!', '오늘 밤 기록이 달력에 안전하게 보관되었어요.');
            showToast('오늘 수면 리포트가 달력에 저장되었어요 🐑');
            openReport(sessObj.date);
          };

          if (elapsedMin < 5) {
            ui.pendingShortSession = { session, saveAndShow };
            const clipTxt = session.clips.length ? ` (감지 클립 ${session.clips.length}건)` : '';
            setText(
              'shortSessionDesc',
              `측정 시간이 ${elapsedMin}분${clipTxt}으로 짧아요. 시험 삼아 켜보신 거라면 달력에 남기지 않고 취소할 수 있어요.`
            );
            const modal = document.getElementById('shortSessionBackdrop');
            if (modal) modal.classList.add('open');
            this.setMood('calm', '측정이 종료되었어요', '기록을 저장할지 선택해 주세요.');
            return;
          }

          saveAndShow(session);
          return;
        }

        // Finalize any in-progress clip (max 1.2s wait)
        if (this.isCapturing && this.captureSamples >= PCM_RATE * 3) {
          await withTimeout(this.finalizeActiveCapture(), 1200, null);
        } else {
          this.isCapturing = false;
          this.captureChunks = [];
        }

        // Safely tear down audio & wake lock
        if (this.workletNode) {
          try { this.workletNode.disconnect(); } catch (e) {}
          this.workletNode = null;
        }
        if (this.scriptNode) {
          try { this.scriptNode.disconnect(); } catch (e) {}
          this.scriptNode = null;
        }
        if (this.silentGain) {
          try { this.silentGain.disconnect(); } catch (e) {}
          this.silentGain = null;
        }
        if (this.stream) {
          try { this.stream.getTracks().forEach((t) => t.stop()); } catch (e) {}
          this.stream = null;
        }
        if (this.audioCtx) {
          try { this.audioCtx.close().catch(() => {}); } catch (e) {}
          this.audioCtx = null;
        }
        if (this.wakeLock) {
          try { this.wakeLock.release().catch(() => {}); } catch (e) {}
          this.wakeLock = null;
        }
        this.ringBuf = null;

        // Read final battery with strict 800ms timeout; fallback to last observed battery level
        const endBatSnap = (await readBatterySnapshot(800)) || this.currentBattery;
        if (this.batteryMgr && this._batHandler) {
          try {
            this.batteryMgr.removeEventListener('levelchange', this._batHandler);
            this.batteryMgr.removeEventListener('chargingchange', this._batHandler);
          } catch (e) {}
        }
        this.batteryMgr = null;

        // Restore Idle UI immediately
        const idleEl = document.getElementById('monitorIdlePanel');
        const actEl = document.getElementById('monitorActivePanel');
        if (idleEl) idleEl.style.display = 'block';
        if (actEl) actEl.style.display = 'none';
        setText('quickStartBtn', '🐑 측정 시작');

        // Build session object
        const endTs = Date.now();
        const safeStartTs = this.startTs || (endTs - 60000);
        const elapsedMin = Math.max(1, Math.round((endTs - safeStartTs) / 60000));
        const todayStr = fmtDate(new Date());
        const startD = new Date(safeStartTs);
        const endD = new Date(endTs);

        let battery = null;
        if (this.startBattery && endBatSnap && endBatSnap.level != null) {
          const startLv = this.startBattery.level;
          const endLv = endBatSnap.level;
          const drained = startLv - endLv;
          battery = {
            startLevel: startLv,
            endLevel: endLv,
            diff: endLv - startLv,
            drainPerHour: elapsedMin >= 5 && drained > 0
              ? Math.round((drained / (elapsedMin / 60)) * 10) / 10
              : 0,
            startCharging: this.startBattery.charging,
            endCharging: !!endBatSnap.charging,
            wasCharging: this.wasCharging || !!endBatSnap.charging
          };
        }

        const session = {
          id: `sess_${todayStr}`,
          date: todayStr,
          startTime: `${String(startD.getHours()).padStart(2, '0')}:${String(startD.getMinutes()).padStart(2, '0')}`,
          endTime: `${String(endD.getHours()).padStart(2, '0')}:${String(endD.getMinutes()).padStart(2, '0')}`,
          totalSleepMin: elapsedMin,
          measuredSnoreSec: Math.round(this.totalSnoreSec),
          measuredMaxDb: Math.round(this.sessionMaxDb),
          snoreMin: Math.round(this.totalSnoreSec / 60),
          snoreScore: 10,
          maxDb: Math.round(this.sessionMaxDb),
          apneaCount: 0,
          battery,
          tags: [...this.selectedTags],
          memo: this.memo,
          hypnogram: this.buildHypnogramFromActivity(),
          clips: [...this.clips],
          isSample: false
        };

        recalcSessionStats(session);
        this.clearActiveDraft();

        const saveAndShow = (sessObj) => {
          const idx = state.sessions.findIndex((s) => s.date === sessObj.date);
          if (idx >= 0) state.sessions[idx] = sessObj;
          else state.sessions.push(sessObj);
          saveState();
          this.setMood('refreshed', '잘 주무셨나요? 리포트가 완성됐어요!', '오늘 밤 기록이 달력에 안전하게 보관되었어요.');
          showToast('오늘 수면 리포트가 달력에 저장되었어요 🐑');
          openReport(sessObj.date);
        };

        if (elapsedMin < 5) {
          ui.pendingShortSession = { session, saveAndShow };
          const clipTxt = session.clips.length ? ` (감지 클립 ${session.clips.length}건)` : '';
          setText(
            'shortSessionDesc',
            `측정 시간이 ${elapsedMin}분${clipTxt}으로 짧아요. 시험 삼아 켜보신 거라면 달력에 남기지 않고 취소할 수 있어요.`
          );
          const modal = document.getElementById('shortSessionBackdrop');
          if (modal) modal.classList.add('open');
          this.setMood('calm', '측정이 종료되었어요', '기록을 저장할지 선택해 주세요.');
          return;
        }

        saveAndShow(session);
      } catch (err) {
        const idleEl = document.getElementById('monitorIdlePanel');
        const actEl = document.getElementById('monitorActivePanel');
        if (idleEl) idleEl.style.display = 'block';
        if (actEl) actEl.style.display = 'none';
        setText('quickStartBtn', '🐑 측정 시작');
        showToast('측정을 종료했어요');
      } finally {
        this.isStopping = false;
      }
    }
  };

  // =========================================================
  // 10. FULLSCREEN PITCH-BLACK OLED OVERLAY
  // =========================================================
  let oledFadeTimer = null;
  let lastOledTap = 0;

  function isFullscreenActive() {
    return !!(document.fullscreenElement || document.webkitFullscreenElement);
  }

  function tryRequestFullscreen() {
    const el = document.documentElement;
    try {
      if (el.requestFullscreen) {
        const p = el.requestFullscreen({ navigationUI: 'hide' });
        if (p && p.catch) p.catch(() => {});
      } else if (el.webkitRequestFullscreen) {
        el.webkitRequestFullscreen();
      }
    } catch (e) { /* ignored if browser blocks without gesture */ }
  }

  function tryExitFullscreen() {
    try {
      if (document.fullscreenElement && document.exitFullscreen) {
        document.exitFullscreen().catch(() => {});
      } else if (document.webkitFullscreenElement && document.webkitExitFullscreen) {
        document.webkitExitFullscreen();
      }
    } catch (e) {}
  }

  function updateOledClockOnce() {
    const now = new Date();
    document.getElementById('oledClock').textContent =
      `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
  }

  function scheduleOledPitchBlack(delayMs = 4000) {
    clearTimeout(oledFadeTimer);
    const overlay = document.getElementById('oledOverlay');
    overlay.classList.remove('pitch-black');
    oledFadeTimer = setTimeout(() => {
      if (overlay.classList.contains('active')) {
        overlay.classList.add('pitch-black');
      }
    }, delayMs);
  }

  function enterOledBlackout(fromUserGesture = false) {
    updateOledClockOnce();
    document.body.classList.add('oled-blackout');
    const overlay = document.getElementById('oledOverlay');
    overlay.classList.add('active');
    if (fromUserGesture) {
      tryRequestFullscreen();
    }
    const sub = document.getElementById('oledSubHint');
    sub.innerHTML = isFullscreenActive() || fromUserGesture
      ? '4초 뒤 글자도 완전히 꺼집니다 (빛 0%)<br/>한 번 터치: 시계 확인 · 두 번 터치: 절전 해제'
      : '한 번 터치하면 상·하단 바까지 숨기는 전체화면으로 전환돼요<br/>두 번 터치: 절전 해제';
    scheduleOledPitchBlack(4000);
  }

  function exitOledBlackout() {
    clearTimeout(oledFadeTimer);
    document.body.classList.remove('oled-blackout');
    const overlay = document.getElementById('oledOverlay');
    if (overlay) {
      overlay.classList.remove('active');
      overlay.classList.remove('pitch-black');
    }
    tryExitFullscreen();
    if (Monitor.active) Monitor.updateElapsedUI();
  }

  document.getElementById('oledOverlay').addEventListener('click', () => {
    const now = Date.now();
    if (now - lastOledTap < 420) {
      exitOledBlackout();
      showToast('절전 화면을 해제했어요');
      lastOledTap = 0;
      return;
    }
    lastOledTap = now;
    // Single tap: enter fullscreen if not yet fullscreen, peek dim clock for 3.5s, then pure black again
    if (!isFullscreenActive()) {
      tryRequestFullscreen();
    }
    updateOledClockOnce();
    scheduleOledPitchBlack(3500);
  });

  document.addEventListener('visibilitychange', () => {
    if (Monitor.active) {
      Monitor.saveActiveDraft();
      if (document.visibilityState === 'visible') {
        Monitor.requestWakeLock().catch(() => {});
        Monitor.updateElapsedUI();
      }
    }
  });
  window.addEventListener('pagehide', () => {
    if (Monitor.active) Monitor.saveActiveDraft();
  });

  // =========================================================
  // 11. AUDIO CLIP PLAYBACK WITH INTERACTIVE PROGRESS & SEEK
  // =========================================================
  let currentAudioEl = null;
  let currentAudioUrl = null;
  let synthTimer = null;

  function stopAudioPlayback() {
    if (currentAudioEl) {
      currentAudioEl.pause();
      currentAudioEl.ontimeupdate = null;
      currentAudioEl.onended = null;
      currentAudioEl = null;
    }
    if (currentAudioUrl) {
      URL.revokeObjectURL(currentAudioUrl);
      currentAudioUrl = null;
    }
    clearTimeout(synthTimer);
    ui.playingClipId = null;
    document.querySelectorAll('.clip-item.playing').forEach((el) => {
      el.classList.remove('playing');
      const pb = el.querySelector('.clip-player-bar');
      if (pb) pb.style.display = 'none';
      el.querySelectorAll('.wave-bar.played').forEach((b) => b.classList.remove('played'));
    });
    document.querySelectorAll('.play-btn').forEach((b) => (b.textContent = '▶'));
  }

  function updateClipProgressUI(clipId, curSec, durSec) {
    const item = document.querySelector(`.clip-item[data-clip-id="${clipId}"]`);
    if (!item) return;
    const ratio = durSec > 0 ? Math.min(1, Math.max(0, curSec / durSec)) : 0;
    const seek = item.querySelector('.clip-seek');
    const timeLbl = item.querySelector('.clip-time-lbl');
    if (seek) seek.value = String(Math.round(ratio * 100));
    if (timeLbl) timeLbl.textContent = `${fmtSecMS(curSec)} / ${fmtSecMS(durSec)}`;
    const bars = item.querySelectorAll('.wave-bar');
    const playedCount = Math.round(ratio * bars.length);
    bars.forEach((b, idx) => b.classList.toggle('played', idx < playedCount));
  }

  async function playClip(clip, seekRatio = null) {
    if (ui.playingClipId === clip.id && seekRatio === null) {
      stopAudioPlayback();
      return;
    }

    // If already playing this clip and user tapped waveform to seek
    if (ui.playingClipId === clip.id && seekRatio !== null && currentAudioEl && currentAudioEl.duration) {
      currentAudioEl.currentTime = Math.max(0, Math.min(currentAudioEl.duration, currentAudioEl.duration * seekRatio));
      updateClipProgressUI(clip.id, currentAudioEl.currentTime, currentAudioEl.duration);
      return;
    }

    stopAudioPlayback();
    ui.playingClipId = clip.id;
    const item = document.querySelector(`.clip-item[data-clip-id="${clip.id}"]`);
    if (item) {
      item.classList.add('playing');
      const btn = item.querySelector('.play-btn');
      if (btn) btn.textContent = '❚❚';
      const pb = item.querySelector('.clip-player-bar');
      if (pb) pb.style.display = 'flex';
    }

    // Native Android WAV playback via Capacitor file server
    if (clip.nativePath) {
      try {
        let srcUrl = '';
        if (window.Capacitor && typeof window.Capacitor.convertFileSrc === 'function') {
          srcUrl = window.Capacitor.convertFileSrc(clip.nativePath);
        }
        if (srcUrl) {
          currentAudioEl = new Audio(srcUrl);
          currentAudioEl.onloadedmetadata = () => {
            const dur = isFinite(currentAudioEl.duration) ? currentAudioEl.duration : (clip.durationSec || 30);
            if (seekRatio !== null) currentAudioEl.currentTime = dur * seekRatio;
            updateClipProgressUI(clip.id, currentAudioEl.currentTime, dur);
          };
          currentAudioEl.ontimeupdate = () => {
            if (!currentAudioEl) return;
            const dur = isFinite(currentAudioEl.duration) ? currentAudioEl.duration : (clip.durationSec || 30);
            updateClipProgressUI(clip.id, currentAudioEl.currentTime, dur);
          };
          currentAudioEl.onended = () => stopAudioPlayback();
          await currentAudioEl.play();
          return;
        }
      } catch (e) {
        // fallback to native base64 read if convertFileSrc failed
        const np = getNativeSnorePlugin();
        if (np && np.readClipBase64) {
          try {
            const r = await np.readClipBase64({ filePath: clip.nativePath });
            if (r && r.dataUrl) {
              currentAudioEl = new Audio(r.dataUrl);
              currentAudioEl.onloadedmetadata = () => {
                const dur = isFinite(currentAudioEl.duration) ? currentAudioEl.duration : (clip.durationSec || 30);
                if (seekRatio !== null) currentAudioEl.currentTime = dur * seekRatio;
                updateClipProgressUI(clip.id, currentAudioEl.currentTime, dur);
              };
              currentAudioEl.ontimeupdate = () => {
                if (!currentAudioEl) return;
                const dur = isFinite(currentAudioEl.duration) ? currentAudioEl.duration : (clip.durationSec || 30);
                updateClipProgressUI(clip.id, currentAudioEl.currentTime, dur);
              };
              currentAudioEl.onended = () => stopAudioPlayback();
              await currentAudioEl.play();
              return;
            }
          } catch (_) {}
        }
        stopAudioPlayback();
        showToast('녹음 파일을 찾을 수 없어요');
        return;
      }
    }

    if (clip.hasAudioBlob) {
      const rec = await ClipStore.get(clip.id);
      if (rec && rec.blob) {
        currentAudioUrl = URL.createObjectURL(rec.blob);
        currentAudioEl = new Audio(currentAudioUrl);
        currentAudioEl.onloadedmetadata = () => {
          const dur = isFinite(currentAudioEl.duration) ? currentAudioEl.duration : (clip.durationSec || 30);
          if (seekRatio !== null) {
            currentAudioEl.currentTime = dur * seekRatio;
          }
          updateClipProgressUI(clip.id, currentAudioEl.currentTime, dur);
        };
        currentAudioEl.ontimeupdate = () => {
          if (!currentAudioEl) return;
          const dur = isFinite(currentAudioEl.duration) ? currentAudioEl.duration : (clip.durationSec || 30);
          updateClipProgressUI(clip.id, currentAudioEl.currentTime, dur);
        };
        currentAudioEl.onended = () => stopAudioPlayback();
        currentAudioEl.play().catch(() => stopAudioPlayback());
        return;
      }
    }

    // Synthesized demo preview for sample clips
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      const ctx = new AudioCtx();
      const now = ctx.currentTime;
      const playTone = (start, dur, freq, gainPeak) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'sawtooth';
        osc.frequency.setValueAtTime(freq, start);
        const filter = ctx.createBiquadFilter();
        filter.type = 'lowpass';
        filter.frequency.setValueAtTime(260, start);
        gain.gain.setValueAtTime(0.001, start);
        gain.gain.linearRampToValueAtTime(gainPeak, start + dur * 0.4);
        gain.gain.exponentialRampToValueAtTime(0.001, start + dur);
        osc.connect(filter).connect(gain).connect(ctx.destination);
        osc.start(start);
        osc.stop(start + dur);
      };

      if (clip.type === 'apnea') {
        playTone(now, 0.85, 95, 0.08);
        playTone(now + 2.2, 0.65, 165, 0.14);
        showToast(`샘플 미리듣기: 코골이 → ${clip.pauseSec}초 정지 → 헐떡임`);
        synthTimer = setTimeout(() => { ctx.close(); stopAudioPlayback(); }, 3100);
      } else {
        playTone(now, 0.9, 105, 0.09);
        playTone(now + 1.3, 0.95, 98, 0.1);
        showToast('샘플 코골이 패턴 미리듣기 중');
        synthTimer = setTimeout(() => { ctx.close(); stopAudioPlayback(); }, 2500);
      }
    } catch (e) {
      stopAudioPlayback();
    }
  }

  // =========================================================
  // 12. SCREEN RENDERERS
  // =========================================================
  function switchTab(tab) {
    stopAudioPlayback();
    ui.activeTab = tab;
    document.querySelectorAll('.screen').forEach((s) => s.classList.remove('active'));
    document.getElementById(`screen-${tab}`).classList.add('active');
    document.querySelectorAll('.nav-item').forEach((b) => {
      b.classList.toggle('active', b.dataset.tab === tab);
    });

    if (tab === 'monitor') renderMonitorScreen();
    if (tab === 'calendar') renderCalendarScreen();
    if (tab === 'insights') renderInsightsScreen();
    if (tab === 'settings') renderSettingsScreen();
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  // --- MONITOR SCREEN ---
  function renderMonitorScreen() {
    if (!Monitor.active) {
      const wrap = document.getElementById('heroSheep');
      wrap.className = 'sheep-wrap mood-calm';
      wrap.innerHTML = renderSheepSvg('calm', 168);
    }

    const preview = document.getElementById('todayTagsPreview');
    const tags = state.yesterdayTags.map(getTagById).filter(Boolean);
    preview.innerHTML = tags.length
      ? `<span class="muted" style="width:100%;font-size:11.5px;">어제 사용한 태그:</span>` +
        tags.map((t) => `<span class="chip chip-sm">${t.emoji} ${t.name}</span>`).join('')
      : `<span class="muted" style="font-size:12px;">비강확장기, 음주 등 오늘의 요인을 기록해 보세요</span>`;

    const latest = getLatestSession();
    const card = document.getElementById('latestNightCard');
    if (!latest) {
      card.innerHTML = `
        <div class="card-title">🌙 아직 수면 기록이 없어요</div>
        <p class="muted" style="margin:6px 0 0;">오늘 밤 첫 측정을 시작하면 양 캐릭터가 매일 밤 기록을 달력에 차곡차곡 모아드려요.</p>`;
      return;
    }

    const badgeColor = latest.snoreScore <= 30 ? 'var(--mint)' : latest.snoreScore <= 60 ? 'var(--amber)' : 'var(--coral)';
    const batTxt = formatBatteryBadge(latest.battery);
    card.innerHTML = `
      <div class="card-title-row">
        <div class="card-title">🛌 최근 기록 (${latest.date} · ${dayOfWeekKr(latest.date)})</div>
        <button class="pill-btn" id="openLatestReportBtn">상세 보기 ›</button>
      </div>
      <div class="live-metrics" style="margin:8px 0 6px;">
        <div class="metric-box">
          <div class="metric-lbl">수면 시간</div>
          <div class="metric-val" style="font-size:15px;">${fmtMinShort(latest.totalSleepMin)}</div>
        </div>
        <div class="metric-box">
          <div class="metric-lbl">코골이 점수</div>
          <div class="metric-val" style="font-size:16px;color:${badgeColor};">${latest.snoreScore}점</div>
        </div>
        <div class="metric-box">
          <div class="metric-lbl">무호흡 의심</div>
          <div class="metric-val" style="font-size:16px;color:${latest.apneaCount ? 'var(--coral)' : 'var(--mint)'};">${latest.apneaCount}회</div>
        </div>
      </div>
      ${batTxt ? `<div class="muted" style="font-size:11.5px;margin-top:6px;">${batTxt}</div>` : ''}
      <div class="chip-group" style="margin-top:8px;">
        ${(latest.tags || []).map((id) => {
          const t = getTagById(id);
          return t ? `<span class="chip chip-sm">${t.emoji} ${t.name}</span>` : '';
        }).join('')}
      </div>`;
    document.getElementById('openLatestReportBtn').onclick = () => openReport(latest.date);
  }

  // --- CALENDAR SCREEN ---
  function renderCalendarScreen() {
    document.getElementById('calMonthLabel').textContent = `${ui.calYear}년 ${ui.calMonth + 1}월`;

    const sel = document.getElementById('calFactorFilter');
    const prevVal = ui.calFilterTag;
    sel.innerHTML = `<option value="all">전체 요인 보기</option>` +
      ['remedy', 'lifestyle', 'environment'].map((cat) => {
        const items = state.tags.filter((t) => t.category === cat);
        if (!items.length) return '';
        return `<optgroup label="${CATEGORY_LABELS[cat]}">` +
          items.map((t) => `<option value="${t.id}">${t.emoji} ${t.name}</option>`).join('') +
          `</optgroup>`;
      }).join('');
    sel.value = prevVal;

    const monthPrefix = `${ui.calYear}-${String(ui.calMonth + 1).padStart(2, '0')}`;
    const monthSessions = state.sessions.filter((s) => s.date.startsWith(monthPrefix));
    const filteredMonth = ui.calFilterTag === 'all'
      ? monthSessions
      : monthSessions.filter((s) => (s.tags || []).includes(ui.calFilterTag));

    const avgSleep = filteredMonth.length
      ? Math.round(filteredMonth.reduce((a, b) => a + b.totalSleepMin, 0) / filteredMonth.length)
      : 0;
    const avgSnore = filteredMonth.length
      ? Math.round(filteredMonth.reduce((a, b) => a + b.snoreMin, 0) / filteredMonth.length)
      : 0;
    const apneaDays = filteredMonth.filter((s) => s.apneaCount > 0).length;

    document.getElementById('calMonthSummary').innerHTML = `
      <div class="metric-box">
        <div class="metric-lbl">평균 수면 (${filteredMonth.length}일)</div>
        <div class="metric-val" style="font-size:15px;">${avgSleep ? fmtMinShort(avgSleep) : '-'}</div>
      </div>
      <div class="metric-box">
        <div class="metric-lbl">평균 코골이</div>
        <div class="metric-val" style="font-size:15px;">${filteredMonth.length ? `${avgSnore}분` : '-'}</div>
      </div>
      <div class="metric-box">
        <div class="metric-lbl">무호흡 주의일</div>
        <div class="metric-val" style="font-size:15px;color:${apneaDays ? 'var(--coral)' : 'var(--mint)'};">${apneaDays}일</div>
      </div>`;

    const firstDay = new Date(ui.calYear, ui.calMonth, 1).getDay();
    const daysInMonth = new Date(ui.calYear, ui.calMonth + 1, 0).getDate();
    const grid = document.getElementById('calGrid');
    let html = '';
    for (let i = 0; i < firstDay; i++) html += `<div class="cal-cell empty"></div>`;

    for (let d = 1; d <= daysInMonth; d++) {
      const dateStr = `${monthPrefix}-${String(d).padStart(2, '0')}`;
      const s = getSessionByDate(dateStr);
      const matchesFilter = ui.calFilterTag === 'all' || (s && (s.tags || []).includes(ui.calFilterTag));
      const classes = [
        'cal-cell',
        s ? 'has-data' : '',
        ui.selectedDate === dateStr ? 'selected' : '',
        ui.calFilterTag !== 'all' && !matchesFilter ? 'dimmed' : ''
      ].join(' ');
      html += `
        <button class="${classes}" data-date="${dateStr}">
          <span class="cal-day-num">${d}</span>
          ${s ? renderMiniSheepBadge(s.snoreScore) : `<span style="font-size:10px;opacity:0.2;">·</span>`}
          ${s && s.apneaCount > 0 ? `<span class="apnea-dot">!</span>` : ''}
        </button>`;
    }
    grid.innerHTML = html;
    grid.querySelectorAll('.cal-cell[data-date]').forEach((btn) => {
      btn.onclick = () => {
        ui.selectedDate = btn.dataset.date;
        renderCalendarScreen();
      };
    });

    const previewCard = document.getElementById('calPreviewCard');
    const selSess = ui.selectedDate ? getSessionByDate(ui.selectedDate) : null;
    if (!selSess) {
      previewCard.innerHTML = `
        <div class="card-title">${ui.selectedDate || ''}</div>
        <p class="muted" style="margin:6px 0 0;">이 날짜에는 저장된 수면 기록이 없어요. 다른 날짜의 양 아이콘을 눌러보세요!</p>`;
    } else {
      const batTxt = formatBatteryBadge(selSess.battery);
      previewCard.innerHTML = `
        <div class="card-title-row">
          <div class="card-title">${selSess.date} (${dayOfWeekKr(selSess.date)}) 요약</div>
          <div style="display:flex;gap:6px;align-items:center;">
            <button class="icon-btn" id="calDeleteSessionBtn" title="이 기록 삭제" style="width:30px;height:30px;font-size:13px;border-color:rgba(255,138,138,0.3);color:#FFB4B4;">🗑️</button>
            <button class="pill-btn" id="calOpenReportBtn">상세 리포트 ›</button>
          </div>
        </div>
        <div class="muted" style="margin-bottom:6px;">
          수면 <b>${fmtMinToHM(selSess.totalSleepMin)}</b> · 코골이 <b>${selSess.snoreMin}분</b> (최대 ${selSess.maxDb}dB) · 점수 <b>${selSess.snoreScore}점</b>
          ${selSess.apneaCount ? ` · <span style="color:var(--coral);font-weight:700;">무호흡 의심 ${selSess.apneaCount}회</span>` : ''}
        </div>
        ${batTxt ? `<div class="muted" style="font-size:11.5px;margin-bottom:8px;">${batTxt}</div>` : ''}
        <div class="chip-group">
          ${(selSess.tags || []).map((id) => {
            const t = getTagById(id);
            return t ? `<span class="chip chip-sm">${t.emoji} ${t.name}</span>` : '';
          }).join('') || `<span class="muted">기록된 요인 없음</span>`}
        </div>`;
      document.getElementById('calOpenReportBtn').onclick = () => openReport(selSess.date);
      document.getElementById('calDeleteSessionBtn').onclick = () => openDeleteConfirm(selSess.date);
    }
  }

  // --- REPORT SCREEN ---
  function openReport(dateStr) {
    ui.reportDate = dateStr;
    ui.reportClipFilter = 'all';
    ui.reportZoom = 1;
    stopAudioPlayback();
    document.querySelectorAll('.screen').forEach((s) => s.classList.remove('active'));
    document.getElementById('screen-report').classList.add('active');
    renderReportScreen();
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  function renderReportScreen() {
    const s = getSessionByDate(ui.reportDate);
    if (!s) return switchTab('calendar');

    document.getElementById('reportDateTitle').textContent = `${s.date} (${dayOfWeekKr(s.date)}) 리포트`;
    const mood = s.apneaCount > 0 ? 'apnea' : s.snoreScore <= 32 ? 'refreshed' : s.snoreScore <= 60 ? 'calm' : 'snoring';
    const greeting =
      mood === 'refreshed'
        ? '아주 평온한 밤이었어요! 양도 개운하게 기지개를 켜네요 ☀️'
        : mood === 'apnea'
        ? `호흡 정지 의심 구간이 ${s.apneaCount}회 감지되었어요. 앞뒤 35초 클립으로 직접 확인해 보세요.`
        : mood === 'snoring'
        ? '코골이가 다소 길었던 밤이에요. 비강확장기나 옆으로 자기를 시도해 볼까요?'
        : '무난하게 잘 주무셨어요. 시간대별 흐름을 확인해 보세요.';

    const svgW = ui.reportZoom === 2 ? 680 : 340;
    const hyp = s.hypnogram || [3, 1, 0, 0, 1, 2, 1, 0, 1, 2, 1, 3];
    const padL = 34, padR = 12, plotW = svgW - padL - padR;
    const stageY = { 3: 18, 2: 42, 1: 66, 0: 90 };
    let hypPath = '';
    hyp.forEach((st, idx) => {
      const x = padL + (idx / Math.max(1, hyp.length - 1)) * plotW;
      const y = stageY[st] ?? 66;
      hypPath += idx === 0 ? `M ${x} ${y}` : ` L ${x} ${y}`;
    });

    const activeClips = (s.clips || []).filter((c) => !c.excluded);
    const clipBars = activeClips.map((c) => {
      const ratio = Math.min(0.96, Math.max(0.04, (c.minuteOffset || 30) / Math.max(1, s.totalSleepMin)));
      const x = padL + ratio * plotW;
      const h = Math.max(8, Math.min(46, ((c.peakDb - 35) / 45) * 46));
      const color = c.type === 'apnea' ? '#FF8A8A' : c.peakDb >= 60 ? '#FFC875' : '#9AA8FF';
      return `
        <g class="chart-clip-marker" data-clip-id="${c.id}" style="cursor:pointer;">
          <rect x="${x - 4}" y="${162 - h}" width="8" height="${h}" rx="3" fill="${color}" />
          ${c.type === 'apnea' ? `<circle cx="${x}" cy="${152 - h}" r="6" fill="#FF8A8A"/><text x="${x}" y="${155 - h}" text-anchor="middle" fill="#180A0A" font-size="9" font-weight="900">!</text>` : ''}
        </g>`;
    }).join('');

    const allActiveClips = (s.clips || []).filter((c) => !c.excluded);
    const activeApneaClips = allActiveClips.filter((c) => c.type === 'apnea');
    const apneaClipSharePct = allActiveClips.length
      ? Math.round((activeApneaClips.length / allActiveClips.length) * 100)
      : 0;
    const topApneaClip = activeApneaClips.length
      ? [...activeApneaClips].sort((a, b) => getApneaConfidence(b) - getApneaConfidence(a))[0]
      : null;
    const topApneaConf = topApneaClip ? getApneaConfidence(topApneaClip) : 0;

    const filteredClips = sortReportClips(
      (s.clips || []).filter((c) => {
        if (ui.reportClipFilter === 'apnea') return c.type === 'apnea';
        if (ui.reportClipFilter === 'loud') return c.peakDb >= 60;
        return true;
      })
    );

    const scoreColor = s.snoreScore <= 30 ? 'var(--mint)' : s.snoreScore <= 60 ? 'var(--amber)' : 'var(--coral)';

    // Battery report strip (shown when recorded)
    let batteryCardHtml = '';
    if (s.battery && s.battery.startLevel != null && s.battery.endLevel != null) {
      const b = s.battery;
      const diff = b.endLevel - b.startLevel;
      const diffColor = diff < -25 ? 'var(--coral)' : diff < 0 ? 'var(--amber)' : 'var(--mint)';
      const statusLabel = b.wasCharging
        ? '충전 연결 기록 있음'
        : b.drainPerHour
        ? `시간당 약 ${b.drainPerHour}% 소모`
        : '소모 거의 없음';
      batteryCardHtml = `
        <div class="battery-report-card">
          <div>
            <div style="font-size:13px;font-weight:700;">🔋 수면 중 배터리 변화</div>
            <div class="muted" style="font-size:11.5px;margin-top:2px;">시작 ${b.startLevel}% → 종료 ${b.endLevel}% · ${statusLabel}</div>
          </div>
          <div style="font-size:19px;font-weight:800;color:${diffColor};">
            ${diff > 0 ? `+${diff}%` : `${diff}%`}
          </div>
        </div>`;
    }

    document.getElementById('reportContent').innerHTML = `
      <div class="card" style="display:flex;align-items:center;gap:12px;padding:14px 16px;">
        <div class="sheep-wrap mood-${mood}" style="flex-shrink:0;">${renderSheepSvg(mood, 82)}</div>
        <div>
          <div style="font-weight:700;font-size:14.5px;margin-bottom:4px;">${greeting}</div>
          <div class="muted">${s.startTime} ~ ${s.endTime} ${s.memo ? `· "${s.memo}"` : ''}</div>
        </div>
      </div>

      <div class="kpi-grid">
        <div class="kpi-card">
          <div class="kpi-label"><span>총 수면 시간</span><span>🌙</span></div>
          <div class="kpi-value">${fmtMinShort(s.totalSleepMin)}</div>
          <div class="kpi-sub">${s.startTime} ~ ${s.endTime}</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label"><span>코골이 시간</span><span>🔊</span></div>
          <div class="kpi-value">${s.snoreMin}분</div>
          <div class="kpi-sub">최대 ${s.maxDb}dB</div>
        </div>
        <div class="kpi-card" id="openApneaInfoCard" style="cursor:pointer;">
          <div class="kpi-label"><span>무호흡 의심</span><span style="color:var(--primary);">ⓘ 참고</span></div>
          <div class="kpi-value" style="color:${s.apneaCount ? 'var(--coral)' : 'var(--mint)'};">${s.apneaCount}회</div>
          <div class="kpi-sub">${(s.apneaCount / Math.max(1, s.totalSleepMin / 60)).toFixed(1)}회/시간${s.apneaCount ? ` · 비중 ${apneaClipSharePct}%` : ''}</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label"><span>코골이 점수</span><span>🐑</span></div>
          <div class="kpi-value" style="color:${scoreColor};">${s.snoreScore}점</div>
          <div class="kpi-sub">${s.snoreScore <= 30 ? '아주 평온함' : s.snoreScore <= 60 ? '보통 수준' : '관리 권장'}</div>
        </div>
      </div>

      ${batteryCardHtml}

      <div class="card">
        <div class="card-title-row">
          <div class="card-title">📊 수면 주기 & 코골이 타임라인</div>
          <button class="pill-btn" id="toggleZoomBtn" style="padding:4px 10px;">${ui.reportZoom === 1 ? '🔍 2x 확대' : '1x 보기'}</button>
        </div>
        <div class="chart-wrap">
          <svg width="${svgW}" height="182" viewBox="0 0 ${svgW} 182">
            <text x="4" y="21" fill="#94A1C4" font-size="9.5">각성</text>
            <text x="4" y="45" fill="#9AA8FF" font-size="9.5">REM</text>
            <text x="4" y="69" fill="#7CE0C3" font-size="9.5">얕음</text>
            <text x="4" y="93" fill="#5D7CF5" font-size="9.5">깊음</text>
            <line x1="${padL}" y1="104" x2="${svgW - padR}" y2="104" stroke="rgba(255,255,255,0.1)" stroke-dasharray="3 3"/>
            <path d="${hypPath}" stroke="#9AA8FF" stroke-width="2.6" fill="none" stroke-linejoin="round"/>
            <text x="4" y="156" fill="#94A1C4" font-size="9.5">dB</text>
            <line x1="${padL}" y1="162" x2="${svgW - padR}" y2="162" stroke="rgba(255,255,255,0.12)"/>
            ${clipBars}
            <text x="${padL}" y="176" fill="#94A1C4" font-size="9.5">${s.startTime}</text>
            <text x="${svgW - padR}" y="176" text-anchor="end" fill="#94A1C4" font-size="9.5">${s.endTime}</text>
          </svg>
        </div>
        <div class="muted" style="font-size:11px;text-align:center;">막대나 ❗ 마커를 누르면 해당 녹음 클립이 바로 재생돼요.</div>
      </div>

      <div class="card">
        <div class="card-title-row">
          <div class="card-title">🏷️ 적용된 요인 · 해결책</div>
          <button class="pill-btn" id="editReportTagsBtn">+ 수정 / 추가</button>
        </div>
        <div class="chip-group">
          ${(s.tags || []).map((id) => {
            const t = getTagById(id);
            return t ? `<span class="chip chip-sm selected">${t.emoji} ${t.name}</span>` : '';
          }).join('') || `<span class="muted">기록된 요인이 없어요. [+ 수정 / 추가]를 눌러 기록해 보세요.</span>`}
        </div>
      </div>

      <div class="card">
        <div class="card-title-row">
          <div class="card-title">🎙️ 선별 녹음 클립 (${(s.clips || []).length})</div>
          <div style="display:flex;gap:4px;">
            <button class="seg-btn ${ui.reportClipFilter === 'all' ? 'active' : ''}" data-cf="all" style="padding:4px 9px;font-size:11px;">전체</button>
            <button class="seg-btn ${ui.reportClipFilter === 'apnea' ? 'active' : ''}" data-cf="apnea" style="padding:4px 9px;font-size:11px;">무호흡!</button>
            <button class="seg-btn ${ui.reportClipFilter === 'loud' ? 'active' : ''}" data-cf="loud" style="padding:4px 9px;font-size:11px;">60dB+</button>
          </div>
        </div>
        <div class="clip-sort-banner">
          <span>📌 정렬: <b>★ 즐겨찾기</b> → <b>무호흡 의심 비중(%) 높은 순</b></span>
          <span>${activeApneaClips.length ? `무호흡 비중 <b style="color:var(--coral);">${apneaClipSharePct}%</b> · 최고 <b style="color:var(--coral);">${topApneaConf}%</b>` : '무호흡 의심 없음 (0%)'}</span>
        </div>
        <div id="clipListWrap">
          ${filteredClips.length ? filteredClips.map((c) => {
            const barCount = (c.waveform && c.waveform.length) ? c.waveform.length : 32;
            const dur = Math.max(1, c.durationSec || 30);
            const hasPauseBounds = c.type === 'apnea'
              && typeof c.pauseStartSec === 'number'
              && typeof c.pauseEndSec === 'number'
              && c.pauseEndSec > c.pauseStartSec;
            const dispPauseEnd = hasPauseBounds ? c.pauseEndSec : Math.min(dur, c.pauseEndSec || Math.max(12, dur - 10));
            const dispPauseStart = hasPauseBounds ? c.pauseStartSec : Math.max(0, dispPauseEnd - (c.pauseSec || 10));
            const pStartRatio = c.type === 'apnea' ? (dispPauseStart / dur) : 0.30;
            const pEndRatio = c.type === 'apnea' ? (dispPauseEnd / dur) : 0.71;

            const waveBars = Array.from({ length: barCount }, (_, idx) => {
              const r = idx / barCount;
              const inPause = c.type === 'apnea' && r >= pStartRatio && r <= pEndRatio;
              let hPx;
              if (c.waveform && c.waveform.length) {
                hPx = Math.max(3, Math.round((c.waveform[idx] / 100) * 20));
              } else {
                hPx = inPause ? 3 : 6 + ((idx * 17 + c.peakDb) % 14);
              }
              return `<span class="wave-bar ${inPause ? 'pause' : ''}" style="height:${hPx}px"></span>`;
            }).join('');

            const apPct = c.type === 'apnea' ? getApneaConfidence(c) : 0;
            const isTopApnea = topApneaClip && c.id === topApneaClip.id && !c.excluded;
            const itemClasses = [
              'clip-item',
              c.excluded ? 'excluded' : '',
              c.starred ? 'starred-top' : (isTopApnea ? 'top-apnea-case' : '')
            ].join(' ');

            const dbFlow = (c.type === 'apnea' && c.preSnoreDb && c.quietAvgDb)
              ? `<br/>📉 음량 변화: <b>${c.preSnoreDb}dB → ${c.quietAvgDb}dB (-${c.dropDb || (c.preSnoreDb - c.quietAvgDb)}dB) → ${c.gaspDb || c.peakDb}dB</b>`
              : '';
            const apneaHint = c.type === 'apnea'
              ? `<div class="apnea-legend-badge">🔴 ${dispPauseStart}초~${dispPauseEnd}초 호흡 정지(${c.pauseSec}초) → 헐떡임${dbFlow}
                   <div class="apnea-conf-bar-track"><div class="apnea-conf-bar-fill" style="width:${apPct}%;"></div></div>
                 </div>`
              : '';

            return `
              <div class="${itemClasses}" data-clip-id="${c.id}">
                <div class="clip-main-row">
                  <button class="play-btn" data-play="${c.id}">▶</button>
                  <div style="flex:1;min-width:0;">
                    <div style="display:flex;align-items:center;gap:5px;font-size:13px;font-weight:700;flex-wrap:wrap;">
                      ${c.starred ? `<span class="badge-star-pin">★ 즐겨찾기</span>` : ''}
                      ${isTopApnea ? `<span class="badge-top-case">🎯 최우선 확인</span>` : ''}
                      <span>${c.timeStr}</span>
                      ${c.type === 'apnea'
                        ? `<span class="badge-apnea-pct ${apPct >= 82 ? 'high' : 'mid'}">무호흡 의심 ${apPct}%</span>`
                        : `<span style="color:var(--amber);">코골이 대표 녹음</span>`}
                      ${c.hasAudioBlob ? `<span style="font-size:10px;color:var(--mint);">● 실제녹음</span>` : ''}
                    </div>
                    <div class="muted" style="font-size:11.5px;margin-top:2px;">${c.durationSec}초 · 최대 ${c.peakDb}dB ${c.excluded ? '· 오탐 제외됨' : ''}</div>
                    ${apneaHint}
                    <div class="clip-wave" data-wave-seek="${c.id}" title="원하는 위치를 누르면 바로 이동해요">${waveBars}</div>
                  </div>
                  <button class="icon-btn" data-star="${c.id}" title="즐겨찾기 상단 고정" style="width:30px;height:30px;font-size:13px;color:${c.starred ? '#FFE79B' : 'var(--muted)'};">${c.starred ? '★' : '☆'}</button>
                  <button class="icon-btn" data-exclude="${c.id}" title="오탐 제외" style="width:30px;height:30px;font-size:13px;">${c.excluded ? '↺' : '✕'}</button>
                </div>
                <div class="clip-player-bar" style="display:none;">
                  <span class="clip-time-lbl">0:00 / ${fmtSecMS(c.durationSec)}</span>
                  <input type="range" class="clip-seek" data-seek-input="${c.id}" min="0" max="100" value="0" />
                </div>
              </div>`;
          }).join('') : `<p class="muted" style="text-align:center;margin:12px 0;">해당 조건의 녹음 클립이 없어요.</p>`}
        </div>
      </div>

      <div style="margin:6px 0 10px;">
        <button class="btn-danger" id="deleteThisReportBtn" style="width:100%;padding:13px;">🗑️ 이 날의 수면 기록 삭제하기</button>
      </div>`;

    document.getElementById('deleteThisReportBtn').onclick = () => openDeleteConfirm(s.date);
    document.getElementById('openApneaInfoCard').onclick = () => {
      document.getElementById('apneaInfoBackdrop').classList.add('open');
    };
    document.getElementById('toggleZoomBtn').onclick = () => {
      ui.reportZoom = ui.reportZoom === 1 ? 2 : 1;
      renderReportScreen();
    };
    document.getElementById('editReportTagsBtn').onclick = () => openTagSheet('edit', s);

    document.querySelectorAll('[data-cf]').forEach((btn) => {
      btn.onclick = () => {
        ui.reportClipFilter = btn.dataset.cf;
        renderReportScreen();
      };
    });

    document.querySelectorAll('.chart-clip-marker').forEach((g) => {
      g.onclick = () => {
        const clip = s.clips.find((c) => c.id === g.dataset.clipId);
        if (clip) {
          playClip(clip);
          const el = document.querySelector(`.clip-item[data-clip-id="${clip.id}"]`);
          if (el) el.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
      };
    });

    document.querySelectorAll('[data-play]').forEach((btn) => {
      btn.onclick = () => {
        const clip = s.clips.find((c) => c.id === btn.dataset.play);
        if (clip) playClip(clip);
      };
    });

    document.querySelectorAll('[data-wave-seek]').forEach((el) => {
      el.onclick = (ev) => {
        const clip = s.clips.find((c) => c.id === el.dataset.waveSeek);
        if (!clip) return;
        const rect = el.getBoundingClientRect();
        const ratio = Math.max(0, Math.min(1, (ev.clientX - rect.left) / Math.max(1, rect.width)));
        playClip(clip, ratio);
      };
    });

    document.querySelectorAll('[data-seek-input]').forEach((inp) => {
      inp.oninput = () => {
        if (ui.playingClipId === inp.dataset.seekInput && currentAudioEl && isFinite(currentAudioEl.duration)) {
          currentAudioEl.currentTime = (Number(inp.value) / 100) * currentAudioEl.duration;
        }
      };
    });

    document.querySelectorAll('[data-star]').forEach((btn) => {
      btn.onclick = () => {
        const clip = s.clips.find((c) => c.id === btn.dataset.star);
        if (clip) {
          clip.starred = !clip.starred;
          saveState();
          renderReportScreen();
          showToast(clip.starred ? '★ 즐겨찾기 고정 · 최상단으로 이동했어요' : '즐겨찾기를 해제했어요');
        }
      };
    });

    document.querySelectorAll('[data-exclude]').forEach((btn) => {
      btn.onclick = () => {
        const clip = s.clips.find((c) => c.id === btn.dataset.exclude);
        if (clip) {
          clip.excluded = !clip.excluded;
          recalcSessionStats(s);
          saveState();
          renderReportScreen();
          showToast(clip.excluded ? '오탐 제외 완료 · 점수가 재계산되었어요' : '클립을 다시 포함했어요');
        }
      };
    });
  }

  // --- INSIGHTS SCREEN ---
  function getInsightDateBounds() {
    const latest = getLatestSession();
    const endD = latest ? parseDate(latest.date) : new Date();
    if (ui.insightRange === 'custom' && ui.customStart && ui.customEnd) {
      return { startStr: ui.customStart, endStr: ui.customEnd, label: `${ui.customStart} ~ ${ui.customEnd}` };
    }
    const daysMap = { '14d': 13, '1m': 29, '3m': 89, '6m': 179, '1y': 364 };
    const labelMap = { '14d': '최근 14일', '1m': '최근 1개월', '3m': '최근 3개월', '6m': '최근 6개월', '1y': '최근 1년' };
    const startD = addDays(endD, -(daysMap[ui.insightRange] || 13));
    return { startStr: fmtDate(startD), endStr: fmtDate(endD), label: labelMap[ui.insightRange] || '최근 14일' };
  }

  function renderInsightsScreen() {
    const { startStr, endStr, label } = getInsightDateBounds();
    document.getElementById('insightRangeLabel').textContent = label;
    document.getElementById('customStartDate').value = ui.customStart || startStr;
    document.getElementById('customEndDate').value = ui.customEnd || endStr;
    document.getElementById('customRangeBox').classList.toggle('open', ui.insightRange === 'custom');

    document.querySelectorAll('#periodPresetRow .seg-btn').forEach((b) => {
      b.classList.toggle('active', b.dataset.range === ui.insightRange);
    });
    document.querySelectorAll('#metricSwitchRow .seg-btn').forEach((b) => {
      b.classList.toggle('active', b.dataset.metric === ui.insightMetric);
    });

    const inRange = state.sessions
      .filter((s) => s.date >= startStr && s.date <= endStr)
      .sort((a, b) => a.date.localeCompare(b.date));

    const spanDays = Math.max(1, Math.round((parseDate(endStr) - parseDate(startStr)) / 86400000) + 1);

    const avgScore = inRange.length ? Math.round(inRange.reduce((a, b) => a + b.snoreScore, 0) / inRange.length) : 0;
    const avgSnore = inRange.length ? Math.round(inRange.reduce((a, b) => a + b.snoreMin, 0) / inRange.length) : 0;
    const totalApnea = inRange.reduce((a, b) => a + (b.apneaCount || 0), 0);

    document.getElementById('insightKpiStrip').innerHTML = `
      <div class="metric-box">
        <div class="metric-lbl">평균 점수 (${inRange.length}일)</div>
        <div class="metric-val" style="font-size:16px;color:var(--primary);">${inRange.length ? `${avgScore}점` : '-'}</div>
      </div>
      <div class="metric-box">
        <div class="metric-lbl">평균 코골이</div>
        <div class="metric-val" style="font-size:16px;">${inRange.length ? `${avgSnore}분` : '-'}</div>
      </div>
      <div class="metric-box">
        <div class="metric-lbl">누적 무호흡 의심</div>
        <div class="metric-val" style="font-size:16px;color:${totalApnea ? 'var(--coral)' : 'var(--mint)'};">${totalApnea}회</div>
      </div>`;

    renderTrendChart(inRange, spanDays);
    renderImpactComparisons(ui.insightImpactScope === 'selected' ? inRange : state.sessions);
  }

  function renderTrendChart(sessions, spanDays) {
    const svgBox = document.getElementById('trendChartSvg');
    const tip = document.getElementById('trendTooltip');
    tip.style.display = 'none';

    if (!sessions.length) {
      svgBox.innerHTML = `<div class="muted" style="padding:36px 10px;text-align:center;">선택한 기간에 저장된 기록이 없어요.</div>`;
      return;
    }

    const getVal = (s) => ui.insightMetric === 'score' ? s.snoreScore : ui.insightMetric === 'snoreMin' ? s.snoreMin : s.apneaCount;
    const unit = ui.insightMetric === 'score' ? '점' : ui.insightMetric === 'snoreMin' ? '분' : '회';

    let points = [];
    let modeLabel = '일별 기록';

    if (spanDays <= 35) {
      modeLabel = '일별 상세 추세';
      points = sessions.map((s) => ({
        label: s.date.slice(5).replace('-', '/'),
        fullLabel: `${s.date} (${dayOfWeekKr(s.date)})`,
        val: getVal(s),
        min: getVal(s),
        max: getVal(s),
        apnea: s.apneaCount,
        singleDate: s.date,
        count: 1
      }));
    } else if (spanDays <= 210) {
      modeLabel = '주간 평균 추세 (최소~최대 범위)';
      const map = new Map();
      sessions.forEach((s) => {
        const d = parseDate(s.date);
        const weekStart = addDays(d, -d.getDay());
        const key = fmtDate(weekStart);
        if (!map.has(key)) map.set(key, []);
        map.get(key).push(s);
      });
      points = [...map.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([key, arr]) => {
        const vals = arr.map(getVal);
        const avg = Math.round((vals.reduce((a, b) => a + b, 0) / vals.length) * 10) / 10;
        return {
          label: key.slice(5).replace('-', '/'),
          fullLabel: `${key} 주간 (${arr.length}일)`,
          val: avg,
          min: Math.min(...vals),
          max: Math.max(...vals),
          apnea: arr.reduce((a, b) => a + b.apneaCount, 0),
          singleDate: null,
          count: arr.length
        };
      });
    } else {
      modeLabel = '월간 평균 추세 (최소~최대 범위)';
      const map = new Map();
      sessions.forEach((s) => {
        const key = s.date.slice(0, 7);
        if (!map.has(key)) map.set(key, []);
        map.get(key).push(s);
      });
      points = [...map.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([key, arr]) => {
        const vals = arr.map(getVal);
        const avg = Math.round((vals.reduce((a, b) => a + b, 0) / vals.length) * 10) / 10;
        return {
          label: `${Number(key.slice(5))}월`,
          fullLabel: `${key.replace('-', '년 ')}월 (${arr.length}일)`,
          val: avg,
          min: Math.min(...vals),
          max: Math.max(...vals),
          apnea: arr.reduce((a, b) => a + b.apneaCount, 0),
          singleDate: null,
          count: arr.length
        };
      });
    }

    document.getElementById('trendChartHint').textContent = `${modeLabel} · 점을 터치하면 상세 수치를 볼 수 있어요.`;

    const W = 340, H = 195, padL = 32, padR = 14, padT = 18, padB = 28;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;
    const maxV = Math.max(ui.insightMetric === 'score' ? 100 : 10, ...points.map((p) => p.max)) * 1.08;

    const xOf = (i) => points.length === 1 ? padL + plotW / 2 : padL + (i / (points.length - 1)) * plotW;
    const yOf = (v) => padT + plotH - (v / maxV) * plotH;

    const grids = [0, 0.25, 0.5, 0.75, 1].map((r) => {
      const y = padT + plotH * (1 - r);
      const val = Math.round(maxV * r);
      return `<line x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" stroke="rgba(255,255,255,0.07)"/>
              <text x="${padL - 5}" y="${y + 3}" text-anchor="end" fill="#8C99BD" font-size="9">${val}</text>`;
    }).join('');

    let bandPath = '';
    if (points.length > 1 && spanDays > 35) {
      const top = points.map((p, i) => `${i === 0 ? 'M' : 'L'} ${xOf(i)} ${yOf(p.max)}`).join(' ');
      const bot = [...points].reverse().map((p, ri) => `L ${xOf(points.length - 1 - ri)} ${yOf(p.min)}`).join(' ');
      bandPath = `<path d="${top} ${bot} Z" fill="rgba(154,168,255,0.14)"/>`;
    }

    const linePath = points.map((p, i) => `${i === 0 ? 'M' : 'L'} ${xOf(i)} ${yOf(p.val)}`).join(' ');
    const areaPath = points.length > 1
      ? `${linePath} L ${xOf(points.length - 1)} ${padT + plotH} L ${xOf(0)} ${padT + plotH} Z`
      : '';

    const labelStep = Math.max(1, Math.ceil(points.length / 6));
    const xLabels = points.map((p, i) => {
      if (i % labelStep !== 0 && i !== points.length - 1) return '';
      return `<text x="${xOf(i)}" y="${H - 8}" text-anchor="middle" fill="#8C99BD" font-size="9">${p.label}</text>`;
    }).join('');

    const dots = points.map((p, i) => {
      const dotColor = p.apnea > 0 && spanDays <= 35 ? '#FF8A8A' : '#9AA8FF';
      return `<circle class="trend-pt" data-idx="${i}" cx="${xOf(i)}" cy="${yOf(p.val)}" r="${points.length > 25 ? 3.5 : 4.8}" fill="${dotColor}" stroke="#0B0F1A" stroke-width="1.5" style="cursor:pointer;"/>`;
    }).join('');

    svgBox.innerHTML = `
      <svg viewBox="0 0 ${W} ${H}" width="100%" height="195">
        <defs>
          <linearGradient id="trendGrad" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stop-color="#9AA8FF" stop-opacity="0.34"/>
            <stop offset="100%" stop-color="#9AA8FF" stop-opacity="0.01"/>
          </linearGradient>
        </defs>
        ${grids}
        ${bandPath}
        ${areaPath ? `<path d="${areaPath}" fill="url(#trendGrad)"/>` : ''}
        <path d="${linePath}" stroke="#9AA8FF" stroke-width="2.6" fill="none" stroke-linejoin="round" stroke-linecap="round"/>
        ${xLabels}
        ${dots}
      </svg>`;

    svgBox.querySelectorAll('.trend-pt').forEach((circle) => {
      circle.onclick = () => {
        const p = points[Number(circle.dataset.idx)];
        tip.style.display = 'block';
        tip.innerHTML = `
          <div style="font-weight:700;margin-bottom:3px;">${p.fullLabel}</div>
          <div>평균/값: <b style="color:var(--primary);">${p.val}${unit}</b></div>
          ${p.count > 1 ? `<div class="muted" style="font-size:11px;">범위: ${p.min} ~ ${p.max}${unit}</div>` : ''}
          <div class="muted" style="font-size:11px;">무호흡 의심: ${p.apnea}회</div>
          ${p.singleDate ? `<button class="pill-btn" id="tipOpenReportBtn" style="margin-top:6px;padding:4px 9px;font-size:11px;">상세 리포트 ›</button>` : ''}`;
        const btn = document.getElementById('tipOpenReportBtn');
        if (btn) btn.onclick = () => openReport(p.singleDate);
      };
    });
  }

  function renderImpactComparisons(pool) {
    const computeForCategory = (cat) => {
      const tags = state.tags.filter((t) => t.category === cat);
      const results = [];
      tags.forEach((t) => {
        const withT = pool.filter((s) => (s.tags || []).includes(t.id));
        const withoutT = pool.filter((s) => !(s.tags || []).includes(t.id));
        if (withT.length < 2 || withoutT.length < 2) return;
        const avgWith = withT.reduce((a, b) => a + b.snoreScore, 0) / withT.length;
        const avgWithout = withoutT.reduce((a, b) => a + b.snoreScore, 0) / withoutT.length;
        const diffPct = Math.round(((avgWith - avgWithout) / Math.max(1, avgWithout)) * 100);
        results.push({ tag: t, diffPct, count: withT.length });
      });
      return results.sort((a, b) => (cat === 'remedy' ? a.diffPct - b.diffPct : b.diffPct - a.diffPct));
    };

    const renderList = (elId, heading, items) => {
      const box = document.getElementById(elId);
      if (!items.length) {
        box.innerHTML = `<div style="font-size:13px;font-weight:700;margin-bottom:4px;">${heading}</div>
          <div class="muted">비교할 데이터가 아직 부족해요 (같은 태그 2일 이상 기록 시 자동 분석).</div>`;
        return;
      }
      box.innerHTML = `<div style="font-size:13px;font-weight:700;margin-bottom:8px;">${heading}</div>` +
        items.map((it) => {
          const good = it.diffPct <= 0;
          const color = good ? 'var(--mint)' : 'var(--coral)';
          const w = Math.min(100, Math.max(10, Math.abs(it.diffPct) * 2));
          return `
            <div class="impact-row">
              <div class="impact-top">
                <span>${it.tag.emoji} <b>${it.tag.name}</b> <span class="muted">(${it.count}일)</span></span>
                <span style="font-weight:800;color:${color};">${it.diffPct > 0 ? `+${it.diffPct}% 증가` : `${it.diffPct}% 감소`}</span>
              </div>
              <div class="impact-track">
                <div class="impact-fill" style="width:${w}%;background:${color};"></div>
              </div>
            </div>`;
        }).join('');
    };

    renderList('remedyImpactList', '✨ 코골이 해결책 효과 (점수 감소가 좋아요)', computeForCategory('remedy'));
    renderList('lifestyleImpactList', '🌿 생활 요인 영향 (점수 증가 주의)', computeForCategory('lifestyle'));
  }

  // --- SETTINGS SCREEN ---
  async function renderSettingsScreen() {
    document.getElementById('settingSnoreCooldown').value = String(state.settings.snoreCooldownMin || 5);
    document.getElementById('settingSnoreDuration').value = String(state.settings.snoreDurationSec || 30);
    document.getElementById('settingApneaPause').value = String(state.settings.apneaMinPauseSec || 10);
    document.getElementById('settingApneaStrictness').value = String(state.settings.apneaDropDb || 15);
    document.getElementById('settingSensitivity').value = String(state.settings.sensitivityOffset || 11);
    document.getElementById('toggleAutoBlackout').classList.toggle('on', !!state.settings.autoBlackout);

    const np = getNativeSnorePlugin();
    const batRow = document.getElementById('nativeBatteryExemptRow');
    if (batRow) batRow.style.display = np ? 'flex' : 'none';
    const updCard = document.getElementById('nativeUpdateCard');
    if (updCard) updCard.style.display = np ? 'block' : 'none';
    if (np) AppUpdater.loadInstalledVersion();
    let stats = await ClipStore.getStats();
    if (np && np.getStorageStats) {
      const ns = await withTimeout(np.getStorageStats(), 1200, null);
      if (ns) stats = { count: stats.count + (ns.count || 0), bytes: stats.bytes + (ns.bytes || 0) };
    }
    const mb = (stats.bytes / (1024 * 1024)).toFixed(2);
    document.getElementById('storageStatusText').textContent = `실제 녹음 ${stats.count}개 · ${mb} MB 사용 중`;

    const mgr = document.getElementById('settingsTagManager');
    mgr.innerHTML = ['remedy', 'lifestyle', 'environment'].map((cat) => {
      const items = state.tags.filter((t) => t.category === cat);
      return `
        <div style="margin-bottom:12px;">
          <div class="muted" style="margin-bottom:6px;font-weight:600;">${CATEGORY_LABELS[cat]}</div>
          <div class="chip-group">
            ${items.map((t) => `
              <span class="chip" style="padding:6px 11px;font-size:12.5px;">
                ${t.emoji} ${t.name}
                ${t.custom ? `<button data-del-tag="${t.id}" style="border:none;background:none;color:var(--coral);font-weight:800;cursor:pointer;padding:0 0 0 4px;">✕</button>` : ''}
              </span>`).join('')}
          </div>
        </div>`;
    }).join('');

    mgr.querySelectorAll('[data-del-tag]').forEach((btn) => {
      btn.onclick = () => {
        const id = btn.dataset.delTag;
        state.tags = state.tags.filter((t) => t.id !== id);
        saveState();
        renderSettingsScreen();
        showToast('커스텀 항목을 삭제했어요');
      };
    });
  }

  // =========================================================
  // 13. TAG BOTTOM SHEET & ADD CUSTOM TAG MODAL
  // =========================================================
  function openTagSheet(mode, sessionObj = null) {
    ui.tagSheetMode = mode;
    ui.editingSession = sessionObj;
    ui.draftTags = mode === 'edit' && sessionObj ? [...(sessionObj.tags || [])] : [...state.yesterdayTags];
    ui.draftDelayMin = 0;

    document.getElementById('tagSheetTitle').textContent =
      mode === 'edit' ? `${sessionObj.date} 요인 · 해결책 수정` : '오늘의 수면 요인 · 해결책';
    document.getElementById('delayTimerSection').style.display = mode === 'edit' ? 'none' : 'block';
    document.getElementById('copyYesterdayBtn').style.display = mode === 'edit' ? 'none' : 'inline-flex';
    document.getElementById('confirmTagSheetBtn').textContent = mode === 'edit' ? '💾 변경사항 저장' : '🌙 측정 시작하기';
    document.getElementById('sessionMemoInput').value = mode === 'edit' && sessionObj ? (sessionObj.memo || '') : '';

    renderTagSheetChips();
    document.getElementById('tagSheetBackdrop').classList.add('open');
  }

  function renderTagSheetChips() {
    const container = document.getElementById('tagSheetCategories');
    container.innerHTML = ['remedy', 'lifestyle', 'environment'].map((cat) => {
      const items = state.tags.filter((t) => t.category === cat);
      return `
        <div style="margin-top:12px;">
          <div class="muted" style="margin-bottom:7px;font-weight:600;">${CATEGORY_LABELS[cat]}</div>
          <div class="chip-group">
            ${items.map((t) => `
              <button class="chip ${ui.draftTags.includes(t.id) ? 'selected' : ''}" data-pick-tag="${t.id}">
                ${t.emoji} ${t.name}
              </button>`).join('')}
            <button class="chip add-chip" data-open-add="${cat}">+ 직접 추가</button>
          </div>
        </div>`;
    }).join('');

    container.querySelectorAll('[data-pick-tag]').forEach((btn) => {
      btn.onclick = () => {
        const id = btn.dataset.pickTag;
        if (ui.draftTags.includes(id)) ui.draftTags = ui.draftTags.filter((x) => x !== id);
        else ui.draftTags.push(id);
        renderTagSheetChips();
      };
    });

    container.querySelectorAll('[data-open-add]').forEach((btn) => {
      btn.onclick = () => openAddTagModal(btn.dataset.openAdd);
    });
  }

  function openAddTagModal(category = 'remedy') {
    ui.newTagCat = category;
    ui.newTagEmoji = category === 'remedy' ? '👃' : category === 'lifestyle' ? '🌿' : '🏠';
    document.getElementById('newTagNameInput').value = '';
    renderAddTagModalContents();
    document.getElementById('addTagBackdrop').classList.add('open');
  }

  function renderAddTagModalContents() {
    document.querySelectorAll('#newTagCatRow .seg-btn').forEach((b) => {
      b.classList.toggle('active', b.dataset.cat === ui.newTagCat);
    });

    const sugBox = document.getElementById('quickSuggestChips');
    sugBox.innerHTML = (QUICK_SUGGESTIONS[ui.newTagCat] || []).map((s) =>
      `<button class="chip" style="padding:6px 11px;font-size:12px;" data-sug-name="${s.name}" data-sug-em="${s.emoji}">${s.emoji} ${s.name}</button>`
    ).join('');
    sugBox.querySelectorAll('[data-sug-name]').forEach((b) => {
      b.onclick = () => {
        ui.newTagEmoji = b.dataset.sugEm;
        document.getElementById('newTagNameInput').value = b.dataset.sugName;
        renderAddTagModalContents();
      };
    });

    const emBox = document.getElementById('emojiPickerRow');
    emBox.innerHTML = EMOJI_CHOICES.map((em) =>
      `<button class="chip ${ui.newTagEmoji === em ? 'selected' : ''}" style="padding:6px 9px;" data-pick-em="${em}">${em}</button>`
    ).join('');
    emBox.querySelectorAll('[data-pick-em]').forEach((b) => {
      b.onclick = () => {
        ui.newTagEmoji = b.dataset.pickEm;
        renderAddTagModalContents();
      };
    });
  }

  // =========================================================
  // 14. DELETE & SHORT SESSION HANDLERS + EVENT WIRING
  // =========================================================
  function openDeleteConfirm(dateStr) {
    const s = getSessionByDate(dateStr);
    if (!s) return;
    ui.pendingDeleteDate = dateStr;
    document.getElementById('deleteConfirmDesc').innerHTML =
      `<b>${s.date} (${dayOfWeekKr(s.date)})</b> 수면 기록 (${fmtMinShort(s.totalSleepMin)}, ${s.startTime}~${s.endTime})과 해당 날짜의 녹음 클립을 삭제할까요?<br/>삭제한 기록은 복구할 수 없어요.`;
    document.getElementById('deleteConfirmBackdrop').classList.add('open');
  }

  async function executeDeleteSession(dateStr) {
    stopAudioPlayback();
    const target = getSessionByDate(dateStr);
    if (!target) return;
    const blobIds = (target.clips || []).filter((c) => c.hasAudioBlob && !c.nativePath).map((c) => c.id);
    await ClipStore.deleteMany(blobIds);
    const nativePaths = (target.clips || []).filter((c) => c.nativePath).map((c) => c.nativePath);
    const np = getNativeSnorePlugin();
    if (np && nativePaths.length && np.deleteClips) {
      await withTimeout(np.deleteClips({ paths: nativePaths }), 1500, null);
    }

    state.sessions = state.sessions.filter((s) => s.date !== dateStr);
    saveState();

    const latest = getLatestSession();
    ui.selectedDate = latest ? latest.date : fmtDate(new Date());
    showToast(`${dateStr} 수면 기록을 삭제했어요 🗑️`);

    if (document.getElementById('screen-report').classList.contains('active')) {
      switchTab('calendar');
    } else if (ui.activeTab === 'calendar') {
      renderCalendarScreen();
    } else if (ui.activeTab === 'monitor') {
      renderMonitorScreen();
    } else if (ui.activeTab === 'insights') {
      renderInsightsScreen();
    }
  }

  function wireEvents() {
    document.querySelectorAll('.nav-item').forEach((btn) => {
      btn.onclick = () => switchTab(btn.dataset.tab);
    });

    document.getElementById('quickStartBtn').onclick = () => {
      switchTab('monitor');
      if (!Monitor.active) openTagSheet('start');
    };

    document.getElementById('openTagSheetBtn').onclick = () => openTagSheet('start');
    document.getElementById('oledBlackoutBtn').onclick = () => enterOledBlackout(true);
    document.getElementById('stopMonitorBtn').onclick = () => Monitor.stop();
    document.getElementById('simSnoreBtn').onclick = () => Monitor.simulateEvent('snore');
    document.getElementById('simApneaBtn').onclick = () => Monitor.simulateEvent('apnea');

    document.getElementById('calPrevBtn').onclick = () => {
      ui.calMonth--;
      if (ui.calMonth < 0) { ui.calMonth = 11; ui.calYear--; }
      renderCalendarScreen();
    };
    document.getElementById('calNextBtn').onclick = () => {
      ui.calMonth++;
      if (ui.calMonth > 11) { ui.calMonth = 0; ui.calYear++; }
      renderCalendarScreen();
    };
    document.getElementById('calFactorFilter').onchange = (e) => {
      ui.calFilterTag = e.target.value;
      renderCalendarScreen();
    };

    document.getElementById('reportBackBtn').onclick = () => switchTab('calendar');
    document.getElementById('reportExportBtn').onclick = () => {
      const s = getSessionByDate(ui.reportDate);
      if (!s) return;
      const tagNames = (s.tags || []).map((id) => getTagById(id)?.name).filter(Boolean).join(', ') || '없음';
      const batLine = s.battery ? `배터리 변화: ${s.battery.startLevel}% -> ${s.battery.endLevel}% (${s.battery.diff}%)` : '배터리 변화: 기록 없음';
      const lines = [
        `[숨결 수면·코골이 상담용 요약 리포트]`,
        `측정 날짜: ${s.date} (${dayOfWeekKr(s.date)})`,
        `수면 시간: ${s.startTime} ~ ${s.endTime} (${fmtMinToHM(s.totalSleepMin)})`,
        `코골이 점수: ${s.snoreScore}점 / 코골이 시간: ${s.snoreMin}분 / 최대 음량: ${s.maxDb}dB`,
        `무호흡 의심 횟수(참고용): ${s.apneaCount}회`,
        batLine,
        `기록된 요인·해결책: ${tagNames}`,
        `메모: ${s.memo || '없음'}`,
        ``,
        `[감지된 주요 구간]`,
        ...sortReportClips((s.clips || []).filter((c) => !c.excluded)).map((c) =>
          `- ${c.starred ? '[★즐겨찾기] ' : ''}${c.timeStr} | ${c.type === 'apnea' ? `무호흡 의심 ${getApneaConfidence(c)}%(정지 ${c.pauseSec}초${c.preSnoreDb ? `, ${c.preSnoreDb}dB→${c.quietAvgDb}dB(-${c.dropDb}dB)→${c.gaspDb || c.peakDb}dB` : ''})` : '코골이 대표'} | ${c.durationSec}초 | 최대 ${c.peakDb}dB`
        ),
        ``,
        `* 본 자료는 스마트폰 오디오 분석 기반 참고 지표이며 의학적 진단을 대체하지 않습니다.`
      ].join('\n');
      const blob = new Blob([lines], { type: 'text/plain;charset=utf-8' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `sumgyeol_report_${s.date}.txt`;
      a.click();
      showToast('상담용 요약 파일을 저장했어요 📄');
    };

    document.querySelectorAll('#periodPresetRow .seg-btn').forEach((btn) => {
      btn.onclick = () => {
        ui.insightRange = btn.dataset.range;
        renderInsightsScreen();
      };
    });

    document.getElementById('applyCustomRangeBtn').onclick = () => {
      const sVal = document.getElementById('customStartDate').value;
      const eVal = document.getElementById('customEndDate').value;
      if (!sVal || !eVal || sVal > eVal) {
        showToast('시작일이 종료일보다 빠르도록 선택해 주세요!');
        return;
      }
      ui.customStart = sVal;
      ui.customEnd = eVal;
      ui.insightRange = 'custom';
      renderInsightsScreen();
      showToast(`${sVal} ~ ${eVal} 기간을 적용했어요`);
    };

    document.querySelectorAll('#metricSwitchRow .seg-btn').forEach((btn) => {
      btn.onclick = () => {
        ui.insightMetric = btn.dataset.metric;
        renderInsightsScreen();
      };
    });

    document.getElementById('impactScopeSelected').onclick = () => {
      ui.insightImpactScope = 'selected';
      document.getElementById('impactScopeSelected').classList.add('active');
      document.getElementById('impactScopeAll').classList.remove('active');
      renderInsightsScreen();
    };
    document.getElementById('impactScopeAll').onclick = () => {
      ui.insightImpactScope = 'all';
      document.getElementById('impactScopeAll').classList.add('active');
      document.getElementById('impactScopeSelected').classList.remove('active');
      renderInsightsScreen();
    };

    document.getElementById('closeTagSheetBtn').onclick = () => {
      document.getElementById('tagSheetBackdrop').classList.remove('open');
    };
    document.getElementById('copyYesterdayBtn').onclick = () => {
      ui.draftTags = [...state.yesterdayTags];
      renderTagSheetChips();
      showToast('어제 사용한 태그를 불러왔어요');
    };
    document.querySelectorAll('#delaySegRow .seg-btn').forEach((btn) => {
      btn.onclick = () => {
        ui.draftDelayMin = Number(btn.dataset.delay);
        document.querySelectorAll('#delaySegRow .seg-btn').forEach((b) => b.classList.remove('active'));
        btn.classList.add('active');
      };
    });
    document.getElementById('confirmTagSheetBtn').onclick = () => {
      const memo = document.getElementById('sessionMemoInput').value.trim();
      document.getElementById('tagSheetBackdrop').classList.remove('open');
      if (ui.tagSheetMode === 'edit' && ui.editingSession) {
        ui.editingSession.tags = [...ui.draftTags];
        ui.editingSession.memo = memo;
        saveState();
        renderReportScreen();
        showToast('요인·해결책이 수정되었어요');
      } else {
        switchTab('monitor');
        Monitor.start(ui.draftTags, ui.draftDelayMin, memo);
      }
    };

    document.querySelectorAll('#newTagCatRow .seg-btn').forEach((btn) => {
      btn.onclick = () => {
        ui.newTagCat = btn.dataset.cat;
        renderAddTagModalContents();
      };
    });
    document.getElementById('cancelAddTagBtn').onclick = () => {
      document.getElementById('addTagBackdrop').classList.remove('open');
    };
    document.getElementById('saveNewTagBtn').onclick = () => {
      const name = document.getElementById('newTagNameInput').value.trim();
      if (!name) return showToast('이름을 입력해 주세요!');
      const newTag = {
        id: `custom_${Date.now()}`,
        category: ui.newTagCat,
        name,
        emoji: ui.newTagEmoji,
        custom: true
      };
      state.tags.push(newTag);
      if (!ui.draftTags.includes(newTag.id)) ui.draftTags.push(newTag.id);
      saveState();
      document.getElementById('addTagBackdrop').classList.remove('open');
      renderTagSheetChips();
      if (ui.activeTab === 'settings') renderSettingsScreen();
      showToast(`${newTag.emoji} "${newTag.name}" 항목이 추가되었어요!`);
    };

    // Settings controls
    document.getElementById('settingSnoreCooldown').onchange = (e) => {
      state.settings.snoreCooldownMin = Number(e.target.value);
      saveState();
      showToast(`일반 코골이 녹음을 ${e.target.value}분당 1회로 설정했어요`);
    };
    document.getElementById('settingSnoreDuration').onchange = (e) => {
      state.settings.snoreDurationSec = Number(e.target.value);
      saveState();
      showToast(`일반 코골이 녹음 길이를 ${e.target.value}초로 설정했어요`);
    };
    document.getElementById('settingApneaPause').onchange = (e) => {
      state.settings.apneaMinPauseSec = Number(e.target.value);
      saveState();
      showToast(`무호흡 정지 기준을 ${e.target.value}초 이상으로 설정했어요`);
    };
    document.getElementById('settingApneaStrictness').onchange = (e) => {
      state.settings.apneaDropDb = Number(e.target.value);
      saveState();
      const label = Number(e.target.value) >= 20 ? '엄격 (-20dB 낙차)' : '표준 (-15dB 낙차)';
      showToast(`무호흡 판정 강도를 ${label}로 설정했어요`);
    };
    document.getElementById('settingSensitivity').onchange = (e) => {
      state.settings.sensitivityOffset = Number(e.target.value);
      saveState();
      showToast('감지 민감도를 저장했어요');
    };
    document.getElementById('toggleAutoBlackout').onclick = () => {
      state.settings.autoBlackout = !state.settings.autoBlackout;
      saveState();
      renderSettingsScreen();
    };
    document.getElementById('settingsAddTagBtn').onclick = () => openAddTagModal('remedy');
    const nativeExemptBtn = document.getElementById('nativeBatteryExemptBtn');
    if (nativeExemptBtn) {
      nativeExemptBtn.onclick = async () => {
        const np = getNativeSnorePlugin();
        if (np && np.requestBatteryOptimizationExemption) {
          await np.requestBatteryOptimizationExemption().catch(() => {});
        }
      };
    }

    document.getElementById('clearUnstarredClipsBtn').onclick = async () => {
      const starredIds = new Set();
      const starredPaths = [];
      state.sessions.forEach((s) => (s.clips || []).forEach((c) => {
        if (c.starred) {
          starredIds.add(c.id);
          if (c.nativePath) starredPaths.push(c.nativePath);
        }
      }));
      let removed = await ClipStore.clearUnstarred(starredIds);
      const np = getNativeSnorePlugin();
      if (np && np.clearUnstarredNativeClips) {
        const nr = await withTimeout(np.clearUnstarredNativeClips({ keepPaths: starredPaths }), 2000, null);
        if (nr && nr.removed) removed += nr.removed;
      }
      renderSettingsScreen();
      showToast(`즐겨찾기(★) 외 녹음 클립 ${removed}개를 정리했어요`);
    };
    document.getElementById('clearSampleBtn').onclick = () => {
      state.sessions = state.sessions.filter((s) => !s.isSample);
      saveState();
      renderMonitorScreen();
      showToast('체험용 샘플 데이터를 모두 지웠어요. 이제 내 기록만 쌓여요!');
    };
    document.getElementById('restoreSampleBtn').onclick = () => {
      const reals = state.sessions.filter((s) => !s.isSample);
      const samples = generateSampleSessions().filter((sp) => !reals.some((r) => r.date === sp.date));
      state.sessions = [...samples, ...reals];
      saveState();
      showToast('1년치 체험 샘플 데이터를 다시 불러왔어요 ✨');
    };
    document.getElementById('exportJsonBtn').onclick = () => {
      const blob = new Blob([JSON.stringify(state, null, 2)], { type: 'application/json' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `sumgyeol_backup_${fmtDate(new Date())}.json`;
      a.click();
      showToast('백업 파일을 저장했어요 💾');
    };
    document.getElementById('importJsonInput').onchange = (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => {
        try {
          const parsed = JSON.parse(reader.result);
          if (Array.isArray(parsed.sessions)) {
            state = parsed;
            saveState();
            renderSettingsScreen();
            showToast('백업 기록을 복원했어요!');
          }
        } catch (err) { showToast('올바른 백업 파일이 아니에요'); }
      };
      reader.readAsText(file);
    };

    document.getElementById('closeApneaInfoBtn').onclick = () => {
      document.getElementById('apneaInfoBackdrop').classList.remove('open');
    };

    document.getElementById('cancelDeleteBtn').onclick = () => {
      ui.pendingDeleteDate = null;
      document.getElementById('deleteConfirmBackdrop').classList.remove('open');
    };
    document.getElementById('confirmDeleteBtn').onclick = async () => {
      const targetDate = ui.pendingDeleteDate;
      ui.pendingDeleteDate = null;
      document.getElementById('deleteConfirmBackdrop').classList.remove('open');
      if (targetDate) await executeDeleteSession(targetDate);
    };

    document.getElementById('discardShortSessionBtn').onclick = async () => {
      const pending = ui.pendingShortSession;
      ui.pendingShortSession = null;
      document.getElementById('shortSessionBackdrop').classList.remove('open');
      if (pending && pending.session) {
        const blobIds = (pending.session.clips || []).filter((c) => c.hasAudioBlob && !c.nativePath).map((c) => c.id);
        await ClipStore.deleteMany(blobIds);
        const nativePaths = (pending.session.clips || []).filter((c) => c.nativePath).map((c) => c.nativePath);
        const np = getNativeSnorePlugin();
        if (np && nativePaths.length && np.deleteClips) {
          await withTimeout(np.deleteClips({ paths: nativePaths }), 1500, null);
        }
      }
      Monitor.setMood('calm', '오늘 밤도 편안히 잠들어 볼까요?', '짧은 테스트 기록을 저장하지 않고 취소했어요.');
      renderMonitorScreen();
      showToast('시험 측정 기록을 저장하지 않고 취소했어요');
    };
    document.getElementById('saveShortSessionBtn').onclick = () => {
      const pending = ui.pendingShortSession;
      ui.pendingShortSession = null;
      document.getElementById('shortSessionBackdrop').classList.remove('open');
      if (pending && pending.saveAndShow) {
        pending.saveAndShow(pending.session);
      }
    };
  }

  function checkUnfinishedDraft() {
    try {
      const raw = localStorage.getItem(DRAFT_KEY);
      if (!raw) return;
      const draft = JSON.parse(raw);
      if (!draft || !draft.startTs) {
        localStorage.removeItem(DRAFT_KEY);
        return;
      }
      const endTs = draft.lastSavedTs || Date.now();
      const elapsedMin = Math.max(1, Math.round((endTs - draft.startTs) / 60000));
      const startD = new Date(draft.startTs);
      const endD = new Date(endTs);
      const sTime = `${String(startD.getHours()).padStart(2, '0')}:${String(startD.getMinutes()).padStart(2, '0')}`;
      const eTime = `${String(endD.getHours()).padStart(2, '0')}:${String(endD.getMinutes()).padStart(2, '0')}`;

      ui.pendingDraft = draft;
      setText(
        'draftRecoveryDesc',
        `${fmtDate(startD)} (${sTime}~${eTime}, 약 ${fmtMinShort(elapsedMin)}, 클립 ${(draft.clips || []).length}건) 임시 기록이 남아 있어요. 달력 리포트로 복구할까요?`
      );
      const modal = document.getElementById('draftRecoveryBackdrop');
      if (modal) modal.classList.add('open');
    } catch (e) {
      try { localStorage.removeItem(DRAFT_KEY); } catch (_) {}
    }
  }

  const discardDraftBtn = document.getElementById('discardDraftBtn');
  if (discardDraftBtn) {
    discardDraftBtn.onclick = async () => {
      const d = ui.pendingDraft;
      ui.pendingDraft = null;
      const modal = document.getElementById('draftRecoveryBackdrop');
      if (modal) modal.classList.remove('open');
      try { localStorage.removeItem(DRAFT_KEY); } catch (e) {}
      if (d && d.clips) {
        const blobIds = d.clips.filter((c) => c.hasAudioBlob).map((c) => c.id);
        await ClipStore.deleteMany(blobIds);
      }
      showToast('임시 기록을 삭제했어요');
    };
  }

  const recoverDraftBtn = document.getElementById('recoverDraftBtn');
  if (recoverDraftBtn) {
    recoverDraftBtn.onclick = () => {
      const d = ui.pendingDraft;
      ui.pendingDraft = null;
      const modal = document.getElementById('draftRecoveryBackdrop');
      if (modal) modal.classList.remove('open');
      try { localStorage.removeItem(DRAFT_KEY); } catch (e) {}
      if (!d) return;

      const endTs = d.lastSavedTs || Date.now();
      const elapsedMin = Math.max(1, Math.round((endTs - d.startTs) / 60000));
      const startD = new Date(d.startTs);
      const endD = new Date(endTs);
      const dateStr = fmtDate(endD);

      let battery = null;
      if (d.startBattery && d.currentBattery && d.currentBattery.level != null) {
        const drained = d.startBattery.level - d.currentBattery.level;
        battery = {
          startLevel: d.startBattery.level,
          endLevel: d.currentBattery.level,
          diff: d.currentBattery.level - d.startBattery.level,
          drainPerHour: elapsedMin >= 5 && drained > 0
            ? Math.round((drained / (elapsedMin / 60)) * 10) / 10
            : 0,
          startCharging: d.startBattery.charging,
          endCharging: !!d.currentBattery.charging,
          wasCharging: !!d.wasCharging
        };
      }

      const session = {
        id: `sess_${dateStr}`,
        date: dateStr,
        startTime: `${String(startD.getHours()).padStart(2, '0')}:${String(startD.getMinutes()).padStart(2, '0')}`,
        endTime: `${String(endD.getHours()).padStart(2, '0')}:${String(endD.getMinutes()).padStart(2, '0')}`,
        totalSleepMin: elapsedMin,
        measuredSnoreSec: d.totalSnoreSec || 0,
        measuredMaxDb: d.sessionMaxDb || 38,
        snoreMin: Math.round((d.totalSnoreSec || 0) / 60),
        snoreScore: 10,
        maxDb: d.sessionMaxDb || 38,
        apneaCount: 0,
        battery,
        tags: d.selectedTags || [],
        memo: d.memo || '',
        hypnogram: d.hypnogram || [3, 1, 0, 1, 2, 1, 3],
        clips: d.clips || [],
        isSample: false
      };
      recalcSessionStats(session);
      const idx = state.sessions.findIndex((s) => s.date === dateStr);
      if (idx >= 0) state.sessions[idx] = session;
      else state.sessions.push(session);
      saveState();
      showToast('지난 수면 기록을 복구했어요 🐑');
      openReport(dateStr);
    };
  }

  // =========================================================
  // 15. v8 IN-APP UPDATER (GITHUB RELEASES)
  // =========================================================
  const AppUpdater = {
    repo: '2T79/sumgyeol-sheep-app',
    installed: null,
    latestInfo: null,
    pollTimer: null,
    checking: false,

    async loadInstalledVersion() {
      const np = getNativeSnorePlugin();
      if (!np || !np.getAppVersion) return null;
      const info = await withTimeout(np.getAppVersion(), 1500, null);
      if (info) {
        this.installed = info;
        setText('installedVersionLabel', `현재 설치 버전: v${info.versionName} (빌드 ${info.versionCode})`);
      }
      return info;
    },

    async check(silent = false) {
      const np = getNativeSnorePlugin();
      if (!np || !np.checkAppUpdate || this.checking) return;
      this.checking = true;
      if (!silent) {
        setText('updateStatusLabel', 'GitHub Releases에서 최신 버전을 확인하고 있어요...');
      }
      try {
        await this.loadInstalledVersion();
        const res = await withTimeout(np.checkAppUpdate({ repo: this.repo }), 15000, { ok: false, error: '응답 시간 초과' });
        if (!res || !res.ok) {
          if (!silent) {
            const msg = (res && res.error) ? res.error : '업데이트 정보를 불러오지 못했어요.';
            setText('updateStatusLabel', `⚠️ ${msg}`);
            showToast(msg);
          }
          return;
        }

        if (res.hasUpdate && res.apkUrl) {
          this.latestInfo = res;
          setText('appUpdateBannerTitle', `✨ 새 버전 v${res.latestVersionName} 업데이트 가능!`);
          setText('appUpdateBannerSub', '기존 기록과 녹음 파일을 유지한 채 바로 덮어쓰기 업데이트해요.');
          const banner = document.getElementById('appUpdateBanner');
          if (banner) banner.classList.add('show');

          setText('updateStatusLabel', `🎉 새 버전 v${res.latestVersionName} (빌드 ${res.latestVersionCode})을 설치할 수 있어요!`);
          const notes = (res.notes && res.notes.trim())
            ? `📝 변경 사항:
${res.notes.trim()}`
            : `새 버전 v${res.latestVersionName}으로 업데이트합니다.
기존 수면 기록과 녹음 파일은 그대로 유지돼요.`;
          setText('updateNotesText', notes);
          const availBox = document.getElementById('updateAvailableBox');
          if (availBox) availBox.style.display = 'block';
          if (!silent) showToast(`새 버전 v${res.latestVersionName}이 있어요!`);
        } else {
          this.latestInfo = null;
          const banner = document.getElementById('appUpdateBanner');
          if (banner) banner.classList.remove('show');
          const availBox = document.getElementById('updateAvailableBox');
          if (availBox) availBox.style.display = 'none';
          setText('updateStatusLabel', `✅ 현재 최신 버전(v${res.currentVersionName || '8.0'})을 사용 중이에요.`);
          if (!silent) showToast('이미 최신 버전이에요 ✨');
        }
      } finally {
        this.checking = false;
      }
    },

    async startDownload() {
      const np = getNativeSnorePlugin();
      if (!np || !np.downloadAndInstallUpdate) return;
      if (!this.latestInfo || !this.latestInfo.apkUrl) {
        await this.check(false);
        if (!this.latestInfo || !this.latestInfo.apkUrl) return;
      }

      const res = await withTimeout(
        np.downloadAndInstallUpdate({ apkUrl: this.latestInfo.apkUrl }),
        5000,
        { started: false, error: '업데이트 시작 실패' }
      );

      if (!res || !res.started) {
        if (res && res.needsInstallPermission) {
          setText('updateStatusLabel', '🔐 "이 출처 허용"을 켠 뒤 뒤로 돌아와 업데이트 버튼을 한 번 더 눌러주세요.');
          showToast('이 출처 허용을 켠 뒤 다시 눌러주세요!');
        } else {
          const errMsg = (res && res.error) ? res.error : '업데이트를 시작하지 못했어요.';
          setText('updateStatusLabel', `⚠️ ${errMsg}`);
          showToast(errMsg);
        }
        return;
      }

      // Show settings screen progress bar so user sees download percentage clearly
      const progWrap = document.getElementById('updateProgressWrap');
      if (progWrap) progWrap.classList.add('show');
      setText('updateProgressLabel', `v${this.latestInfo.latestVersionName} 다운로드 중...`);
      setText('updateProgressPct', '0%');
      const fill = document.getElementById('updateProgressFill');
      if (fill) fill.style.width = '4%';
      setText('bannerUpdateNowBtn', '⏳ 받는 중...');
      showToast('새 버전을 다운로드하고 있어요...');

      clearInterval(this.pollTimer);
      this.pollTimer = setInterval(async () => {
        const st = await withTimeout(np.getUpdateProgress(), 1200, null);
        if (!st) return;
        const pct = Math.max(0, Math.min(100, Number(st.progress || 0)));
        setText('updateProgressPct', `${pct}%`);
        if (fill) fill.style.width = `${Math.max(4, pct)}%`;

        if (st.state === 'ready') {
          clearInterval(this.pollTimer);
          setText('updateProgressLabel', '다운로드 완료 · 설치 창을 열었어요!');
          setText('bannerUpdateNowBtn', '⬇️ 설치 열기');
          showToast('설치 창에서 [업데이트]를 눌러 완료하세요 🐑');
        } else if (st.state === 'error') {
          clearInterval(this.pollTimer);
          setText('updateProgressLabel', `⚠️ 오류: ${st.error || '다운로드 실패'}`);
          setText('bannerUpdateNowBtn', '⬇️ 다시 시도');
          showToast(st.error || '다운로드에 실패했어요');
        }
      }, 450);
    },

    wire() {
      const checkBtn = document.getElementById('checkUpdateBtn');
      if (checkBtn) checkBtn.onclick = () => this.check(false);

      const startBtn = document.getElementById('startAppUpdateBtn');
      if (startBtn) startBtn.onclick = () => this.startDownload();

      const bannerBtn = document.getElementById('bannerUpdateNowBtn');
      if (bannerBtn) {
        bannerBtn.onclick = () => {
          switchTab('settings');
          this.startDownload();
        };
      }
    }
  };

  function applyPlatformUI() {
    const np = getNativeSnorePlugin();
    const tip = document.getElementById('monitorIdleTip');
    const ver = document.getElementById('appVersionFooter');
    if (np) {
      if (tip) {
        tip.className = 'native-mode-tip';
        tip.innerHTML = '📱 <b>안드로이드 네이티브 앱 모드</b><br/>측정 시작 후 <b>전원 버튼으로 화면을 완전히 끄고</b> 주무셔도 저전력 백그라운드로 밤새 안정적으로 녹음돼요!';
      }
      if (ver) {
        ver.innerHTML = '숨결 Android 앱 <b>v8.0</b> · GitHub Releases 앱 내 원탭 업데이트 지원';
      }
    }
  }

  // Boot
  loadState();
  document.getElementById('brandSheepMini').innerHTML = renderMiniSheepBadge(20);
  wireEvents();
  AppUpdater.wire();
  applyPlatformUI();
  renderMonitorScreen();
  if (getNativeSnorePlugin()) {
    AppUpdater.loadInstalledVersion();
    setTimeout(() => AppUpdater.check(true), 2200);
  }

  Monitor.syncIfNativeRunning().then((running) => {
    if (!running) checkUnfinishedDraft();
  });

  if (!getNativeSnorePlugin() && 'serviceWorker' in navigator && location.protocol.startsWith('http')) {
    navigator.serviceWorker.register('sw.js').then((reg) => {
      reg.update().catch(() => {});
    }).catch(() => {});
  }
})();
