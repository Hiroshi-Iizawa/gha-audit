# gha-audit

**100% ReadOnly · ローカル完結 · 外部送信ゼロ**

[English](./README.md) | 日本語

GitHub Actions のワークフロー定義と直近の実行履歴をローカルで **10〜15 秒** で診断し、「遅いボトルネック」「フレーキー・Spot 中断」「無駄走り設定」を具体的な分数・金額インパクト付きで可視化するオープンソース CLI です。

### 診断できる 6 項目

**ローカル静的解析（即時・オフライン対応）:**
1. **PR ワークフローの `concurrency: cancel-in-progress: true` 抜け**（追加 push で古い CI が最後まで走り続ける無駄）
2. **`paths` / `paths-ignore` 漏れ**（ドキュメント修正だけの PR で重い CI がフル発火）
3. **Node / Docker Buildx キャッシュ未設定**
4. **TypeScript × ESLint 二重解析**（`import/no-unresolved` / `import/named` の重複負荷）

**GitHub Actions 実測解析（`GITHUB_TOKEN` または `gh auth token` を自動参照・100% ReadOnly）:**
5. **ボトルネック Job / Step Top 10 ＋ 月間ランナー時間・コスト試算**
6. **フレーキー失敗・Spot / ランナー消失の自動検出**（同一コミットで失敗→成功した job、step の conclusion が空で落ちたランナー消失を検出）

## クイックスタート

```bash
# 対象リポジトリのルートで実行（git remote と gh auth token を自動検出）
npx gha-audit

# ローカル静的解析のみ（API 呼び出しゼロ）
npx gha-audit --offline

# リポジトリ名等をマスクした Markdown レポートを出力
npx gha-audit --format markdown --anonymize --out gha-audit-report.md
```

## ライセンス

MIT © [Hiroshi Iizawa](./LICENSE)
