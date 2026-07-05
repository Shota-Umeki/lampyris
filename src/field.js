// field.js — 場エンジン（不変の核）
//
// 設計の固い線: ここは「音楽 -> 場」を作る場所。身体(embodiments/*)の描画やジオメトリは
// 一切持ち込まない。身体は下の sample* API 越しにだけ場を感じる。
//
// M1 段階: 音楽データにはまだ依存しない。手続き的なノイズ場（curl noise + 浮力）だけを公開する。
// 音楽スカラー(energy/current/brightness/...)を受け取る「差込口」だけ用意し、中身は M2 以降で埋める。
// curl noise は発散ゼロ（非圧縮）の滑らかな流れを生む（Bridson, Hourihan & Nordenstam 2007）。

// ---- improved Perlin noise 3D（依存を増やさない自前実装。Ken Perlin 2002） ----
const PERM = new Uint8Array(512);
(function initPerm() {
  const p = [
    151,160,137,91,90,15,131,13,201,95,96,53,194,233,7,225,140,36,103,30,69,
    142,8,99,37,240,21,10,23,190,6,148,247,120,234,75,0,26,197,62,94,252,219,
    203,117,35,11,32,57,177,33,88,237,149,56,87,174,20,125,136,171,168,68,175,
    74,165,71,134,139,48,27,166,77,146,158,231,83,111,229,122,60,211,133,230,
    220,105,92,41,55,46,245,40,244,102,143,54,65,25,63,161,1,216,80,73,209,76,
    132,187,208,89,18,169,200,196,135,130,116,188,159,86,164,100,109,198,173,
    186,3,64,52,217,226,250,124,123,5,202,38,147,118,126,255,82,85,212,207,206,
    59,227,47,16,58,17,182,189,28,42,223,183,170,213,119,248,152,2,44,154,163,
    70,221,153,101,155,167,43,172,9,129,22,39,253,19,98,108,110,79,113,224,232,
    178,185,112,104,218,246,97,228,251,34,242,193,238,210,144,12,191,179,162,
    241,81,51,145,235,249,14,239,107,49,192,214,31,181,199,106,157,184,84,204,
    176,115,121,50,45,127,4,150,254,138,236,205,93,222,114,67,29,24,72,243,141,
    128,195,78,66,215,61,156,180
  ];
  for (let i = 0; i < 512; i++) PERM[i] = p[i & 255];
})();

function fade(t) { return t * t * t * (t * (t * 6 - 15) + 10); }
function lerp(a, b, t) { return a + t * (b - a); }
function grad(hash, x, y, z) {
  const h = hash & 15;
  const u = h < 8 ? x : y;
  const v = h < 4 ? y : (h === 12 || h === 14 ? x : z);
  return ((h & 1) === 0 ? u : -u) + ((h & 2) === 0 ? v : -v);
}

function perlin3(x, y, z) {
  const X = Math.floor(x) & 255, Y = Math.floor(y) & 255, Z = Math.floor(z) & 255;
  x -= Math.floor(x); y -= Math.floor(y); z -= Math.floor(z);
  const u = fade(x), v = fade(y), w = fade(z);
  const A = PERM[X] + Y, AA = PERM[A] + Z, AB = PERM[A + 1] + Z;
  const B = PERM[X + 1] + Y, BA = PERM[B] + Z, BB = PERM[B + 1] + Z;
  return lerp(
    lerp(
      lerp(grad(PERM[AA], x, y, z), grad(PERM[BA], x - 1, y, z), u),
      lerp(grad(PERM[AB], x, y - 1, z), grad(PERM[BB], x - 1, y - 1, z), u), v),
    lerp(
      lerp(grad(PERM[AA + 1], x, y, z - 1), grad(PERM[BA + 1], x - 1, y, z - 1), u),
      lerp(grad(PERM[AB + 1], x, y - 1, z - 1), grad(PERM[BB + 1], x - 1, y - 1, z - 1), u), v),
    w);
}

// ---- 場エンジン本体 ----
export class Field {
  constructor(opts = {}) {
    // --- 調整パラメータ（見て決める対象） ---
    this.buoyancy    = opts.buoyancy    ?? 0.03;  // わずかな上向き（自前の漂い。流れの邪魔をしない程度）
    this.noiseScale  = opts.noiseScale  ?? 0.06;  // curl(3D)の空間スケール。小さい=大きく“数えられる”少数の渦
    this.curlTexture = opts.curlTexture ?? 0.5;   // 3D水流の強さ（curlの寄与。盛り上がりで大きな流れになる）
    this.flowFloor   = opts.flowFloor   ?? 0.12;  // 静かな時の流れの下限（小さいほど静止に近い＝静かはあまり動かない）
    this.timeScale   = opts.timeScale   ?? 0.12;  // curl の時間発展の速さ
    this._eps = 0.35; // curl の有限差分幅

    // --- 流れの「方向」（全粒子で共有＝コヒーレントな流れ）---
    // 方向は和声(chroma)＋音色(brightness)から決める。同じ音が続けば方向は一定、
    // 転調・新しい楽器/音色が混ざると chroma/brightness が変わり方向が変わる。
    this.flowSpeedBase = opts.flowSpeedBase ?? 0.12; // 常時の流れの速さ（静かでも少し流れる）
    this.flowSpeedGain = opts.flowSpeedGain ?? 0.85; // M3: current（オンセット）で速くなる量
    this.turnRate      = opts.turnRate      ?? 1.1;  // 方向転換の速さ[1/s]（小さい=ゆっくり向きを変える）
    this.brightnessTurn = opts.brightnessTurn ?? 2.2; // 音色(brightness)が方向角に与える回転量[rad]
    this.chromaTau     = opts.chromaTau     ?? 0.35; // chroma の平滑化（細かな揺れで方向がブレないように）
    // FB: 全員が同じ向き＝行進すると「意志がない/自分が動いている」ように見える → 全体ドリフトは既定OFF。
    // 動きは位置ごとに向きが違う curl ノイズ（＝自前の漂い, M1の質感）に戻す。music は水のざわめきを増すだけ。
    this.flowEnergyGain = opts.flowEnergyGain ?? 3.0; // energy(盛り上がり)で流れが速くなる量（抑揚の幅）
    this.flowEnergyExp  = opts.flowEnergyExp  ?? 1.5; // energy→速さの指数（>1で静かを抑え盛り上がりを立てる）
    this.curlGain       = opts.curlGain       ?? 1.0; // オンセット(current)で渦がさらに増える量（ざわめき）
    this.flowCoherence  = opts.flowCoherence  ?? 0.0; // 全体ドリフトの強さ。0=完全バラバラ, >0で僅かに共有方向(行進)
    this.flowDir   = [1, 0, 0];                 // 現在の流れ方向（単位ベクトル, xy平面主体）
    this._chromaS  = new Float32Array(12);      // 平滑化した chroma
    this._chromaInit = false;

    // --- 音楽 → 光量（うねり/呼吸）の写像パラメータ（M2「見て決める」対象） ---
    this.intensityBase = opts.intensityBase ?? 0.7; // 静寂時の平均光量（自前で生きている＝0にしない）
    this.intensityGain = opts.intensityGain ?? 1.9; // energy で平均光量が上がる量（ダイナミックレンジ）
    this.breathExp     = opts.breathExp     ?? 1.4; // 1=線形, >1=指数（小音を抑え山を立てる＝露骨さ調整）
    // 呼吸（脈動）: 速さは曲のテンポに同期する（energy では速くしない）。
    // 盛り上がりは「速さ」でなく「脈の深さ(amp)」で強く見せる。
    // 何拍で1呼吸か（大=ゆっくり）。テンポ同期だが「拍」ではなく「1小節」スケールにする。
    // テンポは2倍検出されがち(例: 123BPM)なので 8 ≒ 1小節 ≒ 約4秒/呼吸。
    this.beatsPerBreath = opts.beatsPerBreath ?? 8.0;
    this.fallbackBpm    = opts.fallbackBpm    ?? 60;  // テンポ未取得時の既定
    this.pulseAmpBase   = opts.pulseAmpBase   ?? 0.05; // 静寂時の脈の深さ（ほぼ一定）
    this.pulseAmpGain   = opts.pulseAmpGain   ?? 0.65; // energy で脈が深くなる（盛り上がり=強い呼吸）
    this.breathPhase    = 0;                           // 脈の位相（update で進める）
    // M4 鼓動: 呼吸(1小節)より速い「心拍」層を重ねる（plan §3「速い鼓動」）。テンポ2倍検出ぎみなので遅め。
    this.beatsPerHeart = opts.beatsPerHeart ?? 6.0;  // 何拍で1鼓動か（大=ゆっくり。6≒約0.35Hz/周期約3秒）
    this.heartAmpBase  = opts.heartAmpBase  ?? 0.05; // 静かな時の鼓動(なめらかな脈)の深さ
    this.heartAmpGain  = opts.heartAmpGain  ?? 0.45; // energy で鼓動が深くなる（深め＝見える, でも遅いので邪魔しない）
    this.heartPhase    = 0;                           // 鼓動の位相（update で進める）
    this.heartTick = false; // 鼓動の瞬間フラグ（update で立て、身体が個体 twinkle を焚く＝脈動の見える表現）
    // M5 空間構造: mel_field[8] を深さ(z)方向の強度場に。深部(奥/-z)=低音, 浅部(手前/+z)=高音。
    this.depthBase = opts.depthBase ?? 0.5; // 深さ強度の下駄（その帯域が静かでもこの割合は光る。1=深さで暗くしない）
    this.depthGain = opts.depthGain ?? 1.2; // その深さの帯域が鳴っているとき明るくなる量
    this.depthSharp = opts.depthSharp ?? 1.0; // 帯域→明るさの指数（>1でコントラスト強）
    // mel 8帯域は互いに強く相関する（盛り上がると一斉に上がる）ので、絶対値だと深さの構造が出ず
    // energy 呼吸光と区別できない。そこで「その瞬間のスペクトル平均からのズレ」で深さに差をつける。
    this.depthContrast = opts.depthContrast ?? 1.0; // 0=絶対値, 1=平均より上の帯域だけ明るく/下は暗く
    this._melMean = 0.5; // 各フレームの mel 平均（update で算出）
    // M6 色: chroma(和声)由来の色相・彩度の素。身体が sampleHue()/sampleChromaStrength() で受け取る。
    this._hueOffset = 0;      // 円環平均角→色相オフセット(-0.5..0.5)。和音で回る・転調で動く
    this._chromaStrength = 0; // 調性の鋭さ 0..1（はっきりした和音=高, ノイズ/静寂=低）→彩度に使う
    // 鼓動の「揺らぎ」: 拍の速さをゆっくり不規則に変える（心拍ゆらぎ＝生命感。一定だと機械的）。
    this.heartWobble      = opts.heartWobble      ?? 0.4;  // 速さの揺らぎ幅（±割合）
    this.heartWobbleSpeed = opts.heartWobbleSpeed ?? 0.12; // 揺らぎが変化する速さ（小=ゆっくりうねる）
    this._t = 0;                                            // 内部時刻（揺らぎノイズ用）

    // 音楽変調の差込口。main から毎フレーム更新する。
    // chroma は12音のクロマ、brightness はスペクトル重心（音色の明るさ）。
    this.mod = { energy: 0, brightness: 0, current: 0, beatPulse: 0, tempo: 0,
                 chroma: new Float32Array(12), mel: new Float32Array(8),
                 melOnset: new Float32Array(8) }; // 帯域ごとのアタック（身体が「鳴った瞬間の弾け」に使う）
  }

  // 毎フレーム呼ぶ: 呼吸位相＋流れの方向を更新する。
  update(dt) {
    // 呼吸（テンポ同期）
    const bpm = this.mod.tempo > 0 ? this.mod.tempo : this.fallbackBpm;
    this.breathPhase += dt * ((bpm / 60) / this.beatsPerBreath);
    // 心拍の速さをゆっくり不規則に揺らす（心拍ゆらぎ＝生命感）。perlin で滑らかなうねり。
    this._t += dt;
    const wob = Math.max(0.1, 1 + this.heartWobble * perlin3(this._t * this.heartWobbleSpeed, 11.3, 0.0));
    const hp0 = this.heartPhase;
    this.heartPhase += dt * ((bpm / 60) / this.beatsPerHeart) * wob; // M4: 心拍（呼吸より速い層・揺らぎ付き）
    this.heartTick = Math.floor(this.heartPhase) > Math.floor(hp0); // 新しい鼓動に入った瞬間=true（身体が twinkle を焚く）

    // M5: いまのスペクトル平均（深さコントラストの基準）。
    let ms = 0; for (let k = 0; k < 8; k++) ms += this.mod.mel[k];
    this._melMean = ms / 8;

    // --- 流れの方向: 和声(chroma)＋音色(brightness)から目標方向を作り、滑らかに向ける ---
    // chroma を平滑化（細かな揺れで方向がブレないように）。
    const aC = 1 - Math.exp(-dt / Math.max(1e-3, this.chromaTau));
    const c = this.mod.chroma;
    if (!this._chromaInit) { for (let k = 0; k < 12; k++) this._chromaS[k] = c[k]; this._chromaInit = true; }
    else { for (let k = 0; k < 12; k++) this._chromaS[k] += aC * (c[k] - this._chromaS[k]); }

    // クロマの「円環平均角」= 和声の中心。同じ和音が続けば一定、転調で回る。
    let sx = 0, sy = 0, sumC = 0;
    for (let k = 0; k < 12; k++) {
      const ang = (2 * Math.PI * k) / 12;
      sx += this._chromaS[k] * Math.cos(ang);
      sy += this._chromaS[k] * Math.sin(ang);
      sumC += this._chromaS[k];
    }
    const mag = Math.hypot(sx, sy);

    // M6 色: 円環平均角=和声の色相、ベクトル長/総和=調性の鋭さ(=彩度)。静寂時は前の色相を保持。
    this._chromaStrength = sumC > 1e-4 ? Math.min(1, mag / sumC) : 0;
    if (mag > 1e-3) this._hueOffset = Math.atan2(sy, sx) / (2 * Math.PI); // -0.5..0.5
    if (mag > 1e-3) { // 和声がはっきりしている時だけ方向を更新（静寂/曖昧時は今の向きを保持）
      // 音色(brightness)で角度を回す＝同じ和声でも別の楽器が混ざると方向が変わる。
      const theta = Math.atan2(sy, sx) + this.mod.brightness * this.brightnessTurn;
      const tx = Math.cos(theta), ty = Math.sin(theta); // xy平面の目標方向
      const a = Math.min(1, dt * this.turnRate);        // 滑らかに向き直す
      let nx = this.flowDir[0] + a * (tx - this.flowDir[0]);
      let ny = this.flowDir[1] + a * (ty - this.flowDir[1]);
      const nz = this.flowDir[2] + a * (0 - this.flowDir[2]);
      const n = Math.hypot(nx, ny, nz) || 1;
      this.flowDir[0] = nx / n; this.flowDir[1] = ny / n; this.flowDir[2] = nz / n;
    }
  }

  // スカラーポテンシャル（3成分）。curl を取ると非圧縮な流れになる。
  _potential(x, y, z, t, out) {
    const s = this.noiseScale;
    const tt = t * this.timeScale;
    out[0] = perlin3(x * s, y * s, z * s + tt);
    out[1] = perlin3((x + 31.4) * s, (y - 17.2) * s, (z + 5.1) * s + tt);
    out[2] = perlin3((x - 9.8) * s, (y + 23.6) * s, (z - 41.3) * s + tt);
  }

  // 身体が呼ぶ主 API: 位置(px,py,pz)・時刻 t における流速ベクトルを out[3] へ書く。
  // 「共有方向の流れ（コヒーレント）＋小さな curl 揺らぎ＋わずかな浮力」。静寂でも媒体は動く。
  sampleVelocity(px, py, pz, t, out) {
    const e = this._eps;
    const a = [0, 0, 0], b = [0, 0, 0];

    // curl = (∂Pz/∂y - ∂Py/∂z, ∂Px/∂z - ∂Pz/∂x, ∂Py/∂x - ∂Px/∂y) … 揺らぎ用
    this._potential(px, py + e, pz, t, a); this._potential(px, py - e, pz, t, b);
    const dPzdy = (a[2] - b[2]) / (2 * e), dPxdy = (a[0] - b[0]) / (2 * e);
    this._potential(px, py, pz + e, t, a); this._potential(px, py, pz - e, t, b);
    const dPxdz = (a[0] - b[0]) / (2 * e), dPydz = (a[1] - b[1]) / (2 * e);
    this._potential(px + e, py, pz, t, a); this._potential(px - e, py, pz, t, b);
    const dPydx = (a[1] - b[1]) / (2 * e), dPzdx = (a[2] - b[2]) / (2 * e);
    const cx = dPzdy - dPydz, cy = dPxdz - dPzdx, cz = dPydx - dPxdy;

    // 環境(水)の流れは位置依存の curl ノイズが主体 → 場所ごとに向きが違い、個々がバラけて漂う。
    // 全員同じ向きの「行進」はしない（flowCoherence>0 のときだけ僅かな共有ドリフトを足す）。
    // 活発さ(抑揚): energy(盛り上がり)で大きく速く＋current(オンセット)でざわつく。
    // ※以前は current だけで駆動 → オンセットの少ない盛り上がりで動きが止まっていた、を修正。
    const ev = Math.pow(Math.max(0, this.mod.energy), this.flowEnergyExp);
    // 流れの活発さ: 静かは flowFloor までしか動かない → 盛り上がりで大きな3D水流に。
    // curl は3次元(cx,cy,cz)なので手前⇄奥(z)にも流れ、深さで向きが違う＝洗濯機ではない立体的な水流。
    const vigor = this.flowFloor + this.flowEnergyGain * ev + this.curlGain * this.mod.current;
    const ct = this.curlTexture * vigor;
    const coh = this.flowCoherence;
    const drift = coh > 0 ? (this.flowSpeedBase + this.flowSpeedGain * this.mod.current) * coh : 0;
    const buoy = this.buoyancy * vigor; // 浮力も活発さに応じて（静かは漂い上がらない）

    out[0] = ct * cx + drift * this.flowDir[0];
    out[1] = ct * cy + drift * this.flowDir[1] + buoy; // y が上向き
    out[2] = ct * cz + drift * this.flowDir[2];
    return out;
  }

  // 強度（光量）。M2: energy で全体が呼吸する（空間一様）。M5 で mel_field(深さ) を載せる予定。
  // 静寂(energy=0)でも intensityBase の光を保つ＝媒体は自前で生きている。
  // 平均光量(level)は energy で上がり、脈動(pulse)は energy で速く・深くなる。
  sampleIntensity(/* px, py, pz, t */) {
    const e = Math.pow(Math.max(0, this.mod.energy), this.breathExp);
    const level = this.intensityBase + this.intensityGain * e;
    const amp = this.pulseAmpBase + this.pulseAmpGain * e;
    const pulse = amp * Math.sin(2 * Math.PI * this.breathPhase);
    // M4 鼓動: 呼吸の上に速い心拍を小さく重ねる（energy で深くなる）。
    const heartAmp = this.heartAmpBase + this.heartAmpGain * e;
    const heart = heartAmp * Math.sin(2 * Math.PI * this.heartPhase);
    return Math.max(0.0, level + pulse + heart);
  }

  // M5 空間構造: 正規化深さ u∈[0,1]（0=深部/奥=低音, 1=浅部/手前=高音）の明るさ係数を返す。
  // mel_field[8] を線形補間し、深さごとに「その帯域が鳴っているほど明るい」場を作る。
  sampleDepth(u) {
    const fb = Math.min(0.9999, Math.max(0, u)) * 7;
    const i0 = fb | 0, frac = fb - i0;
    const m = this.mod.mel;
    const band = m[i0] + (m[i0 + 1] - m[i0]) * frac;
    // コントラスト: 絶対値 band と、平均からのズレを 0.5 中心に戻した値を depthContrast でブレンド。
    // 0→絶対値（全深さ一斉に明るい）、1→相対値（鳴っている帯域の深さだけ明るく、他は暗く）。
    const rel = band - this._melMean + 0.5;
    const v = band + (rel - band) * this.depthContrast;
    return this.depthBase + this.depthGain * Math.pow(Math.max(0, v), this.depthSharp);
  }

  // M6 色: chroma 円環平均由来の色相オフセット(-0.5..0.5)。身体が hueBase/hueRange で本来色に混ぜる。
  sampleHue() { return this._hueOffset; }
  // M6 色: 調性の鋭さ 0..1（はっきりした和音=高, ノイズ/静寂=低）。彩度に使う。
  sampleChromaStrength() { return this._chromaStrength; }
  // M6 色（粒子＝音 方式）: 平滑化した chroma[12]（各音の強さ 0..1）。身体が音→色の発色に使う。
  sampleChroma() { return this._chromaS; }
}
