// main.js — ループ: 場 -> 身体 -> 描画。bloom（本物の発光）と音楽再生を束ねる。
//
// M1: 粒子は field の手続き的な流れで自前に動く（自前の生命）。
// M2: 音楽特徴 energy を audio の再生時刻に同期して field.mod へ流し込み、
//     場の光量（呼吸）として全体に効かせる。媒体は自前で動き、音楽は変調するだけ。

import * as THREE from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';

import { Field } from './field.js';
import { Lights } from './embodiments/lights.js';
import { LiveSource } from './live.js';
import { analyzeFile } from './analyze.js';
import GUI from 'lil-gui';

// ---- 調整パラメータ（見て決める対象） ----
// グロー輪は各粒子の円形 sprite が担う（全GPUで確実に真円）。bloom は粗いmipの
// 四角いハロを避けるため、ごく弱く高 threshold にして“空気感”だけ足す。
const BLOOM = { strength: 0.22, radius: 0.15, threshold: 0.8 }; // グロー量
const BG_COLOR = 0x000000;     // 深い水の闇（純黒。色管理で持ち上がらない）
const MANIFEST_URL = 'assets/songs/manifest.json'; // 収録曲リスト（各曲: 再生音源 + 事前解析JSON + 任意の見た目上書き）
// M4 拍フラッシュ: 常時はちかちかしてうるさい。「強度がめちゃ大きいときに、ときどき一瞬だけ」焚く＝
// もう明るくなれない極みで、せめて一瞬輝こうとする“生命の気持ち”の表現。
const FLASH = { minEnergy: 0.8, chance: 0.2 }; // この energy 以上の拍で / その確率で 個体フラッシュ（ときどき）

// 端末判定: タッチ（スマホ/タブレット）と Instagram/LINE 等のアプリ内ブラウザ(IAB)。CSS は .touch/.iab で分岐。
const isTouch = matchMedia('(pointer: coarse)').matches || 'ontouchstart' in window;
const isIAB = /Instagram|FBAN|FBAV|FB_IAB|Line/i.test(navigator.userAgent || '');
if (isTouch) document.documentElement.classList.add('touch');
if (isIAB) document.documentElement.classList.add('iab');

const canvas = document.getElementById('scene');
const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.setPixelRatio(Math.min(window.devicePixelRatio, isTouch ? 1.5 : 2)); // モバイルは解像度倍率を抑えて負荷減
renderer.setClearColor(BG_COLOR, 1);

const scene = new THREE.Scene();
scene.fog = new THREE.FogExp2(BG_COLOR, 0.012); // 奥ほど沈む水中感

const camera = new THREE.PerspectiveCamera(55, window.innerWidth / window.innerHeight, 0.1, 200);
camera.position.set(0, 0, 32); // 固定。奥行き z=±22 を見込む位置（近い粒子は大きく迫る）

// 場エンジン と 身体#1
const field = new Field();
const lights = new Lights(); // 粒子数はPCと同じ密度（モバイルは pixelRatio を下げて負荷を吸収）
scene.add(lights.object3d);

// ライブ解析源（マイク/タブ音声）。デモと同じ field.mod を満たす。GUIから補正を調整できるよう先に作る。
const live = new LiveSource();

// 解析用ログ記録: 毎フレームの field.mod（＝映像を駆動する統一値）と、ライブ時は生値も貯めて
// serve.mjs(/rec) に POST 保存 → 私が web/rec/*.json を読んでチューニング＆音質比較する。
const recBadge = document.getElementById('recbadge');
const rec = {
  recording: false, name: 'rec', hz: 30, maxMin: 10, // 30Hz、上限は分指定（GUIで変更可）
  _buf: [], _last: -1, _ctrl: null,
  setRecording(v) {
    this.recording = v;
    if (v) { this._buf = []; this._last = -1; console.log('REC ● 記録開始'); }
    else { console.log(`REC ■ 停止: ${this._buf.length} フレーム → 保存`); saveRec(); }
    recBadge.classList.toggle('on', v);
  },
};

// ポストプロセス: RenderPass -> UnrealBloomPass（水中の光は発光が命）
const composer = new EffectComposer(renderer);
composer.addPass(new RenderPass(scene, camera));
const bloom = new UnrealBloomPass(
  new THREE.Vector2(window.innerWidth, window.innerHeight),
  BLOOM.strength, BLOOM.radius, BLOOM.threshold);
composer.addPass(bloom);
composer.addPass(new OutputPass()); // トーンマップ＋sRGB変換を最後に一括（色管理を正す）

// ===== DEBUG: 調整UI（右側スライダー・その場反映・h で表示/非表示）。撤去はこのブロック＋上の `import GUI` 行を消すだけ =====
const gui = new GUI({ title: 'Lampyris つまみ（DEBUG）', width: 340 });
gui.domElement.style.setProperty('--name-width', '40%'); // ラベルに幅を取られすぎず、スライダー＆数値を見えるように
{
  // 報告/復帰用ボタン（パネル最上部）
  const tools = {
    '変更点をログ＆コピー': () => {
      const diffs = gui.controllersRecursive()
        .filter((c) => c.initialValue !== undefined && c.getValue() !== c.initialValue)
        .map((c) => `${c._name} (${c.property}): ${c.initialValue} → ${c.getValue()}`);
      const text = diffs.length ? diffs.join('\n') : '(変更なし)';
      console.log('=== Lampyris 変更点 ===\n' + text);
      if (navigator.clipboard) navigator.clipboard.writeText(text).then(
        () => console.log('↑ クリップボードにコピーしました（貼り付けて報告できます）'), () => {});
    },
    '初期値に戻す': () => gui.reset(),
  };
  gui.add(tools, '変更点をログ＆コピー');
  gui.add(tools, '初期値に戻す');

  // 各パネルの表示/非表示（メーター・時刻/シーク）。各フォルダはタイトルをクリックで最小化、h で全部まとめて非表示。
  const show = {
    メーター: true, '時刻・シーク': true,
    'つまみ自動かくし(右端で出現)': true,
    '全画面 (f / ESCで戻る)': () => toggleFullscreen(),
  };
  const fv = gui.addFolder('表示');
  fv.add(show, 'メーター').onChange((v) => metersEl.classList.toggle('hidden', !v));
  fv.add(show, '時刻・シーク').onChange((v) => {
    hud.classList.toggle('hidden', !v);
    seek.classList.toggle('hidden', !v);
  });
  fv.add(show, 'つまみ自動かくし(右端で出現)').onChange((v) => setAutoHide(v));
  fv.add(show, '全画面 (f / ESCで戻る)');
  fv.close();

  // つまみのオートかくし: 普段は消えていて、マウスを画面右端へ持っていく（or パネル上）と現れる。
  // ドラッグ中に消えないよう、離れてから少し待ってフェードアウト（世界観を壊さない）。
  const root = gui.domElement;
  root.style.transition = 'opacity 0.45s ease';
  let overGui = false, hideTimer = 0, autoHide = true;
  const reveal = () => { clearTimeout(hideTimer); root.style.opacity = '1'; root.style.pointerEvents = 'auto'; };
  const hideNow = () => { if (autoHide) { root.style.opacity = '0'; root.style.pointerEvents = 'none'; } };
  const scheduleHide = () => { clearTimeout(hideTimer); hideTimer = setTimeout(hideNow, 700); };
  root.addEventListener('mouseenter', () => { overGui = true; reveal(); });
  root.addEventListener('mouseleave', () => { overGui = false; scheduleHide(); });
  window.addEventListener('mousemove', (e) => {
    if (!autoHide) return;
    if (e.clientX > window.innerWidth - 48) reveal();   // 右端のホットゾーンで出現
    else if (!overGui) scheduleHide();
  });
  function setAutoHide(v) { autoHide = v; if (v) hideNow(); else reveal(); }
  setAutoHide(false); // 完成UI: オートかくしの opacity 干渉を止め、下の gui.hide() で丸ごと隠す（h で復帰）

  const f1 = gui.addFolder('運動（個体の泳ぎ）');
  f1.add(lights, 'speed', 0, 1.5, 0.01).name('速度の絶対値');
  f1.add(lights, 'swimSpeed', 0, 6, 0.05).name('推進力(加速度)');
  f1.add(lights, 'swimEnergyGain', 0, 6, 0.05).name('盛り上がり→加速');
  f1.add(lights, 'swimCurrentGain', 0, 4, 0.05).name('アタック→加速');
  f1.add(lights, 'drag', 0.2, 8, 0.05).name('空気抵抗(減速)');
  f1.add(lights, 'spiralRate', 0, 4, 0.05).name('曲がり/らせん');
  f1.add(lights, 'axisDrift', 0, 3, 0.05).name('らせん軸の漂い');
  f1.add(lights, 'wanderRate', 0, 3, 0.05).name('気まぐれ');
  f1.add(lights, 'envWeight', 0, 2, 0.05).name('水に流される');

  const f2 = gui.addFolder('鼓動');
  f2.add(field, 'beatsPerHeart', 1, 16, 0.5).name('遅さ(拍/鼓動)');
  f2.add(field, 'heartWobble', 0, 1, 0.02).name('ゆらぎ幅');
  f2.add(field, 'heartWobbleSpeed', 0.02, 0.6, 0.01).name('ゆらぎ速さ');
  f2.add(lights, 'heartSparkleFrac', 0, 0.6, 0.01).name('瞬く個体数');
  f2.add(lights, 'heartSparkleStrength', 0, 2, 0.02).name('瞬きの強さ');
  f2.add(lights, 'flashDecay', 1, 20, 0.5).name('一瞬さ(減衰)');

  const f3 = gui.addFolder('個体フラッシュ（盛り上がり）');
  f3.add(FLASH, 'minEnergy', 0, 1, 0.01).name('発火する盛り上がり');
  f3.add(FLASH, 'chance', 0, 1, 0.02).name('発火確率');
  f3.add(lights, 'sparkleFrac', 0, 0.3, 0.01).name('閃く個体数');
  f3.add(lights, 'flashGain', 0, 3, 0.05).name('明るさ');

  const f4 = gui.addFolder('呼吸 / 光量');
  f4.add(field, 'intensityBase', 0, 2, 0.05).name('静寂の光量');
  f4.add(field, 'intensityGain', 0, 4, 0.05).name('energyで明るく');
  f4.add(field, 'breathExp', 0.5, 3, 0.05).name('抑揚の指数');
  f4.add(field, 'beatsPerBreath', 2, 16, 0.5).name('呼吸の遅さ');
  f4.add(field, 'pulseAmpGain', 0, 1.5, 0.02).name('呼吸の深さ');

  const f5 = gui.addFolder('場 / 流れ・見た目');
  f5.add(field, 'curlGain', 0, 4, 0.05).name('音で渦増し');
  f5.add(field, 'flowEnergyGain', 0, 6, 0.05).name('流速の抑揚');
  f5.add(bloom, 'strength', 0, 1, 0.01).name('bloom強さ');
  f5.add(bloom, 'radius', 0, 1, 0.01).name('bloom半径');
  f5.add(bloom, 'threshold', 0, 1, 0.01).name('bloom閾値');

  const f6 = gui.addFolder('空間構造（深さ・M5）');
  f6.add(field, 'depthContrast', 0, 1, 0.05).name('深さ相対化');
  f6.add(field, 'depthBase', 0, 1.5, 0.02).name('最低光量');
  f6.add(field, 'depthGain', 0, 3, 0.05).name('帯域で明るく');
  f6.add(field, 'depthSharp', 0.3, 3, 0.05).name('コントラスト指数');
  f6.add(lights, 'nearLayerFrac', 0, 0.4, 0.01).name('手前に迫る粒子の割合');
  f6.add(lights, 'nearLayerReach', 0, 0.45, 0.01).name('手前へ迫る距離');

  const f7 = gui.addFolder('色（基本）');
  f7.add(lights, 'satMax', 0, 1, 0.02).name('鳴る時の彩度');
  f7.add(lights, 'satBase', 0, 1, 0.02).name('静かな彩度');
  f7.add(lights, 'hueBase', 0, 1, 0.01).name('基準色(青)');
  f7.add(lights, 'hueRotate', 0, 1, 0.01).name('パレット回転');
  f7.add(lights, 'colorAttack', 0.02, 0.6, 0.01).name('色が開く速さ(小=速)');
  f7.add(lights, 'colorRelease', 0.05, 1.0, 0.01).name('色が閉じる速さ(大=余韻)');

  const fB = gui.addFolder('楽器ごとの反応（帯域）');
  fB.add(lights, 'bandMix', 0, 1, 0.05).name('楽器で動く度合い');
  fB.add(lights, 'bandLevel', 0, 1, 0.05).name('鳴り→反応(レベル)');
  fB.add(lights, 'bandProm', 0, 6, 0.1).name('際立ち→反応(相対)');
  fB.add(lights, 'leadBoost', 0, 2, 0.05).name('主旋律を速く');
  fB.add(lights, 'bandOnsetGain', 0, 8, 0.1).name('アタックで弾く');
  fB.add(lights, 'bandGlow', 0, 2, 0.05).name('鳴ったら光る');
  fB.add(lights, 'colorGain', 0, 4, 0.05).name('色の開き量');
  fB.add(lights, 'colorExp', 0.2, 3, 0.05).name('色の開く曲線');
  fB.add(lights, 'bandHueSpread', 0, 1, 0.02).name('楽器ごとの色幅※新粒子から');
  fB.add(lights, 'pitchWobble', 0, 0.2, 0.005).name('音程で色ゆらす※新粒子から');
  fB.add(lights, 'climaxLo', 0, 1, 0.01).name('最高潮の虹 開始');
  fB.add(lights, 'climaxHi', 0, 1, 0.01).name('最高潮の虹 全開');
  fB.add(lights, 'followGain', 0, 8, 0.1).name('群れ 追従の強さ(向き)');
  fB.add(lights, 'followPull', 0, 15, 0.5).name('群れ 引き寄せ(近づく)');
  fB.add(lights, 'followRadius', 2, 20, 0.5).name('群れ 追従が届く距離');
  fB.add(lights, 'alignMix', 0, 1, 0.05).name('群れ 突進⇔並走');
  fB.add(lights, 'leaderThrust', 1, 3, 0.05).name('群れ リーダーの速さ');
  fB.add(lights, 'flockLo', 0, 1, 0.01).name('群れ 立ち上がり開始');
  fB.add(lights, 'flockHi', 0, 1, 0.01).name('群れ 全開');
  // 3D水流（場のcurl。奥行きで流れが違う立体的な水流。盛り上がりで大きく、静かはほぼ止まる）
  fB.add(field, 'noiseScale', 0.02, 0.25, 0.005).name('流れ 渦の大きさ(小=大渦少数)');
  fB.add(field, 'curlTexture', 0, 1.2, 0.02).name('流れ 水流の強さ');
  fB.add(field, 'flowFloor', 0, 1, 0.02).name('流れ 静かな時の下限');
  fB.add(field, 'timeScale', 0, 0.5, 0.01).name('流れ 変化の速さ');
  fB.add(lights, 'calmFloor', 0, 1, 0.02).name('静かな時の個体の動き');

  const f8 = gui.addFolder('ライブ補正（マイク/タブ）');
  f8.add(live, 'inGain', 0.1, 8, 0.05).name('入力ゲイン');
  // 明るさ（energy）: 立ち上がり速度の上限と保持で、急な明滅を抑え盛り上がりを持続させる
  f8.add(live, 'riseMax', 0.3, 4, 0.1).name('明るくなる速さ上限');
  f8.add(live, 'fallMax', 0.2, 3, 0.1).name('暗くなる速さ');
  f8.add(live, 'thickMix', 0, 1, 0.05).name('厚み⇔音量(明るさ源)');
  f8.add(live, 'highTilt', 0, 1, 0.05).name('高音の効き(明るさ)');
  f8.add(live, 'silenceGate', 0, 0.2, 0.005).name('無音の暗さ閾値');
  f8.add(live, 'energyExp', 0.4, 2.5, 0.05).name('盛り上がり強調');
  // 深さ（mel）
  f8.add(live, 'melExp', 0.4, 2.5, 0.05).name('深さ強調');
  f8.add(live.tune, 'release', 0.05, 0.6, 0.01).name('深さのなめらかさ');

  const f9 = gui.addFolder('記録（解析用ログ → 送信）');
  f9.add(rec, 'name').name('ファイル名');
  f9.add(rec, 'maxMin', 1, 15, 1).name('上限（分）');
  rec._ctrl = f9.add(rec, 'recording').name('記録する（ON/OFF）').onChange((v) => rec.setRecording(v));
  f9.add({ save: () => saveRec() }, 'save').name('いま手動で保存');

  f1.open(); f2.open(); f3.close(); f4.close(); f5.close(); f6.open(); f7.open(); fB.open(); f8.open(); f9.open();
  console.log('Lampyris 既定値スナップショット（変更前の記録・報告/復元用）:', gui.save());
  gui.hide(); // 完成UI: つまみは既定で非表示。h キーで復帰（チューニング用にコードは残す）
}
// ===== /DEBUG =====

// ---- 開始（自動再生制限のためクリックで開始）。デモ=収録曲、ライブ=生の音を解析 ----
// source は field.mod の供給元の切り替え: 'demo'（JSON同期）/ 'live'（LiveSource 解析）。
const audio = new Audio(); // src は曲選択時に差し替える（manifest 駆動）
audio.loop = true;
let source = 'demo';

const overlay = document.getElementById('overlay');
const overlayHint = overlay.querySelector('.hint');
let started = false;

// イントロ（最初の一枚）→ モード選択画面へ。クリック（どこでも）or「はじめる」で進む。
const intro = document.getElementById('intro');
function enterModeScreen() { intro.classList.add('hidden'); overlay.classList.remove('hidden'); }
intro.addEventListener('click', enterModeScreen);

async function startMode(mode) {
  if (started) return;
  try {
    if (mode === 'mic') {
      overlayHint.textContent = 'マイクの使用を許可してください…';
      await live.startMic();
      source = 'live';
    } else if (mode === 'tab') {
      overlayHint.textContent = '共有するタブを選び「タブの音声を共有」をONに…';
      await live.startTab();
      source = 'live';
    }
    started = true;
    overlay.classList.add('hidden');
    if (source === 'live') seek.classList.add('hidden'); // シークは収録曲専用なのでライブでは隠す
    enterPlayback(live.label, true);
  } catch (e) {
    console.warn('start failed:', e);
    overlayHint.textContent =
      e && e.message === 'no-audio'
        ? '「タブの音声を共有」がOFFでした。もう一度お試しください。'
        : 'できませんでした（許可されなかったか未対応）。別のモードもお試しください。';
  }
}

// ライブ系ボタン（マイク/タブ）のみここで束ねる。曲ボタンは manifest から動的生成し個別に束ねる。
overlay.querySelectorAll('.mode[data-mode]').forEach((btn) => {
  btn.addEventListener('click', () => startMode(btn.dataset.mode));
});
// スペース = 未開始なら先頭の収録曲をすぐ開始 / 再生中(デモ)は再生⇔停止トグル
window.addEventListener('keydown', (e) => {
  if (e.code !== 'Space') return;
  if (e.target && /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName)) return; // フォーム操作は邪魔しない
  e.preventDefault();
  if (!intro.classList.contains('hidden')) { enterModeScreen(); return; } // イントロ中はまずモード選択へ
  if (!started) { if (songs.length) startSong(songs[0]); }
  else togglePlay();
});

// ---- 収録曲（manifest 駆動）。旧: SONG_URL/FEATURES_URL の1曲ハードコード → 曲リストから選んで読む ----
let feat = null;         // 現在の曲の特徴（syncMusicToField / fireBeats が参照）
let currentSong = null;  // 現在の曲の manifest エントリ
let songs = [];          // manifest の曲リスト

// 曲ごとの見た目上書き: manifest の look = { "名前空間.プロパティ": 数値 } を該当ノブへ焼く。
// 例 { "bloom.strength": 0.3, "field.depthContrast": 0.7 }。無い曲は現行既定のまま。
const LOOK_NS = { field, lights, bloom, flash: FLASH };
function applyLook(look) {
  if (!look) return;
  for (const [key, val] of Object.entries(look)) {
    const dot = key.indexOf('.');
    if (dot < 0 || typeof val !== 'number') continue;
    const ns = LOOK_NS[key.slice(0, dot)], prop = key.slice(dot + 1);
    if (ns && prop in ns) ns[prop] = val;
  }
  if (typeof gui !== 'undefined') gui.controllersRecursive().forEach((c) => c.updateDisplay()); // GUI表示を同期（DEBUG時）
}

// 選ばれた曲を再生（デモ再生の本体）: 特徴JSONを読み、見た目を曲に合わせ、音源を差し替えて再生。
async function startSong(song) {
  if (started) return;
  currentSong = song;
  source = 'demo';
  feat = null;
  try {
    const j = await (await fetch(song.features)).json();
    feat = j;
    console.log(`features: ${j.energy.length} frames @ ${j.fps}fps, ${j.duration.toFixed(1)}s — ${song.title}`);
  } catch (e) { console.warn('features load failed:', e); }
  applyLook(song.look);
  beatPtr = 0; beatPrevFi = -1;    // 拍ポインタを新曲用にリセット
  audio.src = song.audio;
  audio.currentTime = 0;
  try { await audio.play(); } catch (e) { console.warn('audio play blocked:', e); }
  started = true;
  overlay.classList.add('hidden');
  enterPlayback(song.title);
}

// manifest を読み、スタート画面（.modes 内 #songlist）に曲ボタンを生成。
const songListEl = document.getElementById('songlist');
fetch(MANIFEST_URL)
  .then((r) => r.json())
  .then((list) => {
    songs = Array.isArray(list) ? list : [];
    for (const song of songs) {
      const btn = document.createElement('button');
      btn.className = 'mode';
      btn.textContent = `▶ ${song.title}`;
      btn.addEventListener('click', () => startSong(song));
      songListEl.appendChild(btn);
    }
    if (!songs.length) console.warn('manifest に曲がありません:', MANIFEST_URL);
  })
  .catch((e) => console.warn('manifest load failed:', e));

// ---- アップロード曲（本命）: ブラウザ内で曲全体を先読み解析 → 収録曲と同じ再生パスに流す ----
// live.js(実時間)ではなく analyze.js(オフライン)を使う理由: 全曲正規化で盛り上がりが 1 に届き、
// 拍を先読みできる = 収録曲と同じ完成度。mp3/wav/m4a… は decodeAudioData がネイティブにデコード。
const uploadInput = document.getElementById('uploadfile');
const dropPanel = document.getElementById('droppanel');
const dropZone = document.getElementById('dpzone');
function openDropPanel() { dropPanel.classList.remove('hidden'); }
function closeDropPanel() { dropPanel.classList.add('hidden'); dropZone.classList.remove('over'); }

uploadInput.addEventListener('change', () => {
  const f = uploadInput.files && uploadInput.files[0];
  uploadInput.value = ''; // 同じファイルを選び直しても change が発火するように
  if (f) { closeDropPanel(); startUpload(f); }
});
// アップロードは「モード選択 → ドロップ小窓」で、落とし先を明示する。
document.getElementById('uploadmode').addEventListener('click', openDropPanel);
document.getElementById('dpback').addEventListener('click', closeDropPanel);
document.getElementById('dpbrowse').addEventListener('click', () => uploadInput.click()); // エクスプローラを開く
// 小窓のドロップゾーン: ハイライトのみ（実アップロードは window の drop ハンドラが処理）
dropZone.addEventListener('dragenter', (e) => { e.preventDefault(); dropZone.classList.add('over'); });
dropZone.addEventListener('dragover', (e) => { e.preventDefault(); dropZone.classList.add('over'); });
dropZone.addEventListener('dragleave', () => dropZone.classList.remove('over'));
if (isTouch) dropZone.addEventListener('click', () => uploadInput.click()); // タッチは D&D 不可 → ゾーンをタップでファイル選択
// 誤爆対策: 小窓の暗い背景をクリックしたらすぐ閉じる（Esc でも閉じる → キーボード側で処理）
dropPanel.addEventListener('click', (e) => { if (e.target === dropPanel) closeDropPanel(); });

async function startUpload(file) {
  if (started) return;
  source = 'demo';
  currentSong = { title: file.name };
  feat = null;
  beatPtr = 0; beatPrevFi = -1;    // 拍ポインタをリセット（映像は解析後に途中参加＝シーク扱いで誤爆しない）
  // ★ 先に再生を始める: 解析は数秒かかり、その await の後だと自動再生ポリシーで play() が
  //    ブロックされて「音が出ない」。ファイル選択ジェスチャが有効なうちに（最初の await より前に）
  //    play() を呼ぶ。音は解析中もそのまま流れ、解析完了で映像がフェードインして重なる。
  const url = URL.createObjectURL(file);
  audio.src = url;
  try { await audio.play(); } catch (e) { console.warn('audio play blocked:', e); }
  overlayHint.textContent = '解析中… 0%（曲は先に再生されます）';
  try {
    feat = await analyzeFile(file, (p) => {
      overlayHint.textContent = `解析中… ${Math.round(p * 100)}%（曲全体を先読みしています）`;
    });
    console.log(`uploaded features: ${feat.energy.length} frames @ ${feat.fps}fps, ${feat.duration.toFixed(1)}s, ~${Math.round(feat.tempo_bpm)}BPM, ${feat.beat_frames.length} beats — ${file.name}`);
  } catch (e) {
    console.warn('analyze failed:', e);
    audio.pause();
    overlayHint.textContent = 'この曲は解析できませんでした（対応形式か確認してください）。';
    feat = null;
    return; // started は倒したまま = 別の曲/モードを選び直せる
  }
  rememberUpload(file.name, url, feat); // 解析済み = タイトル画面から再解析なしで即戻れるよう記憶
  applyLook(null);                 // 既定（Limitless 調整値）のまま。必要なら GUI で手動調整
  started = true;
  overlay.classList.add('hidden'); // 映像がここから曲に重なる（音は途切れず継続）
  enterPlayback(file.name);
}

// ---- アップした曲を（セッション中）記憶して、タイトル画面のアップロードの下にボタンで残す ----
// 解析は重いので feat と objectURL をメモリに保持し、再選択は「再解析なし」で即再生する。
const uploads = [];
const uploadListEl = document.getElementById('uploadlist');
function rememberUpload(title, url, featData) {
  const existing = uploads.find((u) => u.title === title);
  if (existing) { existing.url = url; existing.feat = featData; return; } // 同名は更新のみ（ボタン重複を避ける）
  const entry = { title, url, feat: featData };
  uploads.push(entry);
  const btn = document.createElement('button');
  btn.className = 'mode subitem'; // アップロードの下に固定幅で並ぶ（長い名は…省略）
  btn.title = title;              // ホバーで全タイトルを表示
  btn.textContent = `▶ ${title}`;
  btn.addEventListener('click', () => replayUpload(entry));
  uploadListEl.appendChild(btn);
}
// 記憶済みアップロード曲を即再生（解析済みの feat / objectURL を使うので待ち時間なし）。
function replayUpload(entry) {
  if (started) return;
  source = 'demo';
  currentSong = { title: entry.title };
  feat = entry.feat;
  beatPtr = 0; beatPrevFi = -1;
  applyLook(null);
  audio.src = entry.url;
  audio.currentTime = 0;
  audio.play().catch((e) => console.warn('audio play blocked:', e)); // ボタン押下=ジェスチャ有効
  started = true;
  overlay.classList.add('hidden');
  enterPlayback(entry.title);
}

// 現在の再生時刻に対応する特徴フレームを field.mod へ。
// 再生中でも一時停止中でも currentTime を見るので、スライダーで止めたまま各所を確認できる。
function syncMusicToField(dt) {
  if (source === 'live') {           // ライブ: 生スペクトルから毎フレーム算出して同じ field.mod へ
    live.update(dt);
    field.mod.tempo = live.tempo;
    field.mod.energy = live.energy;
    field.mod.current = live.current;
    field.mod.brightness = live.brightness;
    for (let k = 0; k < 12; k++) field.mod.chroma[k] = live.chroma[k];
    for (let k = 0; k < 8; k++) field.mod.mel[k] = live.mel[k];
    for (let k = 0; k < 8; k++) field.mod.melOnset[k] = live.melOnset[k]; // ライブでも帯域アタック（立ち上がり）を算出

    return;
  }
  if (!feat) {
    // 曲が無い画面（イントロ/モード選択、解析中）でも静かに呼吸する程度に動かす（無音で固まらせない）。
    const breath = 0.5 + 0.5 * Math.sin(t * 0.45);                    // ゆっくりした呼吸
    field.mod.tempo = 50;                                             // 遅い呼吸/心拍
    field.mod.energy = 0.15 + 0.11 * breath;                         // 低めの energy でふわっと明滅＆泳ぎ（やや動く）
    field.mod.brightness = 0.5;
    field.mod.current += (0.22 - field.mod.current) * Math.min(1, dt * 0.8); // ゆるい水流へ寄せる（少し強め）
    for (let k = 0; k < 8; k++) { field.mod.mel[k] = 0; field.mod.melOnset[k] = 0; } // 色は静か（青）に
    return;
  }
  field.mod.tempo = feat.tempo_bpm; // 呼吸をテンポ同期させる
  const fi = Math.min(feat.energy.length - 1, Math.max(0, Math.floor(audio.currentTime * feat.fps)));
  field.mod.energy = feat.energy[fi];         // 盛り上がり（停止中もこの値を保持）
  field.mod.brightness = feat.brightness[fi]; // 流れの方向（音色）に使う
  for (let k = 0; k < 12; k++) field.mod.chroma[k] = feat.chroma[k][fi]; // 色相（停止中も保持）
  if (feat.mel_field) for (let k = 0; k < 8; k++) field.mod.mel[k] = feat.mel_field[k][fi]; // M5 深さ強度場（保持）
  // 停止中: energy・色・深さは“今の盛り上がり”のまま保持し、アタック(melOnset)と流れ(current)だけ
  //   穏やかに沈める → 粒子はその高まりの状態のまま、少しふわふわ呼吸して漂う（固まらない）。
  if (started && audio.paused && !scrubbing) {
    field.mod.current += (0.12 - field.mod.current) * Math.min(1, dt * 1.5);
    for (let k = 0; k < 8; k++) field.mod.melOnset[k] += (0 - field.mod.melOnset[k]) * Math.min(1, dt * 3);
  } else {
    field.mod.current = feat.current[fi];     // M3: 流れの速さ
    // 帯域ごとのアタック（無い古いJSONなら0）。身体が「その楽器が鳴った瞬間の弾け」に使う。
    if (feat.mel_onset) for (let k = 0; k < 8; k++) field.mod.melOnset[k] = feat.mel_onset[k][fi];
    else for (let k = 0; k < 8; k++) field.mod.melOnset[k] = 0;
  }
}

// M4 拍フラッシュ: 再生フレームが拍(beat_frames)を跨いだ瞬間に field へフラッシュを焚く。
// シーク（巻き戻し/大ジャンプ）時はポインタを貼り直すだけで焚かない（誤爆防止）。
let beatPtr = 0, beatPrevFi = -1;
function fireBeats() {
  if (source === 'live') {   // ライブ: beat_frames が無いので流束の立ち上がり＋盛り上がりで焚く
    if (live.beatNow() && field.mod.energy >= FLASH.minEnergy && Math.random() < FLASH.chance) lights.sparkle();
    return;
  }
  if (!feat || !feat.beat_frames) return;
  const bf = feat.beat_frames;
  const fi = Math.min(feat.energy.length - 1, Math.max(0, Math.floor(audio.currentTime * feat.fps)));
  if (fi < beatPrevFi || fi - beatPrevFi > 20) {        // シーク: 焚かずにポインタ同期
    beatPtr = 0; while (beatPtr < bf.length && bf[beatPtr] <= fi) beatPtr++;
  } else {                                               // 通常再生: 跨いだ拍を、盛り上がりのときだけ「ときどき」焚く
    while (beatPtr < bf.length && bf[beatPtr] <= fi) {
      if (field.mod.energy >= FLASH.minEnergy && Math.random() < FLASH.chance) lights.sparkle();
      beatPtr++;
    }
  }
  beatPrevFi = fi;
}

// ---- 解析用ログ: 毎フレームの統一値（＋ライブは生値）を貯め、停止時に serve.mjs へ POST ----
function recordFrame(t) {
  if (!rec.recording) return;
  if (t - rec._last < 1 / rec.hz) return;   // hz に間引き
  rec._last = t;
  const m = field.mod;
  const f = {
    t: +t.toFixed(2),
    e: +m.energy.toFixed(4), c: +m.current.toFixed(4), b: +m.brightness.toFixed(4),
    mel: Array.from(m.mel, (x) => +x.toFixed(3)),
    chr: Array.from(m.chroma, (x) => +x.toFixed(3)),
  };
  if (source === 'live') { // 生値も（音質＝レベル/周波数特性/ダイナミクスの比較用）
    f.rms = +live.rawRms.toFixed(5);
    f.cen = +live.rawCentroid.toFixed(5);
    f.flux = +live.rawFlux.toFixed(5);
    f.rmel = Array.from(live.rawMel, (x) => +x.toFixed(3));
  }
  rec._buf.push(f);
  recBadge.textContent = `● REC  ${rec._buf.length}f  ${t.toFixed(0)}s`; // 増えていくのが見える＝記録できている証拠
  if (rec._buf.length >= rec.maxMin * 60 * rec.hz) { rec.setRecording(false); rec._ctrl?.updateDisplay(); } // 上限で自動停止＆保存
}

async function saveRec() {
  const meta = {
    source, label: source === 'live' ? live.label : 'demo',
    sr: live.sr || null, hz: rec.hz, n: rec._buf.length,
    tune: source === 'live'
      ? { inGain: live.inGain, energyExp: live.energyExp, melExp: live.melExp, ...live.tune }
      : null,
    frames: rec._buf,
  };
  try {
    const r = await fetch('/rec?name=' + encodeURIComponent(rec.name), { method: 'POST', body: JSON.stringify(meta) });
    console.log('保存しました:', await r.json());
  } catch (e) { console.warn('保存失敗:', e); }
}

// ---- デバッグ用シークスライダー（曲のいろんな場所をすぐ確認） ----
const seek = document.getElementById('seek');
let scrubbing = false;
function seekDuration() { return (feat && feat.duration) || audio.duration || 0; }
seek.addEventListener('input', () => {   // ドラッグ中: その時刻へ即移動（停止中でも energy が反映される）
  scrubbing = true;
  const d = seekDuration();
  if (d) audio.currentTime = Math.min(d - 0.05, parseFloat(seek.value));
});
seek.addEventListener('change', () => { scrubbing = false; });
seek.addEventListener('pointerup', () => { scrubbing = false; });

// ---- 再生コントロール（トランスポート）: 再生/停止・シーク・別の曲・タイトルへ。自動フェード ----
const transport = document.getElementById('transport');
const playBtn = document.getElementById('playpause');
const tseek = document.getElementById('tseek');
const tcur = document.getElementById('tcur');
const tdur = document.getElementById('tdur');
const nowPlaying = document.getElementById('nowplaying');
const kbdHint = document.getElementById('kbdhint');
const dropHint = document.getElementById('drophint');
let tHideTimer = 0, kbdHintTimer = 0;

function revealTransport() {  // マウス移動/タップで出し、少し経つと沈む（世界観を壊さない）
  if (transport.classList.contains('hidden')) return;
  clearTimeout(tHideTimer);
  transport.classList.remove('dim');
  tHideTimer = setTimeout(() => transport.classList.add('dim'), isTouch ? 3800 : 2600);
}
// アイコンは CSS 描画（::before）。再生中クラスで 三角⇄二本線 を切替（字形依存/絵文字化を回避）
function updatePlayIcon() { playBtn.classList.toggle('is-playing', !audio.paused); }
function togglePlay() {
  if (!started || source === 'live') return;
  if (audio.paused) audio.play().catch(() => {}); else audio.pause();
}
// 再生開始の共通処理: 曲名表示・トランスポート出現・（初回だけ）ショートカット案内
function enterPlayback(title, isLive = false) {
  nowPlaying.textContent = title || '';
  nowPlaying.classList.add('show');
  transport.classList.toggle('live', isLive);
  transport.classList.remove('hidden');
  updatePlayIcon();
  revealTransport();
  // 再生開始のたびにショートカット案内を上部に表示（タイトルに戻って別の曲へ入り直しても毎回）
  kbdHint.classList.add('show');
  clearTimeout(kbdHintTimer);
  kbdHintTimer = setTimeout(() => kbdHint.classList.remove('show'), 4500);
}
// タイトルへ戻る: 音を止めて状態リセット → 起動画面で別の曲を選ぶ/アップロードできる
function backToTitle() {
  if (!started) return;
  if (source === 'live') live.stop();
  audio.pause();
  started = false; source = 'demo'; feat = null; currentSong = null;
  nowPlaying.classList.remove('show');
  transport.classList.add('hidden');
  overlayHint.textContent = 'モードを選んでください';
  overlay.classList.remove('hidden');
  seek.classList.remove('hidden'); // ライブで隠していた場合に備え戻す
}
audio.addEventListener('play', updatePlayIcon);
audio.addEventListener('pause', updatePlayIcon);
playBtn.addEventListener('click', togglePlay);
// ⌂ タイトルへ: 誤タップで急に戻らないよう、一度たずねてから戻る
const confirmBack = document.getElementById('confirmback');
function askBackToTitle() { if (started) confirmBack.classList.remove('hidden'); }
document.getElementById('thome').addEventListener('click', askBackToTitle);
document.getElementById('cbyes').addEventListener('click', () => { confirmBack.classList.add('hidden'); backToTitle(); });
document.getElementById('cbno').addEventListener('click', () => confirmBack.classList.add('hidden'));
confirmBack.addEventListener('click', (e) => { if (e.target === confirmBack) confirmBack.classList.add('hidden'); });
transport.addEventListener('mouseenter', () => { clearTimeout(tHideTimer); transport.classList.remove('dim'); });
transport.addEventListener('mouseleave', revealTransport);
// 画面下部のホットゾーン: バーの位置〜その下にカーソルが入ったら出し、居る間は出しっぱなし（ゾーン外へ出ると沈む）。
const TRANSPORT_HOTZONE = 170; // 画面下端からこの高さ(px)以内が反応領域（PCのみ）
if (!isTouch) window.addEventListener('mousemove', (e) => {
  if (!started) return;
  if (e.clientY > window.innerHeight - TRANSPORT_HOTZONE) {
    clearTimeout(tHideTimer);                 // ゾーン内: 出したまま（沈めない）
    transport.classList.remove('dim');
  } else {
    revealTransport();                        // ゾーン外の動き: 一瞬出して自然に沈む
  }
});
// タッチ端末: 画面のどこでも 1 タップでトランスポート＋左上メーターを表示（自動で沈む・スライダーは操作可）
if (isTouch) canvas.addEventListener('click', () => {
  if (!started) return;
  revealTransport();
  clearTimeout(featHideTimer);
  metersEl.classList.remove('hidden');
  featHideTimer = setTimeout(() => { if (!metersPinned) metersEl.classList.add('hidden'); }, 3800); // 常時表示ピン時は沈めない
});
// トランスポート側シーク（デバッグ #seek と同じ挙動・状態を共有）
tseek.addEventListener('input', () => { clearTimeout(tHideTimer); transport.classList.remove('dim'); scrubbing = true; const d = seekDuration(); if (d) audio.currentTime = Math.min(d - 0.05, parseFloat(tseek.value)); }); // ドラッグ中は沈めない
tseek.addEventListener('change', () => { scrubbing = false; revealTransport(); });
tseek.addEventListener('pointerup', () => { scrubbing = false; revealTransport(); });

// ---- ドラッグ&ドロップでアップロード（起動画面でも再生中でも受け付ける） ----
function isAudioFile(f) {
  return !!f && (/^audio\//.test(f.type) || /\.(mp3|wav|m4a|flac|ogg|aac|opus|aiff?)$/i.test(f.name));
}
window.addEventListener('dragover', (e) => {
  e.preventDefault();
  if (dropPanel.classList.contains('hidden')) dropHint.classList.add('show'); // 小窓が開いてる時は小窓側が案内
});
window.addEventListener('dragleave', (e) => { if (!e.relatedTarget) dropHint.classList.remove('show'); });
window.addEventListener('drop', (e) => {
  e.preventDefault();
  dropHint.classList.remove('show');
  const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
  if (!isAudioFile(f)) return;
  closeDropPanel();
  if (started) backToTitle();
  startUpload(f);
});

// ---- デバッグ用タイムコード（世界観を壊さない控えめ表示。h で表示/非表示） ----
const hud = document.getElementById('hud');
function fmtTime(sec) {
  if (!isFinite(sec)) sec = 0;
  const m = Math.floor(sec / 60);
  const s = sec - m * 60;
  return `${m}:${s.toFixed(1).padStart(4, '0')}`; // 例 1:03.4
}
window.addEventListener('keydown', (e) => {
  if (e.key === 'h' || e.key === 'H') {     // h: デバッグ道具（つまみ/左下の時間/デバッグシーク）をまとめて復帰・退避
    hud.classList.toggle('hidden');
    seek.classList.toggle('hidden');
    gui.show(gui._hidden);
  }
  if (e.key === 'f' || e.key === 'F') toggleFullscreen(); // 全画面トグル（ESC で戻れる）
  if (e.key === 'Escape') {                 // ESC: 確認/小窓が開いてれば閉じる → 全画面中は解除 → それ以外はタイトル確認
    if (!confirmBack.classList.contains('hidden')) { confirmBack.classList.add('hidden'); return; }
    if (!dropPanel.classList.contains('hidden')) { closeDropPanel(); return; }
    if (!document.fullscreenElement && started) askBackToTitle();
  }
});

// ---- 全画面モード（ESC で戻る。入った瞬間だけ控えめに告知してフェード） ----
const fsHint = document.getElementById('fshint');
let fsHintTimer = 0;
function toggleFullscreen() {
  if (document.fullscreenElement) document.exitFullscreen?.();
  else document.documentElement.requestFullscreen?.().catch(() => {});
}
document.addEventListener('fullscreenchange', () => {
  if (!document.fullscreenElement) return;   // 全画面に「入った」瞬間だけ告知
  fsHint.classList.add('show');
  clearTimeout(fsHintTimer);
  fsHintTimer = setTimeout(() => fsHint.classList.remove('show'), 2600); // しばらくして静かに沈む
});
function updateHud() {
  const bars = '▁▂▃▄▅▆▇█';
  const meter = (x) => bars[Math.min(7, Math.max(0, Math.floor(x * 8)))];
  const arrows = ['→','↗','↑','↖','←','↙','↓','↘'];
  if (source === 'live') {   // ライブ: タイムラインが無いので生の特徴だけ控えめに表示
    const e = field.mod.energy, c = field.mod.current;
    const ang = Math.atan2(field.flowDir[1], field.flowDir[0]);
    const arrow = arrows[(Math.round(ang / (Math.PI / 4)) + 8) % 8];
    hud.textContent = `LIVE (${live.label})   energy ${meter(e)} ${e.toFixed(2)}   flow ${meter(c)} ${c.toFixed(2)} ${arrow}` + recTag();
    return;
  }
  const dur = seekDuration();
  // スライダーの範囲・つまみ位置を再生に追従（ドラッグ中はユーザー操作を邪魔しない）。
  if (dur && Number(seek.max) !== Math.ceil(dur)) seek.max = Math.ceil(dur);
  if (!scrubbing) seek.value = audio.currentTime;
  // トランスポート（本UI）のシーク・時間表示も同期
  if (dur && Number(tseek.max) !== Math.ceil(dur)) tseek.max = Math.ceil(dur);
  if (!scrubbing) tseek.value = audio.currentTime;
  tcur.textContent = fmtTime(audio.currentTime);
  tdur.textContent = fmtTime(dur);
  // 位置指示用に分:秒を主役に。energy（呼吸）・flow（流れの速さ）・dir（流れの向き）。
  const e = field.mod.energy, c = field.mod.current;
  const ang = Math.atan2(field.flowDir[1], field.flowDir[0]); // 流れの向き
  const arrow = arrows[(Math.round(ang / (Math.PI / 4)) + 8) % 8];
  hud.textContent = `${fmtTime(audio.currentTime)} / ${fmtTime(dur)}   energy ${meter(e)} ${e.toFixed(2)}   flow ${meter(c)} ${c.toFixed(2)} ${arrow}` + recTag();
}
function recTag() { return rec.recording ? `   ●REC ${rec._buf.length}` : ''; }

// ===== DEBUG: 左上に抽出特徴量7種＋テンポのリアルタイム表示（h で表示/非表示）。撤去はこのブロック＋tick内の呼び出し＋#feat を消すだけ =====
const metersEl = document.getElementById('feat');
// 左上メーターの表示: 既定は「普段は隠れてカーソル/タップでのぞき見」。トグルで「常時表示」に固定できる（選択は記憶）。
let featHideTimer = 0;
let metersPinned = false;
try { metersPinned = localStorage.getItem('lampyris.meters') === '1'; } catch (e) {}
if (!isTouch) window.addEventListener('mousemove', (e) => { // PC: 左上ゾーンにカーソルでのぞき見（常時表示ピン時は常に出す）
  if (e.clientX < 380 && e.clientY < 240) { clearTimeout(featHideTimer); metersEl.classList.remove('hidden'); }
  else if (!metersPinned && !metersEl.classList.contains('hidden')) { clearTimeout(featHideTimer); featHideTimer = setTimeout(() => { if (!metersPinned) metersEl.classList.add('hidden'); }, 500); }
});
// メーター常時表示トグル（トランスポート内のボタン）。ON=常に表示 / OFF=普段隠れる。
const tmeters = document.getElementById('tmeters');
function applyMetersPin() {
  tmeters.classList.toggle('active', metersPinned);
  metersEl.classList.toggle('hidden', !metersPinned);
}
tmeters.addEventListener('click', () => {
  metersPinned = !metersPinned;
  try { localStorage.setItem('lampyris.meters', metersPinned ? '1' : '0'); } catch (e) {}
  applyMetersPin();
});
applyMetersPin();
const FBARS = '▁▂▃▄▅▆▇█';
const fbar = (x) => FBARS[Math.min(7, Math.max(0, Math.floor(x * 8)))];
const fbarRow = (arr) => Array.from(arr, fbar).join('');
const SPARK_PAST = 10, SPARK_FUT = 5, SPARK_N = isTouch ? 40 : 100; // 推移グラフ: 過去秒 / 未来秒 / 文字数（縦画面で見切れないよう短く）
const SPARK_NOWCOL = Math.round((SPARK_PAST / (SPARK_PAST + SPARK_FUT)) * (SPARK_N - 1)); // 「今」の桁
function spark(arr, fi) {
  const fps = feat.fps, start = fi - SPARK_PAST * fps, end = fi + SPARK_FUT * fps;
  let s = '';
  for (let k = 0; k < SPARK_N; k++) {
    if (k === SPARK_NOWCOL) { s += '│'; continue; } // 現在位置＝細い縦線（各行同じ桁なので縦に揃う）
    const idx = Math.round(start + ((end - start) * k) / (SPARK_N - 1)); // 左=過去 → 右=未来
    s += fbar(arr[Math.min(arr.length - 1, Math.max(0, idx))]);
  }
  return s;
}
function updateFeatureMeters() {
  if (metersEl.classList.contains('hidden')) return; // 非表示中は計算スキップ
  if (source === 'live') {   // ライブ: 未来は無いので推移グラフ無し。デモと同じ変数・ラベルに揃える
    metersEl.textContent =
      `LIVE (${live.label})\n` +
      `${'ENERGY'.padEnd(9)} ${live.energy.toFixed(2)} ${fbar(live.energy)}\n` +
      `${'CURRENT'.padEnd(9)} ${live.current.toFixed(2)} ${fbar(live.current)}\n` +
      `${'TEMPO'.padEnd(9)} ${String(Math.round(live.tempo)).padEnd(4)} BEAT ${live.beatNow() ? '●' : '·'}\n` +
      `SPECTRUM  low ${fbarRow(live.mel)} high\n` +
      `ATTACK    low ${fbarRow(field.mod.melOnset)} high`; // ライブは帯域アタック未算出＝空
    return;
  }
  if (!feat) { metersEl.textContent = 'features 読み込み中…'; return; }
  const fi = Math.min(feat.energy.length - 1, Math.max(0, Math.floor(audio.currentTime * feat.fps)));
  const e = feat.energy[fi], c = feat.current[fi];
  const band = feat.mel_field.map((row) => row[fi]);                              // 帯域レベル（低→高）
  const attack = feat.mel_onset ? feat.mel_onset.map((row) => row[fi]) : band.map(() => 0); // 帯域アタック
  const onBeat = feat.beat_frames.some((bfr) => bfr >= fi - 2 && bfr <= fi + 2);  // 拍の瞬間
  // 実際にモデルが使っている入力だけ表示: energy / current / tempo・beat / spectrum(mel) / attack(mel_onset)
  metersEl.textContent =
    `${'ENERGY'.padEnd(9)} ${e.toFixed(2)} ${spark(feat.energy, fi)}\n` +
    `${'CURRENT'.padEnd(9)} ${c.toFixed(2)} ${spark(feat.current, fi)}\n` +
    `${'TEMPO'.padEnd(9)} ${String(Math.round(feat.tempo_bpm)).padEnd(4)} BEAT ${onBeat ? '●' : '·'}\n` +
    `SPECTRUM  low ${fbarRow(band)} high\n` +
    `ATTACK    low ${fbarRow(attack)} high`;
}
// ===== /DEBUG =====

// ---- ループ ----
const clock = new THREE.Clock();
let t = 0;
function tick() {
  const dt = Math.min(clock.getDelta(), 0.05); // 大きなフレーム飛びを抑える
  t += dt;

  syncMusicToField(dt);      // M2: 再生時刻 or ライブ解析 -> energy/tempo -> field.mod
  fireBeats();               // M4: クライマックスの拍で lights.sparkle()（個体がまれに一瞬輝く）
  field.update(dt);          // 呼吸/心拍の位相を進め、フラッシュを減衰
  lights.update(field, t, dt); // 身体は field.sample*() 越しに呼吸/心拍/フラッシュを感じる
  recordFrame(t);            // 解析用ログ（記録中のみ）
  updateHud();               // デバッグ用タイムコード
  updateFeatureMeters();     // DEBUG: 左上の特徴量メーター

  composer.render();
  requestAnimationFrame(tick);
}
tick();

// ---- リサイズ ----
window.addEventListener('resize', () => {
  const w = window.innerWidth, h = window.innerHeight;
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
  renderer.setSize(w, h);
  composer.setSize(w, h);
  bloom.setSize(w, h);
});
