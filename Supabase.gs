// ===== Supabase設定 =====
const SUPABASE_URL = 'https://fpbwgncudjekqwplluct.supabase.co';
// 書き込みは service_role キー(Script Properties の SUPABASE_SERVICE_KEY)を使う。公開キーはここに置かない。

// コース辞書・プレイヤー辞書は Supabase の tracks / players テーブルを使う(Dict.gs 参照)

// ===== 編集トリガー =====
/**
 * シートのタブ名と Supabase の tracks.abbr のズレを検出する(手動実行用)。
 */
function checkTrackMap_() {
  const tabs = SpreadsheetApp.getActiveSpreadsheet().getSheets().map(function (s) { return s.getName(); });
  const abbrs = getTracks_().map(function (t) { return t.abbr; });
  console.log('tracksにあるがタブが無い: ' + JSON.stringify(abbrs.filter(function (a) { return tabs.indexOf(a) === -1; })));
  console.log('タブはあるがtracksに無い(曲タブ以外も含む): ' + JSON.stringify(tabs.filter(function (t) { return abbrs.indexOf(t) === -1; })));
}

function onEdit(e) {
  const sheet = e.range.getSheet();
  const track = trackIndex_().byAbbr[sheet.getName()];

  // 対象外のタブは無視
  if (!track) return;

  syncTrackToSupabase(sheet, track.key);
}

// シートの日付セルを 'yyyy-MM-dd' に整える。空・解釈できない場合は null(=空)を返す。
// times.date が text 型で '' にしたい場合は、下の return null を return '' に変える。
function normalizeDate_(v) {
  if (v === null || v === undefined || v === '') return null;

  // セルが日付書式のとき(Date オブジェクト)
  if (Object.prototype.toString.call(v) === '[object Date]') {
    if (isNaN(v.getTime())) return null;
    return Utilities.formatDate(v, SpreadsheetApp.getActiveSpreadsheet().getSpreadsheetTimeZone(), 'yyyy-MM-dd');
  }

  // 文字列のとき: 2024-07-09 / 2024/7/9 / 2024.07.09 など(先頭の年月日だけ見る)
  const s = String(v).trim();
  if (!s) return null;
  const m = s.match(/^(\d{4})[-\/.](\d{1,2})[-\/.](\d{1,2})/);
  if (m) {
    const mo = ('0' + m[2]).slice(-2);
    const d  = ('0' + m[3]).slice(-2);
    return m[1] + '-' + mo + '-' + d;
  }
  return null;   // 解釈できない形式は空にする(DBの date 型エラーで全体が失敗するのを防ぐ)
}

function syncTrackToSupabase(sheet, trackName, forceSync) {
  // 手動管理のコース (active=false) はシートで上書きしない
  const trackRow = trackIndex_().byKey[trackName];
  if (trackRow && trackRow.active === false) {
    console.log('[Supabase Sync] skip (inactive): ' + trackName);
    return;
  }

  const data = sheet.getDataRange().getValues();

  let headerRow = -1;
  for (let i = 0; i < data.length; i++) {
    if (data[i][1] === 'Rank' || String(data[i][1]).trim() === 'Rank') {
      headerRow = i;
      break;
    }
  }
  if (headerRow === -1) return;

  // Date列の位置をヘッダーから探す(Date / date / DATE 可)。無ければ F列(index 5)
  let dateCol = 5;
  for (let c = 0; c < data[headerRow].length; c++) {
    if (String(data[headerRow][c]).trim().toLowerCase() === 'date') {
      dateCol = c;
      break;
    }
  }

  const players = playerIndex_();   // Supabase の players(大文字小文字は無視して照合)
  const unknownPlayers = [];
  const rows = [];
  for (let i = headerRow + 1; i < data.length; i++) {
    const rank   = data[i][1];
    const player = data[i][2];
    const time   = data[i][4];
    const date   = normalizeDate_(data[i][dateCol]);
    const proof  = data[i][6];

    if (!player || String(player).trim() === '') break;

    const playerStr = String(player).trim();
    const pl = players[playerStr.toLowerCase()] || null;
    if (!pl && unknownPlayers.indexOf(playerStr) === -1) unknownPlayers.push(playerStr);

    rows.push({
      track_name: trackName,
      category:   'General',
      rank:       parseInt(rank) || 1,
      player:     pl ? pl.name : playerStr,   // 正規の綴りで保存(別名・大文字小文字のゆれを吸収)
      time:       String(time).trim(),
      date:       date,                       // 空なら null
      video:      String(proof || '').trim(),
      player_id:  pl ? pl.id : null,
    });
  }
  if (unknownPlayers.length > 0) {
    console.warn('[Supabase Sync] ⚠️ ' + trackName + ': players テーブルに無い名前: ' + unknownPlayers.join(', '));
  }

  // 変化検知
  const fingerprint = Utilities.base64Encode(
    Utilities.computeDigest(Utilities.DigestAlgorithm.MD5, JSON.stringify(rows))
  );
  const props = PropertiesService.getScriptProperties();
  const propKey = 'fp_' + trackName;
  const rowsKey = 'rows_' + trackName;
  const previousFingerprint = props.getProperty(propKey);

  if (!forceSync && previousFingerprint === fingerprint) {
    // シートも0件であることを記録(checkAndResyncEmptyTracks_ が毎回強制同期しないように)
    if (rows.length === 0 && props.getProperty(rowsKey) !== '0') props.setProperty(rowsKey, '0');
    return; // 変化なしのためスキップ
  }

  const deleteUrl = SUPABASE_URL + '/rest/v1/times'
    + '?track_name=eq.' + encodeURIComponent(trackName)
    + '&category=eq.General'
    + '&version=eq.0';
  UrlFetchApp.fetch(deleteUrl, {
    method: 'DELETE',
    headers: {
      ...supabaseAuthHeaders_(),   // service_role(Script Properties)
    },
    muteHttpExceptions: true
  });

  if (rows.length === 0) {
    console.log('[Supabase Sync] ' + trackName + ': deleted (no records)');
    props.setProperty(propKey, fingerprint);
    props.setProperty(rowsKey, '0');
    return;
  }

  // POST失敗時は最大3回リトライ（削除後にデータが消えるのを防ぐ）
  let status = 0;
  let res;
  for (let attempt = 1; attempt <= 3; attempt++) {
    res = UrlFetchApp.fetch(SUPABASE_URL + '/rest/v1/times', {
      method: 'POST',
      headers: {
        ...supabaseAuthHeaders_(),   // service_role(Script Properties)
        'Content-Type': 'application/json',
        'Prefer': 'return=minimal',
      },
      payload: JSON.stringify(rows),
      muteHttpExceptions: true
    });
    status = res.getResponseCode();
    if (status === 201 || status === 200) break;
    console.warn('[Supabase Sync] ⚠️ ' + trackName + ': attempt ' + attempt + ' failed (HTTP ' + status + '), retrying...');
    if (attempt < 3) Utilities.sleep(1000);
  }

  if (status === 201 || status === 200) {
    console.log('[Supabase Sync] ✅ ' + trackName + ': synced ' + rows.length + ' records');
    rows.forEach(function(r) {
      console.log('  #' + r.rank + ' ' + r.player + ' ' + r.time + ' ' + (r.date || ''));
    });
    props.setProperty(propKey, fingerprint);
    props.setProperty(rowsKey, String(rows.length));
  } else {
    console.error('[Supabase Sync] ❌ ' + trackName + ': all retries failed (HTTP ' + status + ') ' + res.getContentText());
    // 指紋を保存しない → 次回の syncAll で再試行される
  }
}

function syncAll() {
  const byAbbr = trackIndex_().byAbbr;
  const sheets = SpreadsheetApp.getActiveSpreadsheet().getSheets();
  for (const sheet of sheets) {
    const track = byAbbr[sheet.getName()];
    if (!track) continue;
    syncTrackToSupabase(sheet, track.key);
  }

  // 同期後にSupabaseで記録が0件のコースがないか確認し、あれば強制再同期
  Utilities.sleep(2000); // Supabaseへの書き込みが反映されるまで少し待つ
  checkAndResyncEmptyTracks_();
}

function checkAndResyncEmptyTracks_() {
  const sheets = SpreadsheetApp.getActiveSpreadsheet().getSheets();
  const byAbbr = trackIndex_().byAbbr;
  const sheetMap = {};
  for (const sheet of sheets) {
    const track = byAbbr[sheet.getName()];
    if (track) sheetMap[track.key] = sheet;
  }

  // 全コースの記録有無を、ページング取得で一括確認(コースごとのGETをやめる)
  const have = {};
  const PAGE = 1000;
  for (let offset = 0; ; offset += PAGE) {
    const res = UrlFetchApp.fetch(
      SUPABASE_URL + '/rest/v1/times?category=eq.General&select=track_name&order=track_name.asc,rank.asc&limit=' + PAGE + '&offset=' + offset,
      { method: 'GET', headers: supabaseAuthHeaders_(), muteHttpExceptions: true }
    );
    if (res.getResponseCode() !== 200) return;   // 取得できなければ判定しない
    const recs = JSON.parse(res.getContentText());
    recs.forEach(function (r) { have[r.track_name] = true; });
    if (recs.length < PAGE) break;
  }

  const props = PropertiesService.getScriptProperties();
  for (const trackName of Object.keys(sheetMap)) {
    if (have[trackName]) continue;
    if (props.getProperty('rows_' + trackName) === '0') continue;   // シートも0件なら再同期しない
    console.warn('[Supabase Sync] ⚠️ ' + trackName + ': 0 records found after sync! Force re-syncing...');
    syncTrackToSupabase(sheetMap[trackName], trackName, true); // 強制再同期
  }
}