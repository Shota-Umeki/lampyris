# Lampyris

Vivarium プロジェクトの第一作。水中の光（発光する粒子）が音楽に反応するビジュアライザ（Three.js / WebGL）。

- **収録曲モード**: 事前解析済みの曲を再生してビジュアル化
- **アップロードモード**: 手持ちの曲（mp3 等）をブラウザ内で先読み解析して再生（本命）
- **ライブモード（PC・実験的）**: マイク / タブ音声をリアルタイム解析

## ローカル実行

ビルド不要（import map + CDN + 静的配信）。

```bash
node serve.mjs        # http://localhost:8000/
```

## デプロイ（Vercel）

静的サイト。ビルド無しで配信できます。

- Framework Preset: **Other**
- Build Command: **なし**
- Output Directory: **ルート**（`assets/` に配置済み。`public/` は使わない）
- 環境変数: **不要**

## 構成

```
index.html          エントリ（UI・スタイル）
src/main.js         ループ・UI・音楽同期
src/field.js        場エンジン（流れ・呼吸・深さ）
src/embodiments/lights.js  身体#1（発光粒子）
src/analyze.js      アップロード曲のブラウザ内オフライン解析
src/live.js         ライブ（マイク/タブ）リアルタイム解析
assets/songs/       収録曲（音源 + 事前解析JSON） + manifest.json
serve.mjs           ローカル開発サーバ（Range対応）
```
