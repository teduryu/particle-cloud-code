# Particle Cloud Code (v2 Audited Architecture)

Apple Quick Start の青いパーティクルクラウドを可能な限り忠実に再現しつつ、任意の文字列・URL・長文を Web ブラウザ（iOS Safari / Android Chrome / デスクトップ）間で送受信できる光学式パーティクルコードのエンコーダ＆デコーダです。

## 主な技術仕様（v2 監査済みアーキテクチャ）

- **真の等輝度（Iso-Luminant）色度変調**: Apple ブルー `#007AFF` ($Y = 0.2114$) ↔ 等輝度シアン `#0089B4` ($Y = 0.2119$, $\Delta Y = +0.0005$) を使用。人間の輝度フリッカー感度ピーク帯（5〜10Hz）と WCAG 2.2 SC 2.3.1 を安全に回避しつつ、カメラの `B − G` 差動チャネルで高い S/N 比（$\Delta u'v' = 0.1030$）を確保します。
- **2層ハイブリッド 3D パーティクルクラウド（WebGL2）**: 合計 3,600 粒子（`DPR ≤ 2.0` 上限で iOS Safari 60fps 安定動作）。
  - **キャリア層（2,520 粒子）**: 各ゾーン内部に閉じたバネ境界付き 3D 渦運動（$dN_z/dt = 0$）により、粒子移動によるショットノイズを理論上 0% に抑制。
  - **装飾スワール層（1,080 粒子）**: 球全体・外周ハローを自由に漂う多層奥行き粒子。
- **28 ゾーン極座標レイアウト**: 内 4 ＋ 中 12 ＋ 外 12（全セクタ幅 $\ge 30^\circ$＋ガードバンド）。中周の非対称 4 ゾーン `[0°, 60°, 150°, 270°]` を不可視パイロットビーコン、残り 24 ゾーン（3 バイト／スロット）をデータ搬送に割り当て。
- **マルチブロック・スーパーフレーム (`RS(24, 16)` + `CRC-16` + `deflate-raw`)**:
  - 1 スーパーフレーム＝8 スロット（24B）＝ヘッダ 3B ＋ ペイロード 11B ＋ CRC-16（2B）＋ `GF(2⁸)` Reed-Solomon パリティ 8B（最大 4B 破損を完全修復）。
  - 最大 255 ブロック（生 2,805B / `deflate-raw` 圧縮込みで 4,000 文字超）の長文に対応。連続カルーセル送信により途中参加・欠損ブロックのみの自動補完が可能。
- **iOS Safari 対応 CV パイプライン**: `requestVideoFrameCallback`（実測 `captureTime`）→ 単一 `128×128` ROI Canvas（`willReadFrequently: true`）→ ゼロコピー `Transferable` Web Worker → グレア除外共分散楕円フィット＆正円 Unwarp → 72 ビン 1D 巡回相互相関（`< 0.05 ms`）で 360° 回転ロック。

## 開発・テスト

```bash
npm install
npm test        # Vitest 単体テスト＆擬似光学チャネル・ループバック検証
npm run dev     # ローカル開発サーバ
npm run build   # TypeScript 型チェック＋本番ビルド
```

## ドキュメント

詳細な設計仕様は [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) を参照してください。
