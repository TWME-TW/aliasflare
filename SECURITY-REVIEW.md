# aliasflare 安全審查報告（第 18 輪）

- 目標：`https://github.com/TWME-TW/aliasflare`
- 受審版本：`97899e6`（2026-12-23 09:51 +0800，含 PR #70/#72 與 Dependabot 更新）
- 審查起始版本：`6b6be3f`（第 17 輪修正）；期間 upstream 再合併 `3c387c4`（#70）、`bcac3cf`（#69）、`97899e6`（#72）
- 基準測試：800 tests pass（`npx vitest run`）、`tsc --noEmit` 通過
- 方法：全站原始碼閱讀（含本輪新增的 AI 助手、recovery code、passkeys 管理、#70 的 IMAP literal / attachment / S3 改動），並以實際打點測試確認

---

## 一、本輪新發現

### N1. 所有搜尋路徑的 LIKE 樣式可能超過 D1 的 50-byte 上限，長搜尋會讓頁面 500 — [Low-Medium]

- 位置：
  - `src/compat/aliases.ts:140-144`（`whereClause` 的 `search`）
  - `src/activity.ts:22,43`（`activityPageStmt` / `activityTotalStmt`）
  - `src/index.ts:829-830`（`/mailbox/recipients`）、`854-855`（`/mailbox/senders`）、`1101-1105`（儀表板 `/` 的 `q`）
  - `src/mailbox.ts:625,641`（`listMailboxMessages` 的結構化搜尋 token）
  - `src/compat/api.ts:855,863`（addy.io `/v1/blocklist` 的 `filter[search]`）
  - 另：`src/compat/aliases.ts:121-124`（`domain` 篩選）、`474`（`createAlias` 找同網域 sibling）也用 LIKE 但值可達 253 bytes
- 根因：Cloudflare D1 的官方限制（D1 platform limits）明定 **LIKE / GLOB pattern 最長 50 bytes**，超過會回 `LIKE or GLOB pattern too complex`。AI 助手在 `src/ai/tools.ts:50,236` 已為此把 `search` 限制在 48 bytes（`MAX_SEARCH_BYTES`），但其他搜尋入口仍接受 100–200 字元（甚至 253 bytes 的網域名）並直接內插進 `%…%`（`%` 與 escape 字元也計入 50 bytes），因此任何已登入使用者或 API 呼叫者輸入較長的搜尋字串即可讓該頁面 / API 回 500。
- 實測（`test/review18.test.ts` 的 `recordLikePatterns`）：以 200 字元的 `q` 打 `/?q=…`、`/activity?q=…`、`/mailbox?q=…`、`/mailbox/recipients?q=…`、`/mailbox/senders?q=…`、`/api/v1/aliases?filter[search]=…`、`/api/v1/blocklist?filter[search]=…`、`/api/v2/aliases?query=…` 與 MCP `list_aliases`，修正前送出的 LIKE 樣式為 202 bytes（超過 50）。
- 影響：可用性 / DoS（頁面與 API 回 500）；不是認證繞過，但長搜尋是正常使用（貼上一段文字搜尋）就會踩到。
- 修補：
  - `src/format.ts` 新增 `likePattern(search, escape = "!")`：統一跳脫 `%`、`_` 與 escape 字元，並逐字（以 UTF-8 bytes 計）裁切，讓 `%…%` 整體不超過 50 bytes（內部預算 48 + 兩個 `%`），多字元字元不會被切半。
  - 上述所有 LIKE 搜尋路徑改用 `likePattern`；`domain` 篩選與 `createAlias` 的 sibling 查詢改用 `substr(address, instr(address, '@') + 1) = ?`（不再用 LIKE）。
  - 補測試：`likePattern` 的跳脫 / 裁切 / 多位元組行為，以及每個入口實際送出的 pattern 都 ≤ 50 bytes。

### N2. S3 的 `mailboxS3PathStyle` 變更仍可把已儲存的 S3 密鑰簽章改送到另一個 host，不需要重新驗證 passkey — [Low]

- 位置：`src/config.ts:142-158`（`redirectsStoredKey`）、`src/ui.ts:1535`（Connection 表單 `data-reauth`）
- 背景：upstream PR #70 已新增 `redirectsMailCopies()`（`src/config.ts:173`）處理「新的 S3 endpoint 或 bucket」需重新驗證 passkey（因為之後的郵件副本會放到新地方，無論用誰的 key 簽章）。但 `pathStyle` 切換（`mailboxS3PathStyle`）不在其中：`pathStyle: false` 時 `signS3Request` 會把 host 改成 `${bucket}.${endpoint host}`（virtual-host style），也就是儲存的 `mailboxS3SecretAccessKey` 的簽章請求會送往與 path-style 不同的主機（子網域），而這條路徑不需要重新驗證。
- 實測：已有 stored `mailboxS3SecretAccessKey` 時，以 `verified: false` 的 session POST `/connection` 只改 `mailboxS3PathStyle=0`（不改 endpoint/bucket）：`redirectsMailCopies` 為 false、`redirectsStoredKey` 在修正前也為 false → `notice.connectionSaved`，endpoint/bucket 未變但之後請求的 host 變了。
- 影響：與 #70「stored key 不該被未確認的 session 送到新位址」的防護模型一致化的最後一塊缺口；實際影響取決於 bucket 是否為攻擊者可控（bucket 名未變，但 virtual-host 會讓請求打向 `<bucket>.<endpoint>`，若 DNS 可被控制即可收走簽章）。
- 修補：
  - `redirectsStoredKey` 增加 S3 判斷：當 `config.mailboxS3.secretAccessKey` 存在、未重新輸入 secret，且 endpoint 與 bucket 都在、`pathStyle` 改變時回傳 true（endpoint/bucket 的變更仍交給 `redirectsMailCopies`，避免重複與行為改變）。
  - Connection 表單的 `data-reauth` 條件加入 `hasS3Secret`（已存 S3 secret 時表單一律先請 passkey；未存時沿用 #70 的 `data-reauth="mailboxS3Endpoint mailboxS3Bucket"`）。
  - 補測試：stored S3 secret 時改 pathStyle 需 reauth（verified: false → `notice.reauth`、值不變；verified: true → 儲存）、打相同值或重打 secret 不需、endpoint 清空（S3 停用）時不需；表單在已存 / 未存 S3 secret 時的 `data-reauth` 屬性。

---

## 二、審閱結論（未發現可利用問題）

- 第 17 輪修正（`6b6be3f`）：新 forwarding address 取代舊 recipients（migration 0025）、DMARC fail 的保護型規則（quarantine / removeAttachments / displayFrom block）、偽造 envelope sender 不通過 allowlist、PGP/MIME 必須有實際簽章/密文、calendar ORGANIZER 全部改寫、reply 的 Message-ID / 報告去識別、assistant block 規則移動的 passkey 檢查、forget 清掉 alias_labels、D1 round trips 減少 — 逐項核對皆正確。
- PR #70（`3c387c4`）：IMAP LITERAL+ 被拒後丟棄 literal bytes、未登入連線 2 分鐘 timeout、每 listener 連線上限、`ALIASFLARE_URL` 必須 https、附件只保留 passive Content-Type + sandbox CSP、S3 endpoint/bucket 改動需 passkey — 正確。
- 新模組（AI 助手 `src/ai/*`、`src/recovery.ts`、`src/passkeys.ts` 的 replace/recovery）：SQL 參數化、proposal 以 server 儲存為準、stale 檢查、passkey gate（needsPasskey / ruleNeedsPasskey）、stream 大小上限（64 MB / 2 MB / 64 calls / 256 blocks）、SSRF（safeHttpsUrl + blockedHosts）、API key/secret 不外洩（errorDetail redact）。
- 其他：CSP、`X-Frame-Options`、sameOrigin、rate limit、S3 SigV4、SMTP STARTTLS、MIME 標頭折疊、WKD 等未見新問題。

---

## 三、前幾輪仍存在的已知取捨（未變更）

| 項目 | 位置 | 說明 |
|---|---|---|
| IMAP/POP3 無信箱隔離 | `src/mail-gateway.ts` | 任一 App Password 可讀所有別名、Sent、Skipped、Trash |
| 配額檢查非原子 | `src/mailbox.ts` | 並行投遞可短暫超額 |
| `signingSecret` 存 D1 | `src/config.ts` | 單一信任根（可用 `SIGNING_SECRET` 覆寫） |
| Webhook 無時間戳 | `src/index.ts` | 可重放（`inbound_id` 去重降低影響） |
| 自動建立別名預設 1000/日 | `src/settings.ts` | 上輪 N1，仍為 1000（原 200） |

---

## 附錄：重現指令

```bash
cd aliasflare-security-review-20261222
npx vitest run test/review18.test.ts --reporter=verbose
npx vitest run
npx tsc --noEmit
```
