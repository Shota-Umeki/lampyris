// live.js — リアルタイム音声解析（ライブモード）。
// デモは M0 で抽出した JSON を再生時刻で引くが、ライブは Web Audio の AnalyserNode から
// energy/brightness/current/mel[8]/chroma[12] を毎フレーム計算して、デモと同じ field.mod へ流す。
// → 場エンジン(field.js)も身体(lights.js)も一切変えずに、生の音に反応できる。
//
// 音源は2通り:
//   ・マイク (getUserMedia)            … どのブラウザ/OSでも動く。部屋の音なので少しラフ。
//   ・タブ音声 (getDisplayMedia)       … Chrome/Edge デスクトップでタブを共有＋「タブの音声」をON。
//                                        Spotify(open.spotify.com) を別タブで流す本命ルート。クリア。
//
// 正規化が肝: 生の瞬間値をそのまま使うとチカチカし、Spotify 等はラウドネス正規化で音量レンジが狭く
// 「盛り上がっても max に張り付いて差が出ない」。そこで各特徴を Expander に通す:
//   (1) 一極フィルタで時間平滑（速いアタック / 遅いリリース）= チカチカ除去
//   (2) 曲自身の最小〜最大(lo/hi)を追従し、その幅を 0..1 に広げる = レンジ拡張（盛り上がりが 1 に届く）
// MEL は帯域ごとに独立 Expander にして、各帯域が自分のレンジで開くようにする（深さ構造が出る）。

const clamp01 = (x) => (x < 0 ? 0 : x > 1 ? 1 : x);

// 適応エキスパンダ: 平滑 + 曲のレンジ追従で 0..1 に正規化する小さな状態機械。
// lo(床)/hi(天井)は非対称に記憶する: 床は長く覚える(loTau)＝静寂の基準が持続 → 長いサビでも
// 中庸に戻らず盛り上がりが保たれる。天井は少し短め(hiTau)で最近のピークに追従。
class Expander {
  constructor() { this.sm = 0; this.lo = 0; this.hi = 0; this.init = false; }
  // x=生の値, dt=秒, attack/release=平滑の時定数(秒), loTau/hiTau=床/天井の記憶(秒), floor=これ未満は無音扱い
  push(x, dt, attack, release, loTau, hiTau, floor) {
    if (!this.init) { this.sm = x; this.lo = x; this.hi = x; this.init = true; }
    // 一極の非対称平滑（上りは速く=アタックを逃さない / 下りは遅く=チカチカしない）
    const tau = x > this.sm ? attack : release;
    this.sm += (x - this.sm) * (1 - Math.exp(-dt / Math.max(1e-3, tau)));
    // 天井: 超えたら即上げ / ゆっくり下げ（hiTau）
    if (this.sm > this.hi) this.hi = this.sm;
    else this.hi += (this.sm - this.hi) * (1 - Math.exp(-dt / Math.max(0.1, hiTau)));
    // 床: 下回ったら即下げ / ゆっくり上げ（loTau 長め＝静寂を長く覚える）
    if (this.sm < this.lo) this.lo = this.sm;
    else this.lo += (this.sm - this.lo) * (1 - Math.exp(-dt / Math.max(0.1, loTau)));
    const span = this.hi - this.lo;
    if (this.hi < floor || span < 1e-6) return 0; // 無音帯域はノイズを増幅せず暗いまま
    return clamp01((this.sm - this.lo) / span);
  }

  // スナップしない版（明るさ=energy 用）: 天井/床を即追従させず riseTau でゆっくり上げ、fallTau で長く保持。
  // → 上昇のたびに output=1 にpegしない＝急な明滅が消え、持続する盛り上がりは保たれる。
  pushSmooth(x, dt, attack, release, riseTau, fallTau, floor) {
    if (!this.init) { this.sm = x; this.lo = x; this.hi = x; this.init = true; }
    const tau = x > this.sm ? attack : release;
    this.sm += (x - this.sm) * (1 - Math.exp(-dt / Math.max(1e-3, tau)));
    const hT = this.sm > this.hi ? riseTau : fallTau; // 天井: 上げは riseTau / 下げ(保持)は fallTau(長い)
    this.hi += (this.sm - this.hi) * (1 - Math.exp(-dt / Math.max(0.05, hT)));
    const lT = this.sm < this.lo ? riseTau : fallTau; // 床: 下げは riseTau / 上げ(忘却)は fallTau(長い)
    this.lo += (this.sm - this.lo) * (1 - Math.exp(-dt / Math.max(0.05, lT)));
    const span = this.hi - this.lo;
    if (this.hi < floor || span < 1e-6) return 0;
    return clamp01((this.sm - this.lo) / span);
  }
}

export class LiveSource {
  constructor() {
    this.ready = false;
    this.label = '';
    this.stream = null;
    this.ctx = null;
    this.analyser = null;

    // 出力（field.mod と同じ顔ぶれ）
    this.energy = 0;
    this.brightness = 0;
    this.current = 0;
    this.tempo = 120;            // ライブは拍推定が難しいので既定。呼吸/心拍の遅さに使われるだけ。
    this.mel = new Float32Array(8);
    this.melOnset = new Float32Array(8);   // 帯域アタック（各帯域レベルの正の立ち上がり）＝オフライン mel_onset のライブ版
    this._melPrev = new Float32Array(8);   // 前フレームの帯域レベル（差分でアタック検出）
    this.onsetGain = 6.0;        // 立ち上がりの増幅（大=わずかな立ち上がりでも弾く）
    this.chroma = new Float32Array(12);
    this.thick = 0;              // 厚み（同時に鳴る帯域数を 0..1 に。メーター表示用）

    // 生（正規化前）の値。記録して音質差（レベル/周波数特性/ダイナミクス）を比較するため。
    this.rawRms = 0;        // 時間波形 RMS（音量）
    this.rawCentroid = 0;   // スペクトル重心比（明るさ＝高域の比重）
    this.rawFlux = 0;       // スペクトル流束比（アタック量）
    this.rawMel = new Float32Array(8); // 帯域 log エネルギー（EQ＝周波数特性）

    // ライブ補正のつまみ（GUIから調整）。
    this.inGain = 1.0;           // 入力ゲイン（マイクが小さい時に上げる。タブは1付近でOK）
    this.energyExp = 1.0;        // 盛り上がり強調（>1=メリハリ強, <1=静かでも明るめ）
    this.highTilt = 0.7;         // 明るさへの高音の効き（0=全帯域均等, 1=高音を強く重視）
    this.thickMix = 0.3;         // 明るさ＝厚み(同時に鳴る帯域数)×thickMix ＋ 音量(mel)×(1-thickMix)。
                                 // オフライン正解ではこの曲のクライマックスは energy(音量)で出るので音量主導(0.3)。
                                 // 厚みは中盤ずっと飽和して区別しにくいので控えめ（1=厚みのみ, 0=音量のみ）。
    this.melExp = 1.0;           // 深さ強調（mel のメリハリ）
    // MEL(深さ)用の平滑とレンジ記憶（即スナップ版 push＝帯域が機敏に開く）。明るさもこの mel から作る。
    this.tune = { attack: 0.05, release: 0.22, loTau: 25.0, hiTau: 8.0 };
    // 明るさ(energy): 正規化済み mel の「鳴ってる帯域」(p-norm)を源にするので自動レンジ不要。
    this.energyTune = { attack: 0.10, release: 0.30 }; // 明るさの平滑（上り/下り）
    this.silenceGate = 0.05;     // これ未満の絶対音量(bb)は真の無音とみなし暗くする
    this.riseMax = 1.5;          // 明るくなる速さの上限（毎秒。小さいほどゆっくり明るくなる）
    this.fallMax = 0.8;          // 暗くなる速さの上限（毎秒）
    this._eSm = 0;               // 明るさ源の平滑値
    this._eOut = 0;              // スルーレート済み energy の現在値

    // 内部状態
    this._expC = new Expander();
    this._expM = Array.from({ length: 8 }, () => new Expander());
    this._bSm = 0;               // brightness 平滑
    this._fluxArmed = true;      // 拍代わりのエッジ検出ヒステリシス
    this._beat = false;
  }

  async startMic() {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
    });
    this._init(stream, 'マイク');
  }

  async startTab() {
    // タブ音声を録るには video も要求する必要がある（音声のみは不可）。映像は使わないので停止する。
    const stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true });
    if (stream.getAudioTracks().length === 0) {
      stream.getTracks().forEach((t) => t.stop());
      throw new Error('no-audio'); // 「タブの音声を共有」にチェックが入っていない
    }
    stream.getVideoTracks().forEach((t) => t.stop()); // 映像は不要（音声トラックは残る）
    this._init(stream, 'タブ音声');
  }

  _init(stream, label) {
    this.stream = stream;
    const Ctx = window.AudioContext || window.webkitAudioContext;
    this.ctx = new Ctx();
    const src = this.ctx.createMediaStreamSource(stream);
    const an = this.ctx.createAnalyser();
    an.fftSize = 2048;
    an.smoothingTimeConstant = 0.5; // FFT 自体も少し平滑（残りは Expander が担う）
    src.connect(an); // destination へは繋がない（タップのみ。スピーカーに二重再生/ハウリングさせない）

    this.analyser = an;
    this.sr = this.ctx.sampleRate;
    this.bins = an.frequencyBinCount;       // = fftSize/2
    this.binHz = this.sr / an.fftSize;
    this.freqDb = new Float32Array(this.bins);
    this.timeBuf = new Float32Array(an.fftSize);
    this.mag = new Float32Array(this.bins);
    this.prevMag = new Float32Array(this.bins);

    this._buildMelEdges();
    this._buildChromaMap();

    this.label = label;
    this.ready = true;
    if (this.ctx.state === 'suspended') this.ctx.resume(); // ユーザー操作直後なので解錠できる
  }

  // 8つの log 等間隔メル風帯域の bin 境界（50Hz 〜 Nyquist/12kHz の小さい方）
  _buildMelEdges() {
    const lo = 50, hi = Math.min(this.sr / 2, 12000);
    this.melEdges = new Int32Array(9);
    for (let b = 0; b <= 8; b++) {
      const f = lo * Math.pow(hi / lo, b / 8);
      this.melEdges[b] = Math.max(1, Math.min(this.bins - 1, Math.round(f / this.binHz)));
    }
  }

  // 各 bin → ピッチクラス(0..11)。楽音域(約55Hz〜4kHz)だけ使う（低域ノイズ/超高域を除外）。
  _buildChromaMap() {
    this.chromaPc = new Int8Array(this.bins).fill(-1);
    for (let i = 1; i < this.bins; i++) {
      const f = i * this.binHz;
      if (f < 55 || f > 4000) continue;
      const midi = Math.round(69 + 12 * Math.log2(f / 440));
      this.chromaPc[i] = ((midi % 12) + 12) % 12;
    }
  }

  // 毎フレーム: 生スペクトルから特徴を作り、Expander で平滑＋レンジ拡張して 0..1 に。
  update(dt) {
    if (!this.ready) return;
    if (!(dt > 0)) dt = 1 / 60;
    const an = this.analyser;
    an.getFloatTimeDomainData(this.timeBuf);
    an.getFloatFrequencyData(this.freqDb); // dB（概ね -100..0）
    const t = this.tune;

    // rawRms は記録（音質比較）用に残す。明るさ(energy)の源は後段の BB（全帯域均等）に変更したので
    // ここでは energy を作らない（RMS は低音偏重で、高音ストリングス等の盛り上がりで光が落ちるため）。
    let sq = 0;
    for (let i = 0; i < this.timeBuf.length; i++) { const v = this.timeBuf[i]; sq += v * v; }
    this.rawRms = Math.sqrt(sq / this.timeBuf.length) * this.inGain;

    // dB → 線形振幅。重心(brightness)とスペクトル流束(current)を同時集計。
    const mag = this.mag, prev = this.prevMag, bins = this.bins;
    let total = 0, centroidNum = 0, flux = 0;
    for (let i = 0; i < bins; i++) {
      let m = Math.pow(10, this.freqDb[i] / 20);
      if (!(m > 0) || !isFinite(m)) m = 0;
      mag[i] = m;
      total += m;
      centroidNum += i * m;
      const d = m - prev[i];
      if (d > 0) flux += d;
      prev[i] = m;
    }

    // brightness = スペクトル重心の比（音量非依存）。軽い平滑のみ。
    const centroidRatio = total > 1e-9 ? (centroidNum / total) / bins : 0;
    this.rawCentroid = centroidRatio;
    const bTarget = clamp01(Math.sqrt(centroidRatio) * 1.9);
    this._bSm += (bTarget - this._bSm) * (1 - Math.exp(-dt / 0.12));
    this.brightness = clamp01(this._bSm);

    // current = 流束/総和（音量非依存）→ 速いエキスパンダ（アタック感を残す）
    const fluxRatio = total > 1e-9 ? flux / total : 0;
    this.rawFlux = fluxRatio;
    this.current = this._expC.push(fluxRatio, dt, 0.01, 0.10, 6, 3, 0.002); // 流束は速め＆短い記憶

    // mel[8] = 帯域の線形エネルギー和を sqrt で軽く圧縮し、帯域ごと独立エキスパンダ。
    // （log 圧縮＋高い floor で値が潰れて MEL が死んでいたので、線形 sqrt ＋低い floor に変更）
    // 同時に bb（帯域 sqrt の均等平均＝絶対音量・無音ゲート用）と、厚み算出用の Σs/Σs² を集計。
    let bb = 0, sumS = 0, sumS2 = 0;
    for (let b = 0; b < 8; b++) {
      let s = 0;
      for (let i = this.melEdges[b]; i < this.melEdges[b + 1]; i++) s += mag[i];
      s *= this.inGain;
      this.rawMel[b] = s; // 生＝線形帯域エネルギー（周波数特性の比較用）
      const sq2 = Math.sqrt(s);
      bb += sq2;
      sumS += sq2; sumS2 += sq2 * sq2; // 厚み(実効帯域数)= (Σ)²/Σ² 用
      const mn = this._expM[b].push(sq2, dt, t.attack, t.release, t.loTau, t.hiTau, 0.03);
      this.mel[b] = clamp01(Math.pow(mn, this.melExp));
      // 帯域アタック: 正規化レベルの正の立ち上がりを増幅し、速いアタック/やや速いリリースで平滑（ピッと弾いて消える）
      const rise = Math.max(0, this.mel[b] - this._melPrev[b]);
      this._melPrev[b] = this.mel[b];
      const tgt = clamp01(rise * this.onsetGain);
      const kOn = 1 - Math.exp(-dt / (tgt > this.melOnset[b] ? 0.01 : 0.10)); // 上りは速く / 下りはやや速く
      this.melOnset[b] += (tgt - this.melOnset[b]) * kOn;
    }
    bb /= 8;

    // 厚み（オーケストラの盛り上がり）= 実効帯域数 (Σs)²/Σs²（同時に満遍なく鳴る帯域の数, 1..8）を 0..1 に。
    const neff = sumS2 > 1e-9 ? (sumS * sumS) / sumS2 : 0;
    const thick = clamp01((neff - 2) / 6);
    this.thick = thick;
    // 音量側 = 正規化済み mel の「鳴ってる帯域」p-norm(p=3, 高音重み)。平均だと無音帯域に薄まるのを回避。
    let num = 0, wsum = 0;
    for (let b = 0; b < 8; b++) {
      let w = 1 + this.highTilt * (b - 3.5) * 0.5; // b=0 軽く / b=7 重く
      if (w < 0.1) w = 0.1;
      const m = this.mel[b];
      num += w * m * m * m; wsum += w;
    }
    const melAct = Math.cbrt(num / wsum);
    // 明るさ源 = 厚み×thickMix ＋ 音量×(1-thickMix)。無音ゲート: 真の無音(bb小)だけ暗くする。
    const gate = Math.min(1, bb / Math.max(1e-4, this.silenceGate));
    const src = (this.thickMix * thick + (1 - this.thickMix) * melAct) * gate;
    // 平滑（上り/下り）→ コントラスト → スルーレート制限（急な明滅を防ぎ滑らかに脈打つ）
    const et = this.energyTune;
    const eTau = src > this._eSm ? et.attack : et.release;
    this._eSm += (src - this._eSm) * (1 - Math.exp(-dt / Math.max(1e-3, eTau)));
    const eTarget = Math.pow(clamp01(this._eSm), this.energyExp);
    this._eOut += Math.max(-this.fallMax * dt, Math.min(this.riseMax * dt, eTarget - this._eOut));
    this.energy = clamp01(this._eOut);

    // chroma[12] = bin をピッチクラスに畳み込み、そのフレームの最大で正規化（chroma_cqt 同様）
    const chroma = this.chroma;
    for (let k = 0; k < 12; k++) chroma[k] = 0;
    for (let i = 1; i < bins; i++) {
      const pc = this.chromaPc[i];
      if (pc >= 0) chroma[pc] += mag[i];
    }
    let cmax = 1e-9;
    for (let k = 0; k < 12; k++) if (chroma[k] > cmax) cmax = chroma[k];
    for (let k = 0; k < 12; k++) chroma[k] = clamp01(chroma[k] / cmax);

    // ライブの拍代わり: current の立ち上がりエッジ（ヒステリシスで誤連発を防ぐ）
    let beat = false;
    if (this.current > 0.5 && this._fluxArmed) { beat = true; this._fluxArmed = false; }
    else if (this.current < 0.3) { this._fluxArmed = true; }
    this._beat = beat;
  }

  // 直近フレームで拍（オンセット）を踏んだか
  beatNow() { return this._beat === true; }

  stop() {
    this.ready = false;
    if (this.stream) this.stream.getTracks().forEach((t) => t.stop());
    if (this.ctx) this.ctx.close().catch(() => {});
    this.stream = null;
    this.ctx = null;
    this.analyser = null;
  }
}
