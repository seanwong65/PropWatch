---
description: PropWatch（搵樓日記）核心開發、安全、效能檢查同部署規矩（每次對話自動載入）
---

# PropWatch（搵樓日記）— Agent 強制規則

1. **語言**：所有回覆用**繁體中文（廣東話語氣）**；code / commit message / identifier 用英文。
2. **新對話接手**：先讀 `00memory/README.md`、`00memory/PROJECT_SNAPSHOT.md` 同 `CLAUDE.md`。
3. **每次改動必做 Performance Check（強制）**：
   - 任何後端（`worker/`）或前端（`frontend/`）改動，喺 commit／匯報之前**必須評估並實測對效能嘅影響**，包括：
     - **Cloudflare Workers CPU 時間**：Free Plan 每個 HTTP request 硬上限 **10ms CPU**（注意加密／PBKDF2／大迴圈／JSON 解析）。
     - **D1 讀寫額度與查詢數**：檢查修改前後嘅 SQL 次數、`rows_read`（Free Plan 每日上限 500 萬）同 `rows_written`（每日上限 10 萬），嚴禁引入全表掃描（table scan）或無上限寫入。
     - **API 回應延遲與前端 bundle 大小**：對比修改前後嘅實際數字。
   - **Significant Impact 必須主動通知**：如果改動會令延遲、CPU 時間、D1 `rows_read`／`rows_written` 或 subrequest 數有明顯上升（例如單次 request 多 ≥1 條跨洋同步 D1 query、CPU 接近 10ms 上限、或日常 D1 讀寫明顯增加），**必須明確標示並先問過用戶**，唔好靜靜雞過骨。
4. **Production Deployment 前必須 Confirm（強制）**：
   - 永遠喺 feature branch（`feat/…`、`fix/…`、`chore/…`）改動，一步一 commit（附 rollback 指令）。
   - **嚴禁未經用戶確認直接 deploy 上 production**（`wrangler deploy` / `deploy-frontend.sh`）：每次 deploy 前必須先列出改咗啲咩、單元測試結果同 Performance Check 數據，等用戶明確回覆 confirm 先可以 merge 入 `main` 及 deploy。
5. **安全硬規矩**：詳見 @[CLAUDE.md](./CLAUDE.md)（所有新 route 放 `authenticate()` 後、`/api/admin/*` 必經 `isAdminSession`、屋苑數據必過 `canReadEstate()`、動態 HTML 必經 `escHtml`/`safeUrl`/`safeImgSrc`/`escJsAttr`、安全上限入 `sec_*` 唔入 `CONFIG_DEFS`）。
