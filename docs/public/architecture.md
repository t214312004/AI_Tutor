# 架構與資料邊界

Electron 管理桌面、裝置和隔離白板。React 只提供 Codex Live 與 agy Live。Python FastAPI 透過具備課堂識別與隨機授權的本機連線管理學生資料及課堂。

- 共用的 `ClassroomRuntime` 與 `LiveClassroomRuntime` 管理相機、工作版本、照片索引、作業與白板提交。角色接頭不得直接寫入正式課堂狀態。
- Codex 使用全域安裝的 CLI 啟動獨立 `app-server` 管理同一個教學對話，麥克風與播音經 WebRTC，聲線經 `account/voiceSettings` 管理並於離課時還原。背景索引寫入教學歷史，工具沿用原生教學回合。
- agy 使用全域安裝的 CLI、專用 Windows 首次設定及隔離終端（顯式鎖定 `agentMode: ""`）啟動原生語音，並透過經權杖驗證的本機隔離 Eager MCP（`server/agy_mcp.py`）呼叫受控課堂工具（含定向照片核對、白板文字／HTML 與對話節奏），搭配去重的 `PreInvocation` `systemMessage` Hook，允許上網查詢與讀取公開網頁（`read_url(*)`），同時持續關閉本機檔案、終端命令與外部執行。桌面以本機 PCM 傳輸收音及播音。停止或重連先撤銷舊媒體，再回收程序。白板、作業清單與學習紀錄提案進入確認佇列，由介面依序確認後才走共用提交。隔離白板支援直接載入公開 `https://` 圖片。
- 兩種模式各有一個由程式呼叫的獨立看圖角色。只有它取得原圖，每張照片使用獨立辨識脈絡（agy 透過單一常駐 `agy acp` 行程按張建立並關閉獨立 `session/new`→`session/close`，預設採用輕量 `gemini-4-hydrogen-low` 模型）。先保存結果，再發布時間及短引用。agy 在既有交接回合帶入索引，照片完成本身不觸發語音。
- 課後整理根據已保存事件及作業狀態在本機執行。歷史記錄仍可讀取。中斷接續使用課堂檢查點重新建立原生對話，重新取得目前相片。
- `teaching_policy.py` 與 `teaching_context.py` 為兩種原生語音提供共用教學原則、跨堂及家長背景。課綱候選帶來源與擷取品質；`teaching_cards.py` 的原創草稿須由家長核對後才提供給老師。
- `learning_practice.py` 將練習作答與作業完成、概念掌握分開保存。模型只提交有本次原文依據的待核對紀錄；家長複核後才作後續教學背景。agy 僅能提議有短引用的學生文字紀錄，另需畫面確認；沒有語音逐字稿時由家長補記。

`storage.py` 管理 SQLite 和歷史資料。`work_lifecycle.py` 核對課堂版本、操作來源及有效期。`transcript_projection.py` 整理可用的逐字稿。逐字稿及服務通知不能證明學生已聽到播放。學習證據使用已核對的原話、概念及說話者。

資料位置由 `electron/storage-paths.cjs` 與 `server/paths.py` 解析。預設新安裝不自動新增學生，合成展示資料需由使用者明確載入。課綱匯入保留來源、頁碼與解析狀態，模型找到的候選不等於人工核對。

[資料與隱私](privacy.md)
