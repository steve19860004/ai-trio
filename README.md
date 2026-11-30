# 三 AI 協同（ai-trio）

問一次，Gemini／ChatGPT／Claude 依強項分工。**免 Root、不用另付 API 費**：回答由你已訂閱的三個 App 產生。

## 怎麼運作
1. 輸入問題，指揮官把需求拆成幾項工作，幫每個 AI 寫好專屬提示詞
   - 有填 Gemini 免費 API Key：由 Gemini 判斷怎麼拆（較聰明）
   - 沒填或開「省額度模式」：用關鍵字快速分派
2. 每張工作卡按「送到 ○○ ↗」，提示詞會直接帶進該 App（不支援的 App 會自動複製，長按貼上即可）
3. 在 App 裡複製 AI 的回答，切回來，上方會跳出「放入」提示
4. 全部回來後按「整合」，交給一家整理成最終答案

| 角色 | 擅長 |
|---|---|
| 🔍 Gemini | 查最新資訊、法規補助價格、Google 相關、附來源 |
| 💡 ChatGPT | 創意、文案、貼文、口語說明、第二意見 |
| 🛠 Claude | 寫程式、除錯、長文、嚴謹推理 |

模式：自動分工／三家會診（同題三家答再比較）／只問某一家。

## 選配：全自動
填 OpenAI／Anthropic／OpenRouter 的 API Key（按量付費）後，對應角色多一顆「API 自動」，開「全自動」就會全部跑完並自動整合。Gemini 的工作預設用免費 API 直接跑。

## 下載
到 [Releases](../../releases) 下載最新 APK，手機上直接安裝。

## 開發
- 套件：`tw.local.aitrio`，Java + WebView（介面在 `app/src/main/assets/`）
- GitHub Actions 自動編譯並發佈 Releases
- 簽署金鑰不放在 repo，存在 GitHub Secrets（KEYSTORE_B64、KEYSTORE_PASSWORD），由 Actions 還原後簽署

## 授權
GPLv3
