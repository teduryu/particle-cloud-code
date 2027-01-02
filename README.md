# Particle Cloud Code (v5.0)

Apple Quick Start の青いパーティクルクラウドを忠実に再現しつつ、任意の文字列・URL・長文を Web ブラウザ（iOS Safari / Android Chrome / デスクトップ）間で送受信できる光学式パーティクルコードのエンコーダ＆デコーダです。

ライブデモ: [https://teduryu.github.io/particle-cloud-code/](https://teduryu.github.io/particle-cloud-code/)

## 主な技術仕様（v5.0 — Phase 0〜4 監査済み）

- **HDR Beer-Lambert 3D パーティクルクラウド（WebGL2 / 49,760 粒子）**:
  - `RGBA16F` オフスクリーン FBO への線形光加算蓄積（非対応環境では `0.25×` スケール `RGBA8` へ自動フォールバック、`srgb` 描画バッファを維持）により、粒子重なりによる色度飽和を防止。
  - 2層物理構造：**連続ミスト層（24,000 粒子）** で全ゾーンの空間カバレッジを確保し、**3D カールノイズ・コースティクス層（25,760 粒子 = 460 ストリーム × 56 粒）** と **1/4 解像度・輝度専用セパラブルブルーム** により色度 ISI 0% で Apple らしい立体感とハローを再現。
- **検証済み線形光・等輝度（Iso-Luminant）色度ペア**:
  - `MID`: `#83AEFC` ↔ `#2BB9FB`（$\Delta Y = +0.0005$, $\Delta L^* = +0.035$, Bayer $R+2G$ 占有率 `99.8%`）
  - `DEEP`: `#6081F3` ↔ `#008AF3`（$\Delta Y = -0.0001$, $\Delta L^* = -0.010$, 線形 $\Delta(R-G)$ が v4.2 比 `+98.0%`, Bayer $R+2G$ `100.0%`）
- **36 ゾーン極座標レイアウト＋外周キラルパイロット**:
  - 内周 Ring 0（$r \in [0.00, 0.36]$）4 ゾーン（90°）、中周 Ring 1（$[0.36, 0.66]$）12 ゾーン（30°）、外周 Ring 2（$[0.66, 0.96]$）20 セクタ（18°）＝**データ 32 ゾーン（4 B/スロット）＋外周キラルパイロット 4 ゾーン** `[0°, 54°, 126°, 216°]`（$r = 0.81$）。
- **100 ms DBPSK 物理層＆対角インターリーブ FEC**:
  - **1 bit/zone DBPSK**（`16.7 ms` レイズドコサイン遷移）：30 fps 標準 `100 ms`（10 slots/s）、60 fps 高速 `66.7 ms`（15 slots/s）、低照度保守 `125 ms`（8 slots/s）。
  - **v5 3 バイトヘッダ + `CRC-24`（RFC 4880）+ Reed-Solomon + 消去訂正 + ロックシフト Chase-6**:
    - **Short (`RS(32, 22)`, 8 スロット = 0.80 s @ 30 fps)**: 正味 16 B/ブロック（最大 5 B 誤り / 10 B 消去訂正）。
    - **Standard (`RS(48, 34)`, 12 スロット = 1.20 s @ 30 fps)**: 正味 28 B/ブロック（最大 7 B 誤り / 14 B 消去訂正）、`deflate-raw` 圧縮、最大 64 ブロック（生 1,792 B）、3 ブロック以上で **`3+1` XOR パリティブロック** を自動付与。
- **ゼロストール GPU/CPU CV デコーダ（iOS Safari 対応）**:
  - `requestVideoFrameCallback`（`captureTime` / `presentationTime`・`presentedFrames` 監視）→ テクスチャバック **`120×12` RGBA8 GPU 極座標展開 FBO（5,760 B）**＋ダブルバッファ PBO/`fenceSync`（非対応時は FBO 直接 `readPixels`）。
  - Zero-GC Web Worker 内で 1-pass Median+MAD+Tukey 推定、ソフトグレア・マスク＆消去スケーリング、Halir & Flusser (1998) 楕円フィット＋Sampson IRLS、2 段階ハイブリッド射影ホモグラフィ、分離 KF/PLL トラッカー、有界ローリングシャッター補正、4 スロットコヒーレント複素パイロット DFT を実行。

## ベンチマーク結果（v5.0 監査完了版 `c603e85`）

`npm test`（Vitest 30/30 PASS、`QuickStart!` 3 試行中央値、現実的光学チャネルシミュレータ）の実測値です。

| シナリオ | Pass 率 | 中央値 TTFD | Raw BER | Soft Margin | 中心誤差 (px) | Pilot SNR | CPU (ms/f) |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| `clean_baseline` | 100% | **0.93 s** | 0.0% | 0.0210 | 0.31 | 2.60 | 3.01 |
| `handheld_realistic_30fps` | 100% | **1.03 s** | 5.4% | 0.0189 | 5.34 | 2.71 | 1.28 |
| `steep_tilt_30deg` | 100% | **0.93 s** | 7.9% | 0.0189 | 9.56 | 2.28 | 1.00 |
| `steep_tilt_35deg` | 100% | **1.10 s** | 11.5% | 0.0168 | 11.22 | 2.37 | 1.08 |
| `heavy_night_shift_awb` | 100% | **0.93 s** | 1.4% | 0.0170 | 4.01 | 2.63 | 0.98 |
| `indoor_dim_33ms_exposure` | 100% | **0.93 s** | 9.4% | 0.0312 | 6.52 | 2.45 | 1.16 |
| `soft_specular_glare` (22 px 広範囲グレア) | 0% | TIMEOUT | 26.7% | 0.0072 | 6.69 | 2.60 | 2.71 |
| `combined_stress_handheld` (22 px グレア複合) | 0% | TIMEOUT | 25.7% | 0.0060 | 8.94 | 2.93 | 3.00 |

- **60 fps 高速プロファイル（`66.7 ms` DBPSK / 16 B）**: 1.0 s 未満で復号完了（ループバック検証 PASS）。
- **誤受理耐性（10 分相当・6,000 ソフトスロット純雑音）**: **0 件**（`CRC-24` + ロックシフト Chase-6）。
- ※ `soft_specular_glare` / `combined_stress_handheld` は半径 22 px の強グレアが Ring 0/1/2 の 10 バイト超を同時遮蔽する極限ストレス条件であり、`RS(32,22)` の理論消去上限（`nsym = 10`）を超えるためタイムアウトします。

## 開発・テスト

```bash
npm install
npm test        # Vitest 全30テスト（RS/CRC-24・プロトコル・ループバック・光学ベンチマーク）
npm run dev     # ローカル開発サーバ
npm run build   # TypeScript 型チェック＋Vite 本番ビルド
```

## ドキュメント

- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — v5.0 アーキテクチャ仕様（光学変調・36ゾーン・FEC・GPU/CPU CV パイプライン）
- [docs/V5_OVERHAUL_PLAN.md](docs/V5_OVERHAUL_PLAN.md) — v5.0 Rev.2 オーバーホール計画書（根拠文献・監査履歴・Phase 0〜4 完了記録）
