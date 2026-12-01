// ==========================================================
// SupabaseSync.gs — 承認した記録の Supabase 反映(times / flap_times)
//   書き込みは service_role キー(Script Property SUPABASE_SERVICE_KEY)を使います。
//   (SUPABASE_URL は Config.gs に定義)
// ==========================================================

function syncRecordToSupabase(player, trackAbbr, time, proof, country) {
  const trackInfo = resolveTrack_(trackAbbr);
  const trackName = trackInfo ? trackInfo.key : null;
  if (!trackName) {
    console.warn("Supabase sync skipped: no track_name mapping for abbr=" + trackAbbr);
    return;
  }

  // 手動管理のコース (active=false) は記録を更新しない
  if (trackInfo.active === false) {
    console.warn("Supabase sync skipped: inactive track " + trackName);
    return;
  }

  // プレイヤーは別名・大文字小文字を吸収して特定し、DBには正規の綴り(players.name)で保存する
  const playerRow = findPlayer_(player);
  const canonicalName = playerRow ? playerRow.name : player;

  // 🗑️ まず同プレイヤーの同コース・同カテゴリの既存レコードを削除（上書き方式）
  //    正規の綴りと、渡された綴り(旧データが別綴りで残っている場合)の両方を消す
  const namesToDelete = canonicalName === player ? [canonicalName] : [canonicalName, player];
  let deleteFailed = false;
  namesToDelete.forEach(function (nm) {
    const delRes = UrlFetchApp.fetch(SUPABASE_URL + '/rest/v1/times'
      + '?track_name=eq.' + encodeURIComponent(trackName)
      + '&category=eq.General'
      + '&version=eq.0'                       // 過去バージョンを消さない
      + '&player=eq.' + encodeURIComponent(nm), {
      method: 'DELETE',
      headers: {
        ...supabaseAuthHeaders_(),   // service_role(Script Properties)
      },
      muteHttpExceptions: true
    });
    if (delRes.getResponseCode() >= 300) {
      // 削除に失敗したままINSERTすると同じ選手の行が重複するので、ここで止める
      console.error('Supabase delete failed: HTTP ' + delRes.getResponseCode() + ' ' + delRes.getContentText());
      deleteFailed = true;
    }
  });
  if (deleteFailed) return false;

  // ✍️ 新しいレコードをINSERT
  // rankは暫定で0を入れ、Supabase_Formatted.gs の syncAll() で整合させてもらう想定
  const row = {
    track_name: trackName,
    category:   'General',
    rank:        0,
    player:      canonicalName,
    time:        time,
    video:       proof || '',
    // channel / country は times テーブルに存在しない列(players テーブルで管理)。
    // 送ると PostgREST が 400 で拒否するので入れないこと。引数 country は互換のため残している。
    player_id:   playerRow ? playerRow.id : null,
  };

  const insRes = UrlFetchApp.fetch(SUPABASE_URL + '/rest/v1/times', {
    method: 'POST',
    headers: {
      ...supabaseAuthHeaders_(),   // service_role(Script Properties)
      'Content-Type': 'application/json',
      'Prefer': 'return=minimal',
    },
    payload: JSON.stringify(row),
    muteHttpExceptions: true
  });
  if (insRes.getResponseCode() >= 300) {
    // 直前に既存行を消しているので、失敗は必ずログに残す(呼び出し側は戻り値 false で検知できる)
    console.error('Supabase insert failed for ' + canonicalName + ' @ ' + trackName
      + ': HTTP ' + insRes.getResponseCode() + ' ' + insRes.getContentText());
    return false;
  }
  return true;
}

// Flap記録を flap_times に反映する。同一(コース, 選手)は最速のみ保持し、遅い/同タイムなら何もしない。
function syncFlapToSupabase(player, trackAbbr, time, proof) {
  const trackInfo = resolveTrack_(trackAbbr);
  if (!trackInfo || !trackInfo.key) {
    console.warn("Flap sync skipped: no track mapping for abbr=" + trackAbbr);
    return;
  }
  const playerRow = findPlayer_(player);
  if (!playerRow || playerRow.id == null) {
    console.warn("Flap sync skipped: player not in players table: " + player);
    return;
  }
  const newMs = timeToMs(time);
  if (!(newMs > 0) || newMs >= 999999999) {
    console.warn("Flap sync skipped: invalid time " + time);
    return;
  }

  const base = SUPABASE_URL + '/rest/v1/flap_times';
  const q = '?track_key=eq.' + encodeURIComponent(trackInfo.key) + '&player_id=eq.' + encodeURIComponent(playerRow.id);

  // 既存の自己ベストを確認
  const cur = UrlFetchApp.fetch(base + q + '&select=time_ms', {
    method: 'GET', headers: supabaseAuthHeaders_(), muteHttpExceptions: true
  });
  if (cur.getResponseCode() !== 200) {
    throw new Error('flap lookup failed: HTTP ' + cur.getResponseCode());
  }
  const existing = JSON.parse(cur.getContentText());
  if (existing.length && existing[0].time_ms <= newMs) return;   // 既存のほうが速い/同タイム

  const res = UrlFetchApp.fetch(base + '?on_conflict=track_key,player_id', {
    method: 'POST',
    headers: Object.assign({}, supabaseAuthHeaders_(), {
      'Content-Type': 'application/json',
      'Prefer': 'resolution=merge-duplicates,return=minimal'
    }),
    payload: JSON.stringify({
      track_key: trackInfo.key,
      player_id: playerRow.id,
      time_ms:   newMs,
      video_url: proof || null
    }),
    muteHttpExceptions: true
  });
  if (res.getResponseCode() >= 300) {
    throw new Error('flap upsert failed: HTTP ' + res.getResponseCode() + ' ' + res.getContentText());
  }
}


// Mission / Shroomless の記録をSupabaseに反映する。
// 同一コース・同一プレイヤーでは最速タイムのみ保持する。
function syncCategoryTimeToSupabase(tableName, player, trackAbbr, time, proof) {
  const allowedTables = ["mission_times", "shroomless_times"];
  if (!allowedTables.includes(tableName)) {
    throw new Error("Invalid Supabase table: " + tableName);
  }

  const trackInfo = resolveTrack_(trackAbbr);
  if (!trackInfo || !trackInfo.key) {
    console.warn("Sync skipped: no track mapping for " + trackAbbr);
    return;
  }

  const playerRow = findPlayer_(player);
  if (!playerRow || playerRow.id == null) {
    console.warn("Sync skipped: player not found: " + player);
    return;
  }

  const newMs = timeToMs(time);
  if (!(newMs > 0) || newMs >= 999999999) {
    console.warn("Sync skipped: invalid time " + time);
    return;
  }

  const base = SUPABASE_URL + "/rest/v1/" + tableName;
  const q = "?track_key=eq." + encodeURIComponent(trackInfo.key)
    + "&player_id=eq." + encodeURIComponent(playerRow.id);

  // 既存の自己ベストを確認
  const cur = UrlFetchApp.fetch(base + q + "&select=time_ms", {
    method: "GET",
    headers: supabaseAuthHeaders_(),
    muteHttpExceptions: true
  });

  if (cur.getResponseCode() !== 200) {
    throw new Error(tableName + " lookup failed: HTTP " + cur.getResponseCode()
      + " " + cur.getContentText());
  }

  const existing = JSON.parse(cur.getContentText());
  if (existing.length && existing[0].time_ms <= newMs) return;

  // 新記録をINSERT / UPDATE
  const res = UrlFetchApp.fetch(base + "?on_conflict=track_key,player_id", {
    method: "POST",
    headers: Object.assign({}, supabaseAuthHeaders_(), {
      "Content-Type": "application/json",
      "Prefer": "resolution=merge-duplicates,return=minimal"
    }),
    payload: JSON.stringify({
      track_key: trackInfo.key,
      player_id: playerRow.id,
      time_ms: newMs,
      video_url: proof || null
    }),
    muteHttpExceptions: true
  });

  if (res.getResponseCode() >= 300) {
    throw new Error(tableName + " upsert failed: HTTP "
      + res.getResponseCode() + " " + res.getContentText());
  }
}
