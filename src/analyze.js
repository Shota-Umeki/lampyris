// analyze.js — ブラウザ内オフライン解析（アップロード曲モード）。
//
// アップロードされた曲（mp3/wav/m4a/flac/ogg …）を decodeAudioData で PCM にし、
// analysis/extract_music_features.py と「同じスキーマ」の特徴量を JS だけで作る。
// → 収録曲(デモ)と全く同じ再生パス（syncMusicToField / fireBeats / seek / 色・群れ）に流せる。
//
// なぜ live.js(実時間)ではなくこれか:
//   ・オフラインなので「全曲パーセンタイル正規化」ができる = 静かな曲/大きい曲の見た目差を消し、
//     盛り上がりが 1 に届く（Spotify等のラウドネス張り付き問題が無い）。
//   ・拍を「先読み」して堅牢に推定できる（DPビートトラッカ）。テンポで呼吸が同期する。
//   ・つまり Limitless と同じ“完成度”でアップロード曲を見せられる。
//
// mp3 について: decodeAudioData がブラウザ側コーデックでデコードするので mp3 でも動く。
//   各特徴は帯域ごとに独立して全曲正規化するため、mp3 の高域ローパスで高音メルが弱まっても
//   その帯域なりに正規化され、黄色/高音の反応は出る。WAV/高ビットレートだと更に忠実（UIで案内）。

// ---- Python と揃えた解析パラメータ ----
const SR = 44100;      // decodeAudioData をこのレートで走らせ、解析レートを Python と一致させる
const HOP = 512;       // 512/44100 ≈ 11.6ms
const N_FFT = 2048;
const N_MEL = 8;       // 深さ方向の帯域数
const FPS = 60;        // 出力フレームレート（視覚が等間隔で読む）
const TOP_DB = 80;     // power_to_db のクリップ幅（librosa 既定）

const yieldNow = () => new Promise((r) => setTimeout(r));

// ---- 基本 DSP ----

// 反復 radix-2 FFT（in-place, n は 2 の冪）。re/im を破壊的に上書き。
function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { const tr = re[i]; re[i] = re[j]; re[j] = tr; const ti = im[i]; im[i] = im[j]; im[j] = ti; }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = -2 * Math.PI / len;
    const wr = Math.cos(ang), wi = Math.sin(ang);
    const half = len >> 1;
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let k = 0; k < half; k++) {
        const idx = i + k, jdx = i + k + half;
        const vr = re[jdx] * cr - im[jdx] * ci;
        const vi = re[jdx] * ci + im[jdx] * cr;
        re[jdx] = re[idx] - vr; im[jdx] = im[idx] - vi;
        re[idx] += vr; im[idx] += vi;
        const ncr = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = ncr;
      }
    }
  }
}

const hz2mel = (f) => 2595 * Math.log10(1 + f / 700);
const mel2hz = (m) => 700 * (Math.pow(10, m / 2595) - 1);

// 三角メルフィルタバンク: 各バンドの [開始bin, ピークbin, 終了bin] とピーク正規化した重みを返す。
function melFilters(sr, nFft, nMel) {
  const bins = (nFft >> 1) + 1;
  const melLo = hz2mel(0), melHi = hz2mel(sr / 2);
  const pts = new Float64Array(nMel + 2);
  for (let i = 0; i < nMel + 2; i++) {
    const hz = mel2hz(melLo + (melHi - melLo) * i / (nMel + 1));
    pts[i] = hz * nFft / sr; // 対応する bin（小数）
  }
  const filters = [];
  for (let b = 0; b < nMel; b++) {
    const lo = pts[b], mid = pts[b + 1], hi = pts[b + 2];
    const start = Math.max(0, Math.floor(lo));
    const end = Math.min(bins - 1, Math.ceil(hi));
    const w = new Float32Array(end - start + 1);
    for (let k = start; k <= end; k++) {
      let v = 0;
      if (k >= lo && k <= mid) v = mid > lo ? (k - lo) / (mid - lo) : 1;
      else if (k > mid && k <= hi) v = hi > mid ? (hi - k) / (hi - mid) : 1;
      w[k - start] = v;
    }
    filters.push({ start, w });
  }
  return filters;
}

// bin → ピッチクラス(0..11)。楽音域(55–4000Hz)のみ（live.js と同じ方針）。
function chromaMap(sr, nFft) {
  const bins = (nFft >> 1) + 1;
  const binHz = sr / nFft;
  const pc = new Int8Array(bins).fill(-1);
  for (let i = 1; i < bins; i++) {
    const f = i * binHz;
    if (f < 55 || f > 4000) continue;
    const midi = Math.round(69 + 12 * Math.log2(f / 440));
    pc[i] = ((midi % 12) + 12) % 12;
  }
  return pc;
}

// 曲全体のパーセンタイルで [0,1] 正規化（外れ値に堅牢）。Python robust_norm と同じ。
function robustNorm(x, lo = 5, hi = 95) {
  const n = x.length;
  const sorted = Float32Array.from(x).sort();
  const pct = (p) => {
    const idx = (p / 100) * (n - 1);
    const i0 = Math.floor(idx), i1 = Math.min(n - 1, i0 + 1);
    return sorted[i0] + (sorted[i1] - sorted[i0]) * (idx - i0);
  };
  const a = pct(lo), b = pct(hi);
  const out = new Float32Array(n);
  if (b - a < 1e-9) return out;
  const inv = 1 / (b - a);
  for (let i = 0; i < n; i++) { let v = (x[i] - a) * inv; out[i] = v < 0 ? 0 : v > 1 ? 1 : v; }
  return out;
}

// 一次指数移動平均（Python one_pole_smooth と同じ）。tau 大 = 滑らか(遅い)。
function onePole(x, tauSec, fps) {
  const n = x.length;
  const out = new Float32Array(n);
  if (tauSec <= 0) { out.set(x); return out; }
  const alpha = 1 - Math.exp(-1 / (tauSec * fps));
  let acc = x[0];
  for (let i = 0; i < n; i++) { acc += alpha * (x[i] - acc); out[i] = acc; }
  return out;
}

// 解析レート(afps, 等間隔)の系列を FPS フレーム格子へ線形補間。
function resample(x, afps, fps, nOut) {
  const out = new Float32Array(nOut);
  const n = x.length;
  const ratio = afps / fps; // 出力1フレーム進むと解析フレームは ratio 進む
  for (let i = 0; i < nOut; i++) {
    const pos = i * ratio;
    let i0 = Math.floor(pos);
    if (i0 >= n - 1) { out[i] = x[n - 1]; continue; }
    out[i] = x[i0] + (x[i0 + 1] - x[i0]) * (pos - i0);
  }
  return out;
}

// ---- テンポ & 拍（Ellis 2007 の動的計画法ビートトラッカ） ----

// オンセット包絡の自己相関に「120BPM 中心の対数正規事前分布」を掛けてテンポを推定。
function estimateTempo(oenv, afps) {
  const n = oenv.length;
  let mean = 0; for (let i = 0; i < n; i++) mean += oenv[i]; mean /= n || 1;
  const x = new Float32Array(n);
  for (let i = 0; i < n; i++) x[i] = oenv[i] - mean;
  const minLag = Math.max(1, Math.round(60 * afps / 240)); // 上限 240BPM
  const maxLag = Math.min(n - 1, Math.round(60 * afps / 40)); // 下限 40BPM
  let bestBpm = 120, bestScore = -Infinity;
  for (let lag = minLag; lag <= maxLag; lag++) {
    let s = 0; for (let i = lag; i < n; i++) s += x[i] * x[i - lag];
    if (s <= 0) continue;
    const bpm = 60 * afps / lag;
    const l = Math.log2(bpm / 120) / 0.75;
    const score = s * Math.exp(-0.5 * l * l);
    if (score > bestScore) { bestScore = score; bestBpm = bpm; }
  }
  return bestBpm;
}

// テンポ(period)に沿って、オンセットが強く・拍間隔が規則的になる拍列を DP で選ぶ。
function trackBeats(oenv, afps, bpm) {
  const n = oenv.length;
  if (n === 0) return [];
  let mean = 0; for (let i = 0; i < n; i++) mean += oenv[i]; mean /= n || 1;
  let variance = 0; for (let i = 0; i < n; i++) { const d = oenv[i] - mean; variance += d * d; }
  const std = Math.sqrt(variance / (n || 1)) || 1;
  const local = new Float32Array(n);
  for (let i = 0; i < n; i++) local[i] = (oenv[i] - mean) / std; // 正規化スコア（負も可）

  const period = Math.max(1, Math.round(60 * afps / bpm));
  const tightness = 100;
  const cum = new Float32Array(n);
  const back = new Int32Array(n).fill(-1);
  for (let t = 0; t < n; t++) {
    const lo = t - 2 * period, hi = t - Math.round(period / 2);
    let best = -Infinity, bi = -1;
    for (let tv = Math.max(0, lo); tv <= hi; tv++) {
      const r = (t - tv) / period;
      const lg = Math.log(r);
      const s = cum[tv] - tightness * lg * lg;
      if (s > best) { best = s; bi = tv; }
    }
    if (bi >= 0) { cum[t] = local[t] + best; back[t] = bi; }
    else { cum[t] = local[t]; back[t] = -1; }
  }
  // 末尾側で cum 最大の位置から逆追跡
  let tail = n - 1, bestc = -Infinity;
  const from = Math.max(0, n - 2 * period);
  for (let t = from; t < n; t++) if (cum[t] > bestc) { bestc = cum[t]; tail = t; }
  const beats = [];
  for (let t = tail; t >= 0; t = back[t]) { beats.push(t); if (back[t] < 0) break; }
  beats.reverse();
  return beats; // 解析フレーム番号（afps）
}

// ---- 本体 ----

// file(Blob) → feat（extract_music_features.py と同一スキーマ）。onProgress(0..1) を随時呼ぶ。
export async function analyzeFile(file, onProgress = () => {}) {
  onProgress(0.02);
  // 1) デコード（この AudioContext のレート=SR に揃うので解析レートが Python と一致）
  const buf = await file.arrayBuffer();
  const OAC = window.OfflineAudioContext || window.webkitOfflineAudioContext;
  const decodeCtx = new OAC(1, SR, SR);
  const audioBuf = await decodeCtx.decodeAudioData(buf);

  // モノ化（全チャンネル平均）
  const ch = audioBuf.numberOfChannels;
  const len = audioBuf.length;
  const y = new Float32Array(len);
  for (let c = 0; c < ch; c++) {
    const d = audioBuf.getChannelData(c);
    for (let i = 0; i < len; i++) y[i] += d[i];
  }
  if (ch > 1) for (let i = 0; i < len; i++) y[i] /= ch;
  const sr = audioBuf.sampleRate; // ≈ SR
  const duration = len / sr;
  const afps = sr / HOP;
  onProgress(0.08);

  // 2) STFT: center=True 相当に前後を N_FFT/2 ゼロ詰め。
  const pad = N_FFT >> 1;
  const yp = new Float32Array(len + 2 * pad);
  yp.set(y, pad);
  const nFrames = 1 + Math.floor(len / HOP);
  const bins = (N_FFT >> 1) + 1;
  const binHz = sr / N_FFT;

  const hann = new Float32Array(N_FFT);
  for (let i = 0; i < N_FFT; i++) hann[i] = 0.5 * (1 - Math.cos(2 * Math.PI * i / (N_FFT - 1)));
  const filters = melFilters(sr, N_FFT, N_MEL);
  const cmap = chromaMap(sr, N_FFT);

  // 解析レートの生系列
  const rms = new Float32Array(nFrames);
  const cent = new Float32Array(nFrames);
  const flux = new Float32Array(nFrames);           // スペクトル流束（current & 拍用）
  const melPow = Array.from({ length: N_MEL }, () => new Float32Array(nFrames));
  const chroma = Array.from({ length: 12 }, () => new Float32Array(nFrames));

  const re = new Float64Array(N_FFT), im = new Float64Array(N_FFT);
  const mag = new Float32Array(bins), prevMag = new Float32Array(bins);
  let melMax = 1e-10; // power_to_db(ref=max) 用

  for (let t = 0; t < nFrames; t++) {
    const off = t * HOP;
    let sq = 0;
    for (let i = 0; i < N_FFT; i++) {
      const s = yp[off + i];
      sq += s * s;             // RMS は窓なしの生フレーム（librosa.feature.rms 準拠）
      re[i] = s * hann[i]; im[i] = 0;
    }
    rms[t] = Math.sqrt(sq / N_FFT);
    fft(re, im);

    let total = 0, centNum = 0, fl = 0;
    for (let k = 0; k < bins; k++) {
      const m = Math.hypot(re[k], im[k]);
      mag[k] = m;
      total += m;
      centNum += k * binHz * m;
      const d = m - prevMag[k];
      if (d > 0) fl += d;
      prevMag[k] = m;
      const pc = cmap[k];
      if (pc >= 0) chroma[pc][t] += m;
    }
    cent[t] = total > 1e-9 ? centNum / total : 0;
    flux[t] = fl;

    for (let b = 0; b < N_MEL; b++) {
      const f = filters[b];
      let s = 0;
      for (let k = 0; k < f.w.length; k++) { const p = mag[f.start + k]; s += f.w[k] * p * p; } // パワー
      melPow[b][t] = s;
      if (s > melMax) melMax = s;
    }

    if ((t & 511) === 0) { onProgress(0.08 + 0.62 * t / nFrames); await yieldNow(); }
  }

  // chroma をフレームごとに最大で正規化（chroma_cqt 同様）
  for (let t = 0; t < nFrames; t++) {
    let cmax = 1e-9;
    for (let k = 0; k < 12; k++) if (chroma[k][t] > cmax) cmax = chroma[k][t];
    for (let k = 0; k < 12; k++) chroma[k][t] = chroma[k][t] / cmax;
  }
  onProgress(0.72);

  // 3) mel を dB 化（ref=max, top_db=80 でクリップ） → 深さ場と帯域オンセット
  const logMax = 10 * Math.log10(Math.max(melMax, 1e-10));
  const melDb = Array.from({ length: N_MEL }, () => new Float32Array(nFrames));
  for (let b = 0; b < N_MEL; b++) {
    for (let t = 0; t < nFrames; t++) {
      let db = 10 * Math.log10(Math.max(melPow[b][t], 1e-10)) - logMax;
      if (db < -TOP_DB) db = -TOP_DB;
      melDb[b][t] = db;
    }
  }

  // 帯域オンセット: mel(dB) の正の立ち上がり → robust_norm(5,98) → 速い平滑(0.05s)
  const melOnA = Array.from({ length: N_MEL }, (_, b) => {
    const raw = new Float32Array(nFrames);
    for (let t = 0; t < nFrames; t++) raw[t] = Math.max(0, melDb[b][t] - (t > 0 ? melDb[b][t - 1] : melDb[b][0]));
    return onePole(robustNorm(raw, 5, 98), 0.05, afps);
  });

  // 4) 役割ごとに 正規化 → 平滑（Python と同じ時定数）
  const energyA = onePole(robustNorm(rms), 0.60, afps);
  const brightA = onePole(robustNorm(cent), 0.40, afps);
  const currentA = onePole(robustNorm(flux), 0.15, afps);
  const melFieldA = melDb.map((row) => onePole(robustNorm(row), 0.30, afps));
  onProgress(0.8);

  // 5) テンポ & 拍（生の flux をオンセット包絡に使う）
  const bpm = estimateTempo(flux, afps);
  const beatFramesA = trackBeats(flux, afps, bpm);
  onProgress(0.9);

  // 6) 一定FPSへリサンプル
  const nOut = Math.floor(duration * FPS);
  const energy = resample(energyA, afps, FPS, nOut);
  const brightness = resample(brightA, afps, FPS, nOut);
  const current = resample(currentA, afps, FPS, nOut);
  const mel_field = melFieldA.map((r) => resample(r, afps, FPS, nOut));
  const mel_onset = melOnA.map((r) => resample(r, afps, FPS, nOut));
  const chroma_f = chroma.map((r) => resample(r, afps, FPS, nOut));

  // 拍を FPS フレーム番号 と 連続位相 phi(t)∈[0,1) に変換
  const beatTimes = beatFramesA.map((fr) => fr / afps);
  const beat_frames = beatTimes.map((ts) => Math.round(ts * FPS)).filter((i) => i >= 0 && i < nOut);
  const beat_phase = new Float32Array(nOut);
  for (let k = 0; k < beat_frames.length - 1; k++) {
    const a = beat_frames[k], b = beat_frames[k + 1];
    if (b > a) for (let i = a; i < b; i++) beat_phase[i] = (i - a) / (b - a);
  }
  onProgress(1.0);

  return {
    fps: FPS, duration, tempo_bpm: bpm,
    energy, brightness, current,
    mel_field, mel_onset, chroma: chroma_f,
    beat_phase, beat_frames,
  };
}
