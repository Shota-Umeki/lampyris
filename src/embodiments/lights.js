// embodiments/lights.js — 身体#1: 水中の光（粒子群）
//
// 設計の固い線: ここは「場をどう感じ、どう動くか」だけ。場の作り方(ノイズ/音楽)は知らない。
// field.sampleVelocity() 越しにだけ場を感じ、自分のジオメトリを更新する。
// 将来 ferrofluid.js / slime.js / sardines.js は同じ field を別の感じ方で消費する。

import * as THREE from 'three';

export class Lights {
  constructor(opts = {}) {
    // --- 調整パラメータ（M1/M2「見て決める」対象） ---
    // count = 「最大数」のプール。静寂では一部だけ点き、盛り上がると残りが点いて増える。
    this.count    = opts.count    ?? 1300;          // 光の最大数（盛り上がりのピーク）
    // z を深くして遠近感を出す（近い粒子＝大きく / 遠い粒子＝小さく。明るさは別管理）。
    this.bounds   = opts.bounds   ?? { x: 22, y: 14, z: 22 }; // 漂う水槽の半サイズ
    this.sizeMin  = opts.sizeMin  ?? 0.3;           // サイズの個体差（最小/最大）
    this.sizeMax  = opts.sizeMax  ?? 1.9;
    this.baseColor = new THREE.Color(opts.color ?? 0x8fd8ff); // ほの青い水中の光（home色相の目安 ~0.55）
    // M6 色（粒子＝音 方式）: 各粒子に12音のどれかを固定割当＝固有色。発色 = chroma[その音]×energy。
    // 静かな時は全員 hueBase(青) に収束、盛り上がりで「鳴っている音」の色の粒子が自分の色へ開く＝色とりどり。
    this.hueBase     = opts.hueBase     ?? 0.63; // 静かな時に全粒子が寄る色（home=濃い青）
    this.hueRotate   = opts.hueRotate   ?? 0.0;  // 音→色パレットの回転（どの音がどの色か。暖色の出方を調整）
    // 色相環の「開き」を energy で制御＝静かは青近傍の狭い帯（似た色）、ピークで全色相（暖色も＝色とりどり）。
    this.hueSpanMin  = opts.hueSpanMin  ?? 0.25; // 静かな時の色幅（青中心の狭い帯。0=完全に青）
    this.spreadExp   = opts.spreadExp   ?? 2.0;  // 全色相へ開く曲線（大=本当のピークだけ暖色まで開く）
    // 盛り上がり指標: energy だけでなく MEL の全帯域(低〜高)の充実度も足す（全帯域が鳴る=真の盛り上がり）。
    this.melMix      = opts.melMix      ?? 0.5;  // 0=energyのみ, 1=MEL充実度のみ。盛り上がり判定の混合
    // per-note 発色（どの音が色づくか）。chroma×energy。responsive にしたいので閾値低め。
    this.colorGain   = opts.colorGain   ?? 2.0;  // 帯域の鳴り→色の開き量（大=少しの鳴りで色づく）
    this.colorExp    = opts.colorExp    ?? 1.0;  // 色が開き始める曲線（小=出やすい, 大=際立った時だけ）
    this.chromaSharp = opts.chromaSharp ?? 0.7;  // 音の鋭さ（小=弱い音も発色して色数が増える）
    this.satBase     = opts.satBase     ?? 1.0;  // 静かな時の彩度（濃い青）※高め
    this.satMax      = opts.satMax      ?? 1.0;  // 盛り上がりの彩度（鮮やか）※高め
    // 色の変化速度（時定数, 秒）。動き(drive)は生の帯域反応のまま、色(colorAmt)だけ滑らかに追従させて
    // チカチカを抑える。上り(attack)は素早く反応、下り(release)は少しゆっくり残す＝リアクションは残しつつ落ち着く。
    this.colorAttack = opts.colorAttack ?? 0.10; // 色が開く速さ（小=速い/敏感, 大=ゆっくり）
    this.colorRelease= opts.colorRelease?? 0.34; // 色が閉じる速さ（大=余韻を残す）
    // 楽器ごとの反応（帯域ベース）: 各粒子に「担当帯域(0..groups-1)」を固定で授け、その帯域(mel[band])の
    // 鳴り具合で「動き・色・発光」を個別に駆動する。＝ある楽器が鳴るとその粒子だけ速く・その楽器の色になる。
    // 帯域は近似的な楽器分け（低音=ベース/ドラム、高音=シンバル/上物）。分離不要で全曲＋ライブに効く。
    this.groups       = opts.groups       ?? 8;   // 帯域グループ数（=mel帯域数。色と反応の分割数）
    this.bandMix      = opts.bandMix      ?? 0.6;  // 動きを「担当帯域の鳴り」に寄せる度合い（0=従来の全体energy, 1=帯域のみ）
    this.bandLevel    = opts.bandLevel    ?? 0.55; // 帯域の絶対レベル→反応（鳴っていれば反応。サビの高音を黄に届かせる主役）
    this.bandProm     = opts.bandProm     ?? 2.5;  // 帯域の「際立ち」(全帯域平均との差)→反応（密なミックスでもコントラストを出す）
    this.leadBoost    = opts.leadBoost    ?? 0.6;  // 際立った帯域(=主旋律/前に出た楽器)の粒子を特に速くする量
    this.bandGlow     = opts.bandGlow     ?? 0.6;  // 担当帯域が鳴ると発光を足す量（鳴った楽器の粒子が光る）
    this.bandOnsetGain = opts.bandOnsetGain ?? 3.0; // 帯域アタック(melOnset)→瞬間の推進力（鳴った瞬間ピッと弾く）
    this.bandHueSpread = opts.bandHueSpread ?? 0.52; // 帯域ごとの色相の広がり（低音=青→高音=黄、間に紫赤橙）
    this.pitchWobble  = opts.pitchWobble  ?? 0.06; // 各粒子の音(note)で基調色を少し揺らす幅（同じ楽器でも個体差）
    // クライマックス(最高潮)は帯域の色を無視して全色レインボーで最も綺麗に。energy で虹化度を決める。
    this.climaxLo     = opts.climaxLo     ?? 0.82; // この energy から虹化を始める（本当のピークだけ）
    this.climaxHi     = opts.climaxHi     ?? 0.96; // この energy で全色レインボー全開（最高潮）
    // 群れは二層構成:
    //  【平常・ビルドアップ】= 局所リーダー追従(向きを揃えて流れる)。少数のリーダーが自由に泳ぎ、近い粒子が向きを揃える。
    //  【全体の流れ】= 場(field.js)の3D curl 水流に envWeight で乗る（奥行きで違う立体的な流れ）。局所追従は climax でフェード。
    this.leaderFrac   = opts.leaderFrac   ?? 0.06; // リーダー(先導個体)の割合
    this.followGain   = opts.followGain   ?? 4.0;  // 追従の速さ（進行方向をリーダーの向きへ揃える強さ）
    this.followPull   = opts.followPull   ?? 1.0;  // 追従の引き寄せ（位置へ近づく加速）。強いと塊になり疎密が出る→控えめ
    this.followRadius = opts.followRadius ?? 11.0; // 追従が届く距離＝局所性（遠い粒子は個のまま＝一斉には群れない）
    this.alignMix     = opts.alignMix     ?? 0.85; // 0=リーダーへ突進(塊になる) / 1=並走(向きだけ揃い散らばったまま流れる)
    this.leaderThrust = opts.leaderThrust ?? 1.5;  // リーダーの推進力倍率
    this.flockLo      = opts.flockLo      ?? 0.2;  // この energy から局所群れが立ち上がる
    this.flockHi      = opts.flockHi      ?? 0.7;  // この energy で局所群れ 全開
    this._flock = 0;  // 局所群れ度（energyから算出。climaxでフェードさせて共有渦へ譲る）
    this._climax = 0; // 最高潮度（energyから算出。色=虹 と 局所群れのフェードに使う）
    this.calmFloor = opts.calmFloor ?? 0.12; // 静かな時の個体の動きの下限（小=静かはあまり泳がない/ほぼ止まる）
    this.speed    = opts.speed    ?? 0.6;           // 移流の全体倍率（=速度の絶対値。早すぎたら下げる）
    // 寿命（フェードイン/アウト）: 急な出現/消滅をなくす。各個体が誕生→点灯→消灯を繰り返す。
    this.lifeMin  = opts.lifeMin  ?? 7.0;           // 寿命の範囲[秒]
    this.lifeMax  = opts.lifeMax  ?? 16.0;
    this.fadeFrac = opts.fadeFrac ?? 0.22;          // 寿命のうち冒頭/末尾をフェードに使う割合
    // 数 ↔ energy: 静寂では awakeBase の割合だけ点灯（今の良い数感）。energy で覚醒割合が増える。
    this.awakeBase   = opts.awakeBase   ?? 0.50;    // 静寂時に点いている割合（≒今の数）
    this.awakeGain   = opts.awakeGain   ?? 0.42;    // energy で覚醒が増える量（盛り上がりで数が増える）
    this.revealMargin = opts.revealMargin ?? 0.12;  // 覚醒のなめらかさ（ポップを防ぐ）
    // 盛り上がり(energy)で「近い粒子」が湧きやすくなる強さ（カメラは動かさない）。
    // 0=常に一様な奥行き, 大=energy が高いほど手前(near)に生成が偏る。
    this.nearSpawnBias = opts.nearSpawnBias ?? 0.7;
    // 近接レイヤー: 少数の粒子をカメラ手前(z>bounds.z)に生成＝大きく迫る粒子（奥行きの抑揚）。
    this.nearLayerFrac  = opts.nearLayerFrac  ?? 0.08; // 手前に迫る粒子の割合（0=なし）
    this.nearLayerReach = opts.nearLayerReach ?? 0.36; // bounds.z の何割ぶんカメラ側へ越えるか（大=より近く大きく）
    this._energy = 0; // 現在の energy（_spawn が生成深度のバイアスに使う）
    // --- 個体の運動: 空気抵抗(drag)モデル（アクティブマター, plan §8）。曲の盛り上がりが「加速度」になり、
    // 加速度が無いと drag ですぐ減速。ただし完全には止まらず curl の漂いへ戻る（静かでも生きている＝等速にしない）。
    this.swimSpeed       = opts.swimSpeed       ?? 2.0; // 盛り上がり時の推進力(加速度)の大きさ
    this.swimEnergyGain  = opts.swimEnergyGain  ?? 2.5; // energy(盛り上がり)→加速度（★主役。大=climaxで速い）
    this.swimCurrentGain = opts.swimCurrentGain ?? 1.0; // current(オンセット)→加速度の追い込み（アタック感）
    this.drag            = opts.drag            ?? 3.0; // ★空気抵抗。大=加速やめるとすぐ減速, 小=ぬるっと滑空
    this.spiralRate      = opts.spiralRate      ?? 0.9; // 進行方向を回す速さ[rad/s]＝曲がり/らせんの強さ（0=直進）
    this.axisDrift       = opts.axisDrift       ?? 0.7; // らせんの回転軸が漂う速さ（多様な3次元カーブに）
    this.wanderRate      = opts.wanderRate      ?? 0.5; // 進行方向の細かな気まぐれ（らせんに不規則さを足す）
    this.envWeight       = opts.envWeight       ?? 1.0; // 漂いの基準: 減速時に curl の水流へどれだけ寄せるか
    this.edgeGain       = opts.edgeGain       ?? 1.2; // 水槽の縁で内向きに戻す強さ（外へ泳ぎ去らない＝器が基準枠）
    this.edgeStart      = opts.edgeStart      ?? 0.8; // この割合(0..1)より内側では戻しを効かせない（中心寄り集まり防止）
    this.flashGain      = opts.flashGain      ?? 1.0; // M4 個体フラッシュ: 一瞬の明るさ（天井をどれだけ超えるか）
    this.flashDecay     = opts.flashDecay     ?? 8.0; // 個体フラッシュの減衰[1/s]（大=一瞬, 小=余韻）
    this.sparkleFrac    = opts.sparkleFrac    ?? 0.05; // 1発火で閃く個体の割合（点灯中からランダムに。低=まばら）
    // M4 鼓動の twinkle: 心拍ごとに点灯中の個体の一部がポツポツ瞬く（脈動の“見える”表現・energy高時のsparkleとは別）。
    this.heartSparkleFrac     = opts.heartSparkleFrac     ?? 0.25; // 1鼓動で瞬く個体の割合（多め＝鼓動が分かる）
    this.heartSparkleStrength = opts.heartSparkleStrength ?? 0.7;  // 瞬きの強さ（flashGain に掛かる。弱め）

    this.positions = new Float32Array(this.count * 3);
    this.sizes = new Float32Array(this.count);
    this.lum   = new Float32Array(this.count);      // 個体固有の明るさ（夜空の星: 半径と無関係な明暗）
    this.env   = new Float32Array(this.count);      // 明滅エンベロープ 0..1（サイズ&明るさを乗算）
    this.life  = new Float32Array(this.count);      // 現在の齢 0..1
    this.lifespan = new Float32Array(this.count);   // 個体ごとの寿命[秒]
    this.thresh = new Float32Array(this.count);     // 覚醒しきい値（静的。低いほど静寂でも点く）
    this.vel  = new Float32Array(this.count * 3);   // 速度状態（慣性=加速度のため毎フレーム保持）
    this.head = new Float32Array(this.count * 3);   // 自走の向き（意志。ゆっくり気まぐれに変わる）
    this.swim = new Float32Array(this.count);       // 泳ぐ速さの個体差
    this.turn = new Float32Array(this.count * 3);   // 進行方向を回す軸（曲がり/らせん。向きは漂い速さは一定）
    this.flash = new Float32Array(this.count);      // M4 個体フラッシュ 0..1（クライマックスでまれに各自が一瞬輝く）
    this.depth = new Float32Array(this.count).fill(1); // M5 深さ強度（各粒子の z に応じた明るさ係数）
    this.note = new Float32Array(this.count);       // M6 個体ごとの音(0..11)。色相の微ゆらぎ（不変）
    this.band = new Float32Array(this.count);       // 担当帯域(0..groups-1)＝楽器アイデンティティ（不変）
    this.leader = new Float32Array(this.count);     // 1=先導個体（自分の意志で泳ぐ）/ 0=フォロワー（不変）
    this.hue = new Float32Array(this.count);         // 担当帯域＋音から授かる基調色相（誕生時に確定＝不変）
    this.colorAmt = new Float32Array(this.count);    // 担当帯域の“いまの鳴り”0..1（毎フレーム更新＝色/発光がライブに開く）
    this.rainbow = new Float32Array(this.count);     // クライマックス用の全色相位置(0..1)＝最高潮で全色レインボーに（不変）

    for (let i = 0; i < this.count; i++) {
      // 個体固有の音(0..11)＝色相の微ゆらぎの素。整数部=音、端数=ゆらぎ（一生不変）。
      this.note[i] = Math.floor(Math.random() * 12) + (Math.random() - 0.5) * 0.7;
      // 担当帯域（楽器）を授ける（一生不変）。低番=低音, 高番=高音。均等に散らす。
      this.band[i] = Math.floor(Math.random() * this.groups);
      this.leader[i] = Math.random() < this.leaderFrac ? 1 : 0; // 少数を先導個体に（一生不変）
      this.rainbow[i] = ((this.note[i] / 12) % 1 + 1) % 1; // 最高潮で使う全色相位置（音でばらける）
      this._spawn(i);                               // 位置・寿命・授かる基調色を決める（色は担当帯域＋音から）
      this.life[i] = Math.random();                 // 初期位相をばらけさせる（一斉点滅を防ぐ）
      this.sizes[i] = THREE.MathUtils.lerp(this.sizeMin, this.sizeMax, Math.random());
      this.thresh[i] = Math.random();               // どの energy で点き始めるか（個体固有・不変）
      // 明るさは偏った分布（暗い星が多く、明るい星は少数）＝夜空らしさ。サイズとは独立。
      this.lum[i] = 0.28 + 0.72 * Math.pow(Math.random(), 1.8);
      if (this.leader[i]) this.lum[i] = Math.max(this.lum[i], 1.1); // 先導個体は明るめ＝群れの核が見える
      // 自走の初期方向（各個体の最初の意志）と泳ぐ速さの個体差。上下方向は控えめに。
      let hx = Math.random() * 2 - 1, hy = (Math.random() * 2 - 1) * 0.6, hz = Math.random() * 2 - 1;
      const hn = Math.hypot(hx, hy, hz) || 1;
      this.head[i * 3] = hx / hn; this.head[i * 3 + 1] = hy / hn; this.head[i * 3 + 2] = hz / hn;
      this.swim[i] = 0.5 + Math.random(); // 0.5..1.5 個体差
      // らせんの回転軸の初期向き（個体ごとにバラバラ＝皆ちがう曲がり方）。
      this.turn[i * 3] = Math.random() * 2 - 1;
      this.turn[i * 3 + 1] = Math.random() * 2 - 1;
      this.turn[i * 3 + 2] = Math.random() * 2 - 1;
    }

    // 先導個体の索引と、その現在位置・進行方向のバッファ（フォロワーが最寄りを探して追従する）。
    this._leaderIdx = [];
    for (let i = 0; i < this.count; i++) if (this.leader[i]) this._leaderIdx.push(i);
    if (this._leaderIdx.length === 0) this._leaderIdx.push(0); // 保険: 最低1体
    const nL = this._leaderIdx.length;
    this._Lx = new Float32Array(nL); this._Ly = new Float32Array(nL); this._Lz = new Float32Array(nL);
    this._Lhx = new Float32Array(nL); this._Lhy = new Float32Array(nL); this._Lhz = new Float32Array(nL);

    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(this.positions, 3));
    geo.setAttribute('aSize', new THREE.BufferAttribute(this.sizes, 1));
    geo.setAttribute('aLum', new THREE.BufferAttribute(this.lum, 1));
    geo.setAttribute('aEnv', new THREE.BufferAttribute(this.env, 1));
    geo.setAttribute('aFlash', new THREE.BufferAttribute(this.flash, 1));
    geo.setAttribute('aDepth', new THREE.BufferAttribute(this.depth, 1));
    geo.setAttribute('aHue', new THREE.BufferAttribute(this.hue, 1));
    geo.setAttribute('aColorAmt', new THREE.BufferAttribute(this.colorAmt, 1));
    geo.setAttribute('aRainbow', new THREE.BufferAttribute(this.rainbow, 1)); // 最高潮の全色相（不変）
    this.geometry = geo;

    // 加算ブレンドの点。サイズは距離で減衰（遠い光は小さく）。
    const mat = new THREE.ShaderMaterial({
      uniforms: {
        // M6 色は誕生時に CPU で確定して aHue/aColorAmt に焼く（一生不変）。彩度だけ live。
        uSatBase: { value: this.satBase },   // 色が弱い（帯域が静か）粒子の彩度
        uSatMax: { value: this.satMax },     // 色が強い（帯域が鳴る）粒子の彩度
        uPixelRatio: { value: Math.min(window.devicePixelRatio, 2) },
        uBrightness: { value: opts.brightness ?? 1.5 }, // 光点の明るさ（bloom の効きを決める）
        uBreath: { value: 1.0 },  // M2: energy による全体の呼吸（場の光量）
        uFlashGain: { value: this.flashGain }, // M4 フラッシュ/twinkle の明るさ係数（粒子ごとの aFlash に掛ける）
        // 楽器ごとの色: 静かは hueBase(青)へ収束、担当帯域が鳴るほど基調色(vHue)へ開く（ライブ）。
        uHueBase: { value: this.hueBase },     // 全粒子が静かな時に寄る色（青）
        uColorGain: { value: this.colorGain }, // 帯域の鳴り→色の開き量
        uColorExp: { value: this.colorExp },   // 色が開き始める曲線
        uBandGlow: { value: this.bandGlow },   // 担当帯域が鳴ると足す発光
        uClimax: { value: 0 },                 // 最高潮の虹化度 0..1（全色レインボーへ）
      },
      vertexShader: /* glsl */`
        attribute float aSize;
        attribute float aLum;   // 個体固有の明るさ（半径と独立）
        attribute float aEnv;   // 寿命エンベロープ 0..1（0=未誕生/消灯, 1=満開）
        attribute float aFlash; // M4 個体フラッシュ 0..1
        attribute float aDepth; // M5 深さ強度（z に応じた明るさ係数）
        attribute float aHue;     // 担当帯域＋音の基調色相（一生不変）
        attribute float aColorAmt; // 担当帯域の“いまの鳴り”（色/発光の開き）
        attribute float aRainbow;  // 最高潮の全色相位置（一生不変）
        uniform float uPixelRatio;
        uniform float uBreath;
        varying float vFade;
        varying float vLum;
        varying float vEnv;
        varying float vFlash;
        varying float vDepth;
        varying float vHue;     // 担当帯域の基調色相（青↔帯域色）
        varying float vColorAmt; // 帯域の鳴り 0..1（彩度/発光に使う）
        varying float vRainbow;  // 最高潮の全色相
        void main() {
          vec4 mv = modelViewMatrix * vec4(position, 1.0);
          gl_Position = projectionMatrix * mv;
          // 距離減衰込みの点サイズ。near クランプは緩めにして「大きく迫る」近接粒子を許す。
          float dist = max(-mv.z, 2.0);
          // サイズはエンベロープで 0 -> 満開（出現はだんだん大きく、消滅はだんだん小さく）
          // 280: 円形グローを広めに取り、これを“一番外側の光”にする（bloom 依存を減らす）。
          // 呼吸はサイズには控えめに効かせる（露骨にしない）。
          float sizeBreath = 0.6 + 0.4 * uBreath;
          gl_PointSize = aSize * aEnv * 280.0 * uPixelRatio / dist * sizeBreath;
          // 距離は明るさを“ほどほど”しか落とさない（夜空: 遠い星でも明るいものは明るい）。
          // floor を高めにして、遠くの光も energy(呼吸)で十分明るくなれる。
          vFade = clamp(6.0 / dist, 0.45, 1.15);
          vLum  = aLum; // 個体固有の明暗（半径と無関係）
          vEnv  = aEnv;
          vFlash = aFlash;
          vDepth = aDepth;
          // M6: 色は誕生時に CPU で確定済み（一生不変）。焼かれた色相と色強度を渡すだけ。
          vHue = aHue;
          vColorAmt = aColorAmt;
          vRainbow = aRainbow;
        }
      `,
      fragmentShader: /* glsl */`
        uniform float uSatBase;   // 帯域が静かな時の彩度
        uniform float uSatMax;    // 帯域が鳴る時の彩度
        uniform float uBrightness;
        uniform float uBreath;
        uniform float uFlashGain;
        uniform float uHueBase;   // 静かな時に寄る色（青）
        uniform float uColorGain; // 帯域の鳴り→色の開き
        uniform float uColorExp;  // 色が開く曲線
        uniform float uBandGlow;  // 帯域が鳴ると足す発光
        uniform float uClimax;    // 最高潮の虹化度 0..1
        varying float vFade;
        varying float vLum;
        varying float vEnv;
        varying float vFlash;
        varying float vDepth;
        varying float vHue;
        varying float vColorAmt;
        varying float vRainbow;
        // HSV->RGB（色相は循環: fract で巻き戻す）。
        vec3 hsv2rgb(vec3 c) {
          vec4 K = vec4(1.0, 2.0 / 3.0, 1.0 / 3.0, 3.0);
          vec3 p = abs(fract(c.xxx + K.xyz) * 6.0 - K.www);
          return c.z * mix(K.xxx, clamp(p - K.xxx, 0.0, 1.0), c.y);
        }
        void main() {
          // テクスチャ(正方形quad)に頼らず、中心からの半径で真円に整形する。
          // これで一番外側の発光まで必ず円形になる（明るい近接粒子でも四角が出ない）。
          vec2 uv = gl_PointCoord - 0.5;
          float r = length(uv) * 2.0;       // 0=中心, 1=円の縁
          if (r > 1.0) discard;             // 円の外は描かない
          float falloff = 1.0 - r;
          float halo = pow(falloff, 1.5);   // 柔らかい円形グロー（これが一番外側の光）
          float core = pow(falloff, 5.0);   // 明るい核（bloom に拾わせる）
          float shape = halo * 0.85 + core;
          // 明るさ = 全体の呼吸(energy) × 個体固有の明暗 × ほどほどの距離減衰。
          // 遠い星も「明るい個体」なら明るい。energy が上がれば呼吸で遠近問わず明るくなる。
          // 楽器ごとの色（ライブ）: 担当帯域の“いまの鳴り” vColorAmt で、青(uHueBase)↔基調色(vHue)へ開く。
          // 静か=全員が青に収束（世界観を保つ）／担当帯域が鳴る=その楽器の色へ・彩度と発光が上がる。
          float open = clamp(pow(vColorAmt, uColorExp) * uColorGain, 0.0, 1.0);
          float dh = vHue - uHueBase; dh -= floor(dh + 0.5); // 最短経路の色相差 [-0.5,0.5)
          float bandHue = fract(uHueBase + open * dh);
          // 最高潮(uClimax): 帯域色を無視して全色レインボー(vRainbow)へ寄せ、静かな粒子も彩る＝一番綺麗なカラフル。
          float hr = vRainbow - bandHue; hr -= floor(hr + 0.5);
          float hue = fract(bandHue + uClimax * hr);
          float openC = max(open, uClimax);          // 最高潮は全粒子を色づかせる
          float sat = mix(uSatBase, uSatMax, openC);
          vec3 base = hsv2rgb(vec3(hue, sat, 1.0));
          float glow = 1.0 + uBandGlow * max(vColorAmt, uClimax); // 鳴っている楽器/最高潮の粒子が光る
          vec3 col = base * uBrightness * uBreath * vLum * vFade * vDepth * (1.0 + vFlash * uFlashGain) * glow;
          gl_FragColor = vec4(col * shape, shape * vEnv);
        }
      `,
      transparent: true,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });

    this.points = new THREE.Points(geo, mat);
    this.object3d = this.points;

    this._v = [0, 0, 0]; // sampleVelocity の出力バッファ（毎フレーム使い回し）
  }

  // 個体を水槽内のランダムな位置・新しい寿命で（再）誕生させる。z 全域に撒くので近⇔遠が混ざる。
  _spawn(i) {
    const ix = i * 3;
    this.positions[ix]     = (Math.random() * 2 - 1) * this.bounds.x;
    this.positions[ix + 1] = (Math.random() * 2 - 1) * this.bounds.y;
    // 奥行き: energy が高いほど near(+z=カメラ側) に偏って生成（盛り上がりで手前が賑わう）。
    // pow の指数を energy で 1 未満にすると分布が +1 側（near）へ寄る。静寂では一様。
    if (Math.random() < this.nearLayerFrac) {
      // 近接レイヤー: 通常の手前境界より更にカメラ側へ。大きく迫る少数の粒子。
      this.positions[ix + 2] = this.bounds.z * (1 + Math.random() * this.nearLayerReach);
    } else {
      let u = Math.random();
      u = Math.pow(u, 1.0 - this.nearSpawnBias * Math.min(1, Math.max(0, this._energy)));
      this.positions[ix + 2] = (u * 2 - 1) * this.bounds.z;
    }
    this.life[i] = 0;
    this.lifespan[i] = THREE.MathUtils.lerp(this.lifeMin, this.lifeMax, Math.random());
    this.sizes[i] = THREE.MathUtils.lerp(this.sizeMin, this.sizeMax, Math.random());
    this._assignColor(i); // M6: この誕生時の和音(chroma)＋盛り上がり(energy)から一生分の色を授ける
  }

  // 基調色（誕生時に確定・一生不変）: 担当帯域(楽器)の基調色 + 音(note)による微ゆらぎ。
  // 実際の発色は update() が毎フレーム更新する colorAmt（担当帯域の鳴り）でシェーダ側が青↔基調色に開く。
  _assignColor(i) {
    const b = this.band[i];
    // 担当帯域の基調色: 低音→高音で 青(hueBase)→紫→赤→橙→黄 へ（緑を通らない“暖色経由”の長経路）。
    // 低音=青, 低中=紫, 中=マゼンタ/赤, 中高(ストリングス)=赤橙, 高=橙, 最上=黄/金。
    const frac = this.groups > 1 ? b / (this.groups - 1) : 0;
    const bandHue = this.hueBase + frac * this.bandHueSpread + this.hueRotate;
    const wob = (this.note[i] / 12 - 0.5) * this.pitchWobble; // 同じ楽器でも音で少し色をずらす（個体差）
    this.hue[i] = ((bandHue + wob) % 1 + 1) % 1;
    this.colorAmt[i] = 0; // 誕生時は静か（青）から。以後 update() が担当帯域の鳴りで開く。
  }

  // M4: クライマックスの拍で main から呼ぶ。点灯中の個体の一部がランダムに一瞬輝く（個の生命）。
  sparkle() {
    const n = Math.max(1, Math.floor(this.count * this.sparkleFrac));
    for (let k = 0; k < n; k++) {
      const i = (Math.random() * this.count) | 0;
      if (this.env[i] > 0.15) this.flash[i] = 1.0; // 見えている個体だけ閃かせる
    }
  }

  // M4: 心拍ごとに（field.heartTick）点灯中の個体の一部が弱く瞬く＝脈動の“見える”表現。揺らぎは間隔に出る。
  heartbeatSparkle() {
    const n = Math.max(1, Math.floor(this.count * this.heartSparkleFrac));
    for (let k = 0; k < n; k++) {
      const i = (Math.random() * this.count) | 0;
      if (this.env[i] > 0.15) this.flash[i] = Math.max(this.flash[i], this.heartSparkleStrength);
    }
  }

  // 毎フレーム: 場で移流する。dx/dt = v。浮力＋遅いノイズで常時動く（M1の肝）。
  // 境界テレポートは廃止し、寿命エンベロープでフェードイン/アウトして再誕生する。
  update(field, t, dt) {
    const p = this.positions;
    const f = this.fadeFrac;
    const step = dt * this.speed;
    const bx = this.bounds.x, by = this.bounds.y, bz = this.bounds.z;

    // M2: 場の光量（energy 由来の呼吸）と生 energy を受け取る。
    // 身体は場を sampleIntensity()/mod 越しに感じる（場エンジンと混ぜない）。
    const energy = field.mod.energy;
    this._energy = energy; // _spawn が生成深度のバイアスに使う
    // MEL 全帯域の充実度（低〜高が揃って鳴っているか）。_spawn の盛り上がり判定に使う。
    const mel = field.mod.mel;
    const melOn = field.mod.melOnset; // 帯域ごとのアタック（鳴った瞬間の弾け）
    let ms = 0; for (let k = 0; k < 8; k++) ms += mel[k];
    this._melFull = ms / 8;
    this.points.material.uniforms.uBreath.value = field.sampleIntensity();
    this.points.material.uniforms.uFlashGain.value = this.flashGain; // DEBUG-GUI で flashGain を変えても反映
    // M6 色は誕生時(_spawn)に確定するので、その時の和音(chroma)を控える。彩度だけ live でシェーダへ。
    this._chroma = field.sampleChroma();          // 平滑化 chroma[12]（_spawn が読む）
    const u = this.points.material.uniforms;
    u.uSatBase.value = this.satBase;              // DEBUG-GUI 反映
    u.uSatMax.value = this.satMax;
    u.uHueBase.value = this.hueBase;              // 楽器ごとの色（GUIでライブ調整）
    u.uColorGain.value = this.colorGain;
    u.uColorExp.value = this.colorExp;
    u.uBandGlow.value = this.bandGlow;
    // 最高潮の虹化度: energy を climaxLo..Hi で 0..1 に（smoothstep）。全色レインボーへ寄せる。
    let cl = (energy - this.climaxLo) / Math.max(1e-3, this.climaxHi - this.climaxLo);
    cl = cl < 0 ? 0 : cl > 1 ? 1 : cl; cl = cl * cl * (3 - 2 * cl);
    this._climax = cl;
    u.uClimax.value = cl;
    // 群れ度(アクティブマター): 盛り上がりでフォロワーが先導個体へ付き従う強さ。虹(climax)とは別の広い立ち上がり。
    let fl = (energy - this.flockLo) / Math.max(1e-3, this.flockHi - this.flockLo);
    fl = fl < 0 ? 0 : fl > 1 ? 1 : fl; this._flock = fl * fl * (3 - 2 * fl);
    // 先導個体の現在位置・進行方向をバッファへ（フォロワーが最寄りを探して追従する）。
    { const LI = this._leaderIdx;
      for (let k = 0; k < LI.length; k++) {
        const l3 = LI[k] * 3;
        this._Lx[k] = this.positions[l3]; this._Ly[k] = this.positions[l3 + 1]; this._Lz[k] = this.positions[l3 + 2];
        this._Lhx[k] = this.head[l3]; this._Lhy[k] = this.head[l3 + 1]; this._Lhz[k] = this.head[l3 + 2];
      } }
    if (field.heartTick) this.heartbeatSparkle(); // M4 鼓動: 心拍ごとに個体がポツポツ瞬く（脈動の“見える”表現）

    // 覚醒レベル: energy が高いほど多くの個体がしきい値を超えて点灯＝数が増える。
    const awake = this.awakeBase + this.awakeGain * energy;
    const m = this.revealMargin;
    // 個体の泳ぎの活発さ: 静かは calmFloor までしか泳がない（＝あまり動かない）→ 盛り上がりで活発に。
    const live = this.calmFloor + (1 - this.calmFloor) * energy * energy;

    for (let i = 0; i < this.count; i++) {
      const ix = i * 3;

      // 齢を進める。寿命を超えたら別の場所で再誕生（フェード済みなので瞬間移動は見えない）。
      this.life[i] += dt / this.lifespan[i];
      if (this.life[i] >= 1.0) this._spawn(i);

      // 環境(水)の流速。これは「場に流される」分（自走への摂動）。
      const v = field.sampleVelocity(p[ix], p[ix + 1], p[ix + 2], t, this._v);

      // 1) 進行方向(=加速度の向き)を毎フレーム少しずつ変える → 直進せず曲がる/らせんになる。
      let hx = this.head[ix], hy = this.head[ix + 1], hz = this.head[ix + 2];

      // (a) なめらかな回転: head を turn 軸まわりに回す（外積=進行方向に直交→向きだけ曲げる）。
      //     回転軸 turn 自体もゆっくり漂わせ、円のループに陥らず多様な3次元らせんにする。
      let tx = this.turn[ix], ty = this.turn[ix + 1], tz = this.turn[ix + 2];
      tx += (Math.random() * 2 - 1) * this.axisDrift * dt;
      ty += (Math.random() * 2 - 1) * this.axisDrift * dt;
      tz += (Math.random() * 2 - 1) * this.axisDrift * dt;
      const tn = Math.hypot(tx, ty, tz) || 1, srate = this.spiralRate / tn; // 軸の向きは漂い、回す速さは一定
      tx *= srate; ty *= srate; tz *= srate;
      this.turn[ix] = tx; this.turn[ix + 1] = ty; this.turn[ix + 2] = tz;
      hx += (ty * hz - tz * hy) * dt; hy += (tz * hx - tx * hz) * dt; hz += (tx * hy - ty * hx) * dt;

      // (b) 細かな気まぐれ＋縁の手前(edgeStart)より外でだけ内向きに戻す（中心へ寄り集まらない）。
      const es = this.edgeStart, einv = this.edgeGain / (1 - es);
      const ox = p[ix] / bx, oy = p[ix + 1] / by, oz = p[ix + 2] / bz;
      const wox = 0; // x は周期境界（下でラップ）→ 縁で戻さず左右に流れが抜ける
      const woy = oy > es ? oy - es : (oy < -es ? oy + es : 0);
      const woz = oz > es ? oz - es : (oz < -es ? oz + es : 0);
      hx += (Math.random() * 2 - 1) * this.wanderRate * dt - wox * einv;
      hy += (Math.random() * 2 - 1) * this.wanderRate * dt - woy * einv;
      hz += (Math.random() * 2 - 1) * this.wanderRate * dt - woz * einv;

      // (c) 追従(アクティブマター): フォロワーは最寄りの先導個体へ進行方向を寄せる。届く距離(followRadius)内だけ＝
      //     局所的。遠い粒子は個のまま → 全部が一斉に群れず、リーダーが通ると近くの粒子がどんどん加わり筋になる。
      let folW = 0, foldx = 0, foldy = 0, foldz = 0; // 追従: 局所重みと最寄りリーダー方向（velocityの引き寄せでも使う）
      if (this._flock > 1e-3 && !this.leader[i]) {
        const LI = this._leaderIdx;
        let bd = Infinity, bdx = 0, bdy = 0, bdz = 0, best = 0;
        for (let k = 0; k < LI.length; k++) {
          const dx = this._Lx[k] - p[ix], dy = this._Ly[k] - p[ix + 1], dz = this._Lz[k] - p[ix + 2];
          const d2 = dx * dx + dy * dy + dz * dz;
          if (d2 < bd) { bd = d2; best = k; bdx = dx; bdy = dy; bdz = dz; }
        }
        const dl = Math.sqrt(bd);
        const w = 1 - dl / this.followRadius;      // 局所性: 近いほど強く / 圏外(w<=0)は追従しない
        if (w > 0 && dl > 1e-4) {
          folW = w; foldx = bdx / dl; foldy = bdy / dl; foldz = bdz / dl; // リーダーへの単位方向（引き寄せ用）
          const am = this.alignMix;
          let dhx = (1 - am) * foldx + am * this._Lhx[best]; // 突進(位置へ) と 並走(向きへ) の混合
          let dhy = (1 - am) * foldy + am * this._Lhy[best];
          let dhz = (1 - am) * foldz + am * this._Lhz[best];
          const dn = Math.hypot(dhx, dhy, dhz) || 1e-3; dhx /= dn; dhy /= dn; dhz /= dn;
          let s = this.followGain * w * this._flock * (1 - this._climax) * dt; if (s > 1) s = 1; // 最高潮で局所追従はフェード
          hx += (dhx - hx) * s; hy += (dhy - hy) * s; hz += (dhz - hz) * s;
        }
      }

      const hn = Math.hypot(hx, hy, hz) || 1; hx /= hn; hy /= hn; hz /= hn;
      this.head[ix] = hx; this.head[ix + 1] = hy; this.head[ix + 2] = hz;

      // 担当帯域(楽器)の“いまの鳴り” act = 絶対レベル + 際立ち(全帯域平均_melFullとの差)。
      // 密なミックスでも「どの楽器が今いるか」のコントラストを出す。色/発光(colorAmt)と動き(drive)へ。
      const b = this.band[i] | 0;
      const mb = mel[b];
      const prom = mb - this._melFull; // 全帯域平均からの際立ち（+ = 今その帯域が前に出ている）
      const act = Math.max(0, Math.min(1, mb * this.bandLevel + prom * this.bandProm));
      // 色は act へ時定数で追従（動き drive は生の act のまま＝反応の良さは維持、色だけ落ち着かせる）。
      const ca = this.colorAmt[i];
      const tau = act > ca ? this.colorAttack : this.colorRelease;
      this.colorAmt[i] = ca + (act - ca) * (1 - Math.exp(-dt / Math.max(1e-3, tau)));

      // 2) 加速度: 曲の盛り上がりが進行方向(意志)への推進力に。動きを「担当帯域の鳴り」へ寄せる(bandMix)＝
      //    その楽器が鳴っている粒子だけ速くなる。さらに際立った帯域(=主旋律/前に出た楽器)を leadBoost で特に速く。
      //    静かなら推進力ゼロ→drag で漂いへ戻る（止まらない）。
      const lead = prom > 0 ? prom * this.leadBoost : 0;
      const drive = energy * (1 - this.bandMix) + act * this.bandMix + lead;
      const onb = melOn[b]; // 担当帯域のアタック＝その楽器が音を出した瞬間 → 鋭い推進力で「ピッと弾く」
      const lg = this.leader[i] ? this.leaderThrust : 1; // 先導個体は少し前へ出る
      const thrust = live * lg * this.swimSpeed * this.swim[i]
                   * (this.swimEnergyGain * drive + this.swimCurrentGain * field.mod.current + this.bandOnsetGain * onb);

      // 3) 空気抵抗(drag): 速度をドリフト目標へ引き戻す。通常はドリフト目標＝curl の漂い(envWeight·v)。
      //    加速度が無いとすぐ減速＝等速にならない。戻り先は 0 でなく漂いなので、止まらず漂い続ける。
      // 追従＝進行方向を寄せる(head) ＋ リーダーへ実際に引き寄せる加速(followPull)。後者が「見える動き」を作る。
      //   引き寄せは局所(folW)×群れ度(_flock)＝近い時だけ・盛り上がりで強く。硬い回転も一斉並進も課さない。
      const d = this.drag;
      const fp = this.followPull * folW * this._flock * (1 - this._climax); // 最高潮では局所追従→共有渦へ譲る
      this.vel[ix]     += (thrust * hx + fp * foldx + d * (this.envWeight * v[0] - this.vel[ix]))     * dt;
      this.vel[ix + 1] += (thrust * hy + fp * foldy + d * (this.envWeight * v[1] - this.vel[ix + 1])) * dt;
      this.vel[ix + 2] += (thrust * hz + fp * foldz + d * (this.envWeight * v[2] - this.vel[ix + 2])) * dt;

      // 4) 位置を更新（盛り上がりで加速→静かで減速、でも漂いは継続。等速にならない）。
      p[ix]     += this.vel[ix]     * step;
      p[ix + 1] += this.vel[ix + 1] * step;
      p[ix + 2] += this.vel[ix + 2] * step;

      // x方向は周期境界（トーラス）: 端を越えたら反対側へワープ＝左右に流れが途切れず抜ける。y/z は縁で戻す。
      if (p[ix] > bx) p[ix] -= 2 * bx;
      else if (p[ix] < -bx) p[ix] += 2 * bx;

      // M5: この粒子の深さ(z)に応じた強度場をサンプル（奥/-z=低音, 手前/+z=高音）。
      this.depth[i] = field.sampleDepth((p[ix + 2] / bz + 1) * 0.5);

      // M4 個体フラッシュの減衰（各自が一瞬輝いて消える）。
      if (this.flash[i] > 0) this.flash[i] *= Math.exp(-this.flashDecay * dt);

      // 明滅エンベロープ: 冒頭 f で 0->1、末尾 f で 1->0（smootherstep）。
      const L = this.life[i];
      let e = 1.0;
      if (L < f)            e = L / f;
      else if (L > 1.0 - f) e = (1.0 - L) / f;
      e = e * e * (3.0 - 2.0 * e); // smoothstep

      // 覚醒ゲート: awake が個体しきい値を超えると点灯（なめらかに）。数の増減はここ。
      let g = (awake - (this.thresh[i] - m)) / (2.0 * m);
      g = g < 0 ? 0 : (g > 1 ? 1 : g);
      g = g * g * (3.0 - 2.0 * g);

      this.env[i] = e * g; // 寿命フェード × 覚醒ゲート
    }
    this.geometry.attributes.position.needsUpdate = true;
    this.geometry.attributes.aEnv.needsUpdate = true;
    this.geometry.attributes.aSize.needsUpdate = true; // 再誕生でサイズが変わるため
    this.geometry.attributes.aFlash.needsUpdate = true; // M4 個体フラッシュ
    this.geometry.attributes.aDepth.needsUpdate = true; // M5 深さ強度
    this.geometry.attributes.aHue.needsUpdate = true;      // M6 再誕生で授かる色が変わるため
    this.geometry.attributes.aColorAmt.needsUpdate = true; // M6 同上（彩度用）
  }
}
