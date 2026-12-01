/**
CTGP-7 Leaderboard: Discord CDN リンク自動リフレッシュャー (version対応版)

times.version による挙動:
  version = 0 (またはNULL/未設定) : 従来どおり Supabase + スプレッドシート(GAS) を更新
  version = 1                    : Supabaseのみ更新。GASへは一切送信しない

※ version 0/1 の混線防止のため、GAS通知は trackName+rank に加えて version も送り、
  同一 trackName+rank が version 1 にも存在する場合は送信をスキップする(後述)。
*/

const DISCORD_REFRESH_ENDPOINT = 'https://discord.com/api/v10/attachments/refresh-urls';
const DISCORD_BATCH_SIZE = 50;

// スプレッドシート(GAS)と同期するのはこのversionのレコードのみ
const SHEET_SYNC_VERSION = 0;
// true: trackName+rank が version 1 にも存在するキーは、GAS側の誤爆を防ぐため送信しない
const SKIP_AMBIGUOUS_SHEET_KEYS = true;

// 記録は手動管理で、リンク更新だけ行うコース(GAS/シートへは通知しない)。DBの track_name を小文字で。
const SHEET_SKIP_TRACKS = new Set([
  'snes_mario_circuit_1',
  'archipelago_avenue',
  'ds_mario_circuit',
  'melody_sanctum',
]);

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(runRefresh(env));
  },

  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const isAuthorizedGet =
      request.method === 'GET' &&
      env.TRIGGER_KEY &&
      url.searchParams.get('key') === env.TRIGGER_KEY;

    if (request.method === 'POST' || isAuthorizedGet) {
      try {
        const result = await runRefresh(env);
        return new Response(JSON.stringify(result, null, 2), {
          headers: { 'content-type': 'application/json' },
        });
      } catch (err) {
        return new Response(JSON.stringify({ error: String(err) }), {
          status: 500,
          headers: { 'content-type': 'application/json' },
        });
      }
    }
    return new Response(
      'CTGP-7 Discord link refresher.\nPOST、または ?key=TRIGGER_KEY 付きのGETで手動実行します。普段はcronで自動実行されます。',
      { status: 200 }
    );
  },
};

async function runRefresh(env) {
  const { SUPABASE_URL, SUPABASE_SERVICE_KEY, DISCORD_BOT_TOKEN } = env;
  if (!SUPABASE_URL || !SUPABASE_SERVICE_KEY || !DISCORD_BOT_TOKEN) {
    throw new Error('必要な環境変数/シークレットが不足しています(SUPABASE_URL / SUPABASE_SERVICE_KEY / DISCORD_BOT_TOKEN)');
  }

  // Flap / Mission / Shroomless は times とは独立に更新する(シート同期はしない)
  const [flapResult, missionResult, shroomlessResult] = await Promise.all([
    runFlapRefresh(env).catch((err) => {
      console.error(`Flap更新失敗: ${err}`);
      return { error: String(err) };
    }),
    runVideoUrlTableRefresh(env, 'mission_times', 'Mission').catch((err) => {
      console.error(`Mission更新失敗: ${err}`);
      return { error: String(err) };
    }),
    runVideoUrlTableRefresh(env, 'shroomless_times', 'Shroomless').catch((err) => {
      console.error(`Shroomless更新失敗: ${err}`);
      return { error: String(err) };
    }),
  ]);

  const rows = await fetchDiscordRows(SUPABASE_URL, SUPABASE_SERVICE_KEY);
  console.log(`Discord CDNリンクを含む行: ${rows.length}件`);
  if (rows.length === 0) {
    return {
      checked: 0, uniqueUrls: 0, refreshed: 0, failedBatches: 0,
      flap: flapResult, mission: missionResult, shroomless: shroomlessResult,
    };
  }

  // 同じURLを複数行が参照していることがあるのでURL単位でまとめる。
  // ※ version 0 と 1 が同じURLを共有していても、Discordへの問い合わせは1回で済む。
  //   返ってくる新URLは「同じ添付ファイル」のものなので、両方の行に入れて正しい。
  //   混線対策は「シートへ渡す対象」の側で行う。
  const urlToIds = new Map();
  const idToRowInfo = new Map(); // id -> { track_name, rank, version }

  for (const row of rows) {
    if (!row.video) continue;
    const version = normalizeVersion(row.version);
    if (!urlToIds.has(row.video)) urlToIds.set(row.video, []);
    urlToIds.get(row.video).push(row.id);
    idToRowInfo.set(row.id, { track_name: row.track_name, rank: row.rank, version });
  }

  const uniqueUrls = [...urlToIds.keys()];
  let failedBatches = 0;
  const errorSamples = [];
  const pendingUpdates = []; // { id, video } ※RPCのシグネチャを変えないためversionは入れない

  for (let i = 0; i < uniqueUrls.length; i += DISCORD_BATCH_SIZE) {
    const batch = uniqueUrls.slice(i, i + DISCORD_BATCH_SIZE);
    let refreshedPairs;
    try {
      refreshedPairs = await refreshBatch(batch, DISCORD_BOT_TOKEN);
    } catch (err) {
      console.error(`バッチ ${i / DISCORD_BATCH_SIZE + 1} でエラー: ${err}`);
      failedBatches++;
      if (errorSamples.length < 5) errorSamples.push(String(err));
      continue;
    } finally {
      if (i + DISCORD_BATCH_SIZE < uniqueUrls.length) await sleep(500);
    }

    for (const { original, refreshed } of refreshedPairs) {
      if (!refreshed || refreshed === original) continue;
      const ids = urlToIds.get(original);
      if (!ids || ids.length === 0) continue;
      for (const id of ids) pendingUpdates.push({ id, video: refreshed });
    }
  }

  // Supabaseへはversion 0/1 どちらも書き込む(id指定なので混線しない)
  let refreshedCount = 0;
  let refreshedV0 = 0;
  let refreshedV1 = 0;
  let dbUpdateFailed = false;
  if (pendingUpdates.length > 0) {
    try {
      await bulkUpdateViaRpc(SUPABASE_URL, SUPABASE_SERVICE_KEY, pendingUpdates);
      refreshedCount = pendingUpdates.length;
      for (const u of pendingUpdates) {
        const v = idToRowInfo.get(u.id)?.version;
        if (v === 1) refreshedV1++;
        else refreshedV0++;
      }
    } catch (err) {
      dbUpdateFailed = true;
      console.error(`Supabase一括更新失敗: ${err}`);
      if (errorSamples.length < 5) errorSamples.push(String(err));
    }
  }

  // ---- スプレッドシート同期(version 0 のみ) ----
  let sheetSyncStatus = 'skipped';
  let sheetSyncDetail = {};

  if (dbUpdateFailed) {
    // DBが更新できていないのにシートだけ新しくするのは絶対にNG
    sheetSyncStatus = 'skipped (DB更新失敗のため)';
  } else if (pendingUpdates.length > 0 && env.APPS_SCRIPT_WEBHOOK_URL && env.APPS_SCRIPT_WEBHOOK_SECRET) {
    // 送信対象のトラックに version 1 の行が同居していないか確認(誤爆防止)
    const candidateTrackNames = [...new Set(
      pendingUpdates
        .map((u) => idToRowInfo.get(u.id))
        .filter((info) => info && info.version === SHEET_SYNC_VERSION && info.track_name != null)
        .map((info) => info.track_name)
    )];

    let ambiguousKeys = new Set();
    let ambiguityCheck = 'ok';
    if (SKIP_AMBIGUOUS_SHEET_KEYS && candidateTrackNames.length > 0) {
      try {
        ambiguousKeys = await fetchVersion1Keys(SUPABASE_URL, SUPABASE_SERVICE_KEY, candidateTrackNames);
      } catch (err) {
        // チェック失敗時は「versionフィールド付きで送る」方針に切り替える(GAS側でversion照合が必須)
        ambiguityCheck = `failed: ${err}`;
        console.error(`version 1 重複チェック失敗(GAS側でのversion照合が必須になります): ${err}`);
      }
    }

    const { sheetUpdates, skippedVersion1, skippedNoInfo, skippedManualTracks, skippedKeys } =
      buildSheetUpdates(pendingUpdates, idToRowInfo, ambiguousKeys);

    sheetSyncDetail = {
      targets: sheetUpdates.length,
      skippedVersion1,
      skippedNoInfo,
      skippedManualTracks,          // 手動管理コースのスキップ数
      skippedKeys: skippedKeys.slice(0, 10),
      ambiguityCheck,
    };

    if (sheetUpdates.length === 0) {
      sheetSyncStatus = 'skipped (version 0 の対象なし)';
    } else {
      try {
        await notifyAppsScript(env.APPS_SCRIPT_WEBHOOK_URL, env.APPS_SCRIPT_WEBHOOK_SECRET, sheetUpdates);
        sheetSyncStatus = `ok (${sheetUpdates.length}件)`;
      } catch (err) {
        console.error(`スプレッドシート同期失敗: ${err}`);
        sheetSyncStatus = `failed: ${err}`;
        if (errorSamples.length < 5) errorSamples.push(String(err));
      }
    }
  }

  const result = {
    checked: rows.length,
    uniqueUrls: uniqueUrls.length,
    refreshed: refreshedCount,
    refreshedV0,
    refreshedV1,
    failedBatches,
    sheetSyncStatus,
    sheetSyncDetail,
    errorSamples,
    flap: flapResult,
    mission: missionResult,
    shroomless: shroomlessResult,
  };
  console.log('完了:', JSON.stringify(result));
  return result;
}

// version の正規化。NULL/未設定/空文字は従来互換で 0 扱い。
function normalizeVersion(v) {
  if (v === null || v === undefined || v === '') return 0;
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function sheetKey(trackName, rank) {
  return `${trackName}::${rank}`;
}

// GASへ渡す更新リストを作る。version 0 以外は絶対に含めない。
// さらに「同じ trackName+rank に複数の version 0 行(異なるURL)がある」場合も、
// どの行のリンクかシート側で特定できないためスキップする。
function buildSheetUpdates(pendingUpdates, idToRowInfo, ambiguousKeys) {
  const byKey = new Map();
  let skippedVersion1 = 0;
  let skippedNoInfo = 0;
  let skippedManualTracks = 0;

  for (const u of pendingUpdates) {
    const info = idToRowInfo.get(u.id);
    if (!info) { skippedNoInfo++; continue; }
    if (info.version !== SHEET_SYNC_VERSION) { skippedVersion1++; continue; }
    if (info.track_name == null || info.rank == null) { skippedNoInfo++; continue; }
    // 手動管理コースはシートに送らない(DBのリンク更新は済んでいる)
    if (SHEET_SKIP_TRACKS.has(String(info.track_name).toLowerCase())) { skippedManualTracks++; continue; }

    const key = sheetKey(info.track_name, info.rank);
    const entry = byKey.get(key);
    if (!entry) {
      byKey.set(key, { trackName: info.track_name, rank: info.rank, newUrl: u.video, conflict: false });
    } else if (entry.newUrl !== u.video) {
      entry.conflict = true;
    }
  }

  const sheetUpdates = [];
  const skippedKeys = [];
  for (const [key, e] of byKey) {
    if (e.conflict) { skippedKeys.push({ key, reason: 'duplicate_version0_rows' }); continue; }
    if (SKIP_AMBIGUOUS_SHEET_KEYS && ambiguousKeys.has(key)) {
      skippedKeys.push({ key, reason: 'same_key_exists_in_version1' });
      continue;
    }
    sheetUpdates.push({ trackName: e.trackName, rank: e.rank, version: SHEET_SYNC_VERSION, newUrl: e.newUrl });
  }
  return { sheetUpdates, skippedVersion1, skippedNoInfo, skippedManualTracks, skippedKeys };
}

// 指定トラック群について、version 1 に存在する trackName+rank の集合を返す。
// ※「Discordリンクを含む行」だけでなく全行を見る必要があるため、専用クエリを投げる。
async function fetchVersion1Keys(supabaseUrl, serviceKey, trackNames) {
  const base = supabaseUrl.replace(/\/+$/, '');
  const list = trackNames.map((n) => `"${String(n).replace(/"/g, '\\"')}"`).join(',');
  const params = `select=track_name,rank&version=eq.1&track_name=in.(${list})`;
  const res = await fetch(`${base}/rest/v1/times?${encodeURIComponent(params).replace(/%3D/g, '=').replace(/%26/g, '&')}`, {
    headers: { apikey: serviceKey, Authorization: `Bearer ${serviceKey}` },
  });
  // ↑クエリの予約文字だけ戻す簡易方式だと壊れやすいので、下のように素直に組む
  return fetchVersion1KeysRaw(base, serviceKey, params, res);
}

async function fetchVersion1KeysRaw(base, serviceKey, params, preRes) {
  // 実装を単純化するためここで組み直す
  const res = await fetch(`${base}/rest/v1/times?${params}`, {
    headers: { apikey: serviceKey, Authorization: `Bearer ${serviceKey}` },
  });
  if (!res.ok) throw new Error(`version 1 キー取得失敗: ${res.status} ${await res.text()}`);
  const rows = await res.json();
  return new Set(rows.map((r) => sheetKey(r.track_name, r.rank)));
}

// Flap(flap_times)のDiscord添付リンクを更新する(シート同期なし・変更なし)
async function runFlapRefresh(env) {
  const { SUPABASE_URL, SUPABASE_SERVICE_KEY, DISCORD_BOT_TOKEN } = env;
  const base = SUPABASE_URL.replace(/\/+$/, '');
  const filter = encodeURIComponent('(video_url.ilike.*cdn.discordapp.com*,video_url.ilike.*media.discordapp.net*)');
  const res = await fetch(`${base}/rest/v1/flap_times?select=id,video_url&or=${filter}`, {
    headers: { apikey: SUPABASE_SERVICE_KEY, Authorization: `Bearer ${serviceKeyHeader(SUPABASE_SERVICE_KEY)}` },
  });
  if (!res.ok) throw new Error(`Flap取得失敗: ${res.status} ${await res.text()}`);
  const rows = await res.json();
  if (rows.length === 0) return { checked: 0, refreshed: 0 };

  const urlToIds = new Map();
  for (const r of rows) {
    if (!urlToIds.has(r.video_url)) urlToIds.set(r.video_url, []);
    urlToIds.get(r.video_url).push(r.id);
  }
  const urls = [...urlToIds.keys()];
  const updates = [];
  let failedBatches = 0;

  for (let i = 0; i < urls.length; i += DISCORD_BATCH_SIZE) {
    const batch = urls.slice(i, i + DISCORD_BATCH_SIZE);
    try {
      const pairs = await refreshBatch(batch, DISCORD_BOT_TOKEN);
      for (const { original, refreshed } of pairs) {
        if (!refreshed || refreshed === original) continue;
        for (const id of urlToIds.get(original) || []) updates.push({ id, video: refreshed });
      }
    } catch (err) {
      console.error(`Flapバッチ ${i / DISCORD_BATCH_SIZE + 1} でエラー: ${err}`);
      failedBatches++;
    }
    if (i + DISCORD_BATCH_SIZE < urls.length) await sleep(500);
  }

  if (updates.length > 0) {
    const r = await fetch(`${base}/rest/v1/rpc/bulk_update_flap_video_urls`, {
      method: 'POST',
      headers: {
        apikey: SUPABASE_SERVICE_KEY,
        Authorization: `Bearer ${SUPABASE_SERVICE_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ updates }),
    });
    if (!r.ok) throw new Error(`Flap一括更新失敗: ${r.status} ${await r.text()}`);
  }
  return { checked: rows.length, refreshed: updates.length, failedBatches };
}

function serviceKeyHeader(key) { return key; }

// Mission / Shroomless (変更なし)
async function runVideoUrlTableRefresh(env, tableName, label) {
  const { SUPABASE_URL, SUPABASE_SERVICE_KEY, DISCORD_BOT_TOKEN } = env;
  const base = SUPABASE_URL.replace(/\/+$/, '');
  const filter = encodeURIComponent('(video_url.ilike.*cdn.discordapp.com*,video_url.ilike.*media.discordapp.net*)');
  const res = await fetch(`${base}/rest/v1/${tableName}?select=id,video_url&or=${filter}`, {
    headers: { apikey: SUPABASE_SERVICE_KEY, Authorization: `Bearer ${SUPABASE_SERVICE_KEY}` },
  });
  if (!res.ok) throw new Error(`${label}取得失敗: ${res.status} ${await res.text()}`);
  const rows = await res.json();
  if (rows.length === 0) return { checked: 0, uniqueUrls: 0, refreshed: 0, failedBatches: 0 };

  const urlToIds = new Map();
  for (const row of rows) {
    if (!row.video_url) continue;
    if (!urlToIds.has(row.video_url)) urlToIds.set(row.video_url, []);
    urlToIds.get(row.video_url).push(row.id);
  }
  const urls = [...urlToIds.keys()];
  const updates = [];
  let failedBatches = 0;
  const errorSamples = [];

  for (let i = 0; i < urls.length; i += DISCORD_BATCH_SIZE) {
    const batch = urls.slice(i, i + DISCORD_BATCH_SIZE);
    try {
      const pairs = await refreshBatch(batch, DISCORD_BOT_TOKEN);
      for (const { original, refreshed } of pairs) {
        if (!refreshed || refreshed === original) continue;
        for (const id of urlToIds.get(original) || []) updates.push({ id, video_url: refreshed });
      }
    } catch (err) {
      console.error(`${label}バッチ ${i / DISCORD_BATCH_SIZE + 1} でエラー: ${err}`);
      failedBatches++;
      if (errorSamples.length < 5) errorSamples.push(String(err));
    }
    if (i + DISCORD_BATCH_SIZE < urls.length) await sleep(500);
  }

  let updated = 0;
  let failedUpdates = 0;
  const concurrency = 10;
  for (let i = 0; i < updates.length; i += concurrency) {
    const chunk = updates.slice(i, i + concurrency);
    const results = await Promise.all(chunk.map(async (update) => {
      const patchRes = await fetch(`${base}/rest/v1/${tableName}?id=eq.${encodeURIComponent(update.id)}`, {
        method: 'PATCH',
        headers: {
          apikey: SUPABASE_SERVICE_KEY,
          Authorization: `Bearer ${SUPABASE_SERVICE_KEY}`,
          'Content-Type': 'application/json',
          Prefer: 'return=minimal',
        },
        body: JSON.stringify({ video_url: update.video_url }),
      });
      if (!patchRes.ok) {
        const message = `${label} id=${update.id}: ${patchRes.status} ${await patchRes.text()}`;
        console.error(message);
        return { ok: false, error: message };
      }
      return { ok: true };
    }));
    for (const result of results) {
      if (result.ok) updated++;
      else {
        failedUpdates++;
        if (errorSamples.length < 5) errorSamples.push(result.error);
      }
    }
  }
  return { checked: rows.length, uniqueUrls: urls.length, refreshed: updated, failedBatches, failedUpdates, errorSamples };
}

// ★ version を追加取得
async function fetchDiscordRows(supabaseUrl, serviceKey) {
  const base = supabaseUrl.replace(/\/+$/, '');
  const url = `${base}/rest/v1/times?select=id,video,track_name,rank,version&video=ilike.*discord*`;
  const res = await fetch(url, {
    headers: { apikey: serviceKey, Authorization: `Bearer ${serviceKey}` },
  });
  if (!res.ok) throw new Error(`Supabase取得失敗: ${res.status} ${await res.text()}`);
  return res.json();
}

async function refreshBatch(urls, botToken, retriesLeft = 3) {
  const res = await fetch(DISCORD_REFRESH_ENDPOINT, {
    method: 'POST',
    headers: { Authorization: `Bot ${botToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ attachment_urls: urls }),
  });
  if (res.status === 429) {
    if (retriesLeft <= 0) throw new Error('Discord APIレート制限: リトライ上限に達しました');
    const retryAfterHeader = res.headers.get('Retry-After') || res.headers.get('retry-after');
    const waitMs = retryAfterHeader ? Math.ceil(parseFloat(retryAfterHeader) * 1000) + 200 : 3000;
    console.log(`429を受信。${waitMs}ms待ってリトライします(残り${retriesLeft}回)`);
    await sleep(waitMs);
    return refreshBatch(urls, botToken, retriesLeft - 1);
  }
  if (!res.ok) throw new Error(`Discord API失敗: ${res.status} ${await res.text()}`);
  const data = await res.json();
  return data.refreshed_urls || [];
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function notifyAppsScript(webhookUrl, secret, updates) {
  const res = await fetch(webhookUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ secret, updates }),
    redirect: 'follow',
  });
  if (!res.ok) throw new Error(`Apps Script Webhook失敗: ${res.status} ${await res.text()}`);
  return res.json();
}

async function bulkUpdateViaRpc(supabaseUrl, serviceKey, updates) {
  const base = supabaseUrl.replace(/\/+$/, '');
  const res = await fetch(`${base}/rest/v1/rpc/bulk_update_video_urls`, {
    method: 'POST',
    headers: {
      apikey: serviceKey,
      Authorization: `Bearer ${serviceKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ updates }), // [{ id, video }] ※versionは送らない(既存RPCと互換)
  });
  if (!res.ok) throw new Error(`Supabase一括更新失敗: ${res.status} ${await res.text()}`);
}
