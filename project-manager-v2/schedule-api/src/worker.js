const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, X-TAPD-Webhook-Token",
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" },
  });
}

function safeEqual(a = "", b = "") {
  if (a.length !== b.length) return false;
  let out = 0;
  for (let i = 0; i < a.length; i++) out |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return out === 0;
}

function authorized(request, env) {
  const token = (request.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  return !!env.TEAM_ACCESS_TOKEN && safeEqual(token, env.TEAM_ACCESS_TOKEN);
}

function normalizeStory(item, workspaceId) {
  const s = item?.Story || item || {};
  if (!s.id) return null;
  const title = String(s.name || "");
  const owner = String(s.owner || s.current_owner || "");
  const module = String(s.module || s.custom_field_one || s.custom_field_two || s.category_id || "未归类");
  const text = title.toLowerCase();
  const stage = /交互案/.test(title) ? "交互"
    : /视觉设计/.test(title) ? "视觉"
    : /还原/.test(title) ? "还原"
    : /动效/.test(title) ? "动效" : "其他";
  return {
    id: String(s.id),
    workspaceId,
    title,
    owner,
    module,
    stage,
    status: String(s.status || ""),
    begin: String(s.begin || ""),
    due: String(s.due || ""),
    effort: s.effort == null ? null : String(s.effort),
    remain: s.remain == null ? null : String(s.remain),
    progress: s.progress == null ? null : String(s.progress),
    parentId: s.parent_id == null ? "" : String(s.parent_id),
    modified: String(s.modified || ""),
    url: s.id ? `https://www.tapd.cn/${workspaceId}/prong/stories/view/${s.id}` : "",
    raw: JSON.stringify(s),
  };
}

async function tapdGet(path, params, env) {
  const url = new URL(`${env.TAPD_API_BASE || "https://apiv2.tapd.woa.com"}${path}`);
  Object.entries(params).forEach(([k, v]) => url.searchParams.set(k, String(v)));
  const credentials = btoa(`${env.TAPD_API_USER}:${env.TAPD_API_TOKEN}`);
  const response = await fetch(url, {
    headers: { Authorization: `Basic ${credentials}`, Accept: "application/json" },
  });
  const body = await response.text();
  if (!response.ok) throw new Error(`TAPD API ${response.status}: ${body.slice(0, 300)}`);
  const parsed = JSON.parse(body);
  if (parsed?.status !== 1) throw new Error(parsed?.info || "TAPD API 返回失败");
  return Array.isArray(parsed.data) ? parsed.data : parsed.data ? [parsed.data] : [];
}

async function syncWorkspace(workspaceId, env) {
  let page = 1;
  let total = 0;
  const fields = "id,name,owner,status,created,modified,module,custom_field_one,custom_field_two,category_id,workitem_type_id,parent_id,children_id,priority,description,progress,effort,effort_completed,remain,begin,due,step";
  while (page <= 50) {
    const batch = await tapdGet("/stories", {
      workspace_id: workspaceId, limit: 200, page, fields,
    }, env);
    if (!batch.length) break;
    for (const item of batch) {
      const record = normalizeStory(item, workspaceId);
      if (!record) continue;
      await env.DB.prepare(`
        INSERT INTO tapd_items
          (workspace_id, tapd_id, title, owner, module, stage, status, begin_date, due_date,
           effort, remain, progress, parent_id, modified, tapd_url, raw_json, synced_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
        ON CONFLICT(workspace_id, tapd_id) DO UPDATE SET
          title=excluded.title, owner=excluded.owner, module=excluded.module, stage=excluded.stage,
          status=excluded.status, begin_date=excluded.begin_date, due_date=excluded.due_date,
          effort=excluded.effort, remain=excluded.remain, progress=excluded.progress,
          parent_id=excluded.parent_id, modified=excluded.modified, tapd_url=excluded.tapd_url,
          raw_json=excluded.raw_json, synced_at=datetime('now')
      `).bind(
        record.workspaceId, record.id, record.title, record.owner, record.module, record.stage,
        record.status, record.begin, record.due, record.effort, record.remain, record.progress,
        record.parentId, record.modified, record.url, record.raw,
      ).run();
      total++;
    }
    if (batch.length < 200) break;
    page++;
  }
  await env.DB.prepare(
    "INSERT INTO sync_runs (workspace_id, item_count, status, finished_at) VALUES (?, ?, 'success', datetime('now'))"
  ).bind(workspaceId, total).run();
  return { workspaceId, count: total };
}

async function handleSync(env) {
  if (!env.TAPD_WORKSPACE_IDS || !env.TAPD_API_USER || !env.TAPD_API_TOKEN) {
    throw new Error("缺少 TAPD_WORKSPACE_IDS / TAPD_API_USER / TAPD_API_TOKEN 配置");
  }
  const ids = env.TAPD_WORKSPACE_IDS.split(/[;,]/).map(x => x.trim()).filter(Boolean);
  const results = [];
  for (const id of ids) results.push(await syncWorkspace(id, env));
  return results;
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") return new Response(null, { headers: corsHeaders });
    const url = new URL(request.url);
    try {
      if (url.pathname === "/api/health") {
        return json({ ok: true, service: "ux-schedule-api", time: new Date().toISOString() });
      }
      if (url.pathname === "/api/webhook" && request.method === "POST") {
        if (!env.TAPD_WEBHOOK_TOKEN || !safeEqual(request.headers.get("X-TAPD-Webhook-Token") || "", env.TAPD_WEBHOOK_TOKEN)) {
          return json({ error: "Webhook unauthorized" }, 401);
        }
        const payload = await request.json().catch(() => ({}));
        await env.DB.prepare("INSERT INTO webhook_events (payload_json, received_at) VALUES (?, datetime('now'))")
          .bind(JSON.stringify(payload)).run();
        return json({ accepted: true, message: "事件已接收；全量同步由定时任务执行" }, 202);
      }
      if (!authorized(request, env)) return json({ error: "Unauthorized" }, 401);

      if (url.pathname === "/api/schedule" && request.method === "GET") {
        const module = url.searchParams.get("module");
        const owner = url.searchParams.get("owner");
        const stage = url.searchParams.get("stage");
        const conditions = [];
        const values = [];
        if (module) { conditions.push("module = ?"); values.push(module); }
        if (owner) { conditions.push("owner = ?"); values.push(owner); }
        if (stage) { conditions.push("stage = ?"); values.push(stage); }
        const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
        const { results } = await env.DB.prepare(
          `SELECT workspace_id, tapd_id, title, owner, module, stage, status, begin_date, due_date,
            effort, remain, progress, parent_id, modified, tapd_url, synced_at
           FROM tapd_items ${where} ORDER BY owner, begin_date, due_date`
        ).bind(...values).all();
        return json({ items: results || [], count: results?.length || 0 });
      }

      if (url.pathname === "/api/summary" && request.method === "GET") {
        const [people, modules, stages, lastSync] = await Promise.all([
          env.DB.prepare("SELECT owner, COUNT(*) AS task_count FROM tapd_items WHERE owner <> '' GROUP BY owner ORDER BY task_count DESC").all(),
          env.DB.prepare("SELECT module, COUNT(*) AS task_count FROM tapd_items GROUP BY module ORDER BY task_count DESC").all(),
          env.DB.prepare("SELECT stage, COUNT(*) AS task_count FROM tapd_items GROUP BY stage ORDER BY task_count DESC").all(),
          env.DB.prepare("SELECT workspace_id, item_count, status, finished_at FROM sync_runs ORDER BY id DESC LIMIT 1").first(),
        ]);
        return json({ people: people.results || [], modules: modules.results || [], stages: stages.results || [], lastSync });
      }


      if (url.pathname === "/api/capacities" && request.method === "GET") {
        const { results } = await env.DB.prepare(
          "SELECT owner, stage, days_per_week, availability_ratio, capacity_factor, updated_at FROM resource_capacity ORDER BY owner, stage"
        ).all();
        return json({ capacities: results || [] });
      }

      if (url.pathname === "/api/capacities" && request.method === "POST") {
        const body = await request.json();
        if (!Array.isArray(body?.capacities)) return json({ error: "capacities 必须是数组" }, 400);
        const statements = [];
        for (const item of body.capacities) {
          const owner = String(item?.owner || "").trim();
          const stage = String(item?.stage || "").trim();
          if (!owner || !stage) return json({ error: "每条产能配置都必须包含 owner 和 stage" }, 400);
          const days = Number(item.days_per_week ?? 5);
          const ratio = Number(item.availability_ratio ?? 0.8);
          const factor = Number(item.capacity_factor ?? 1);
          if (![days, ratio, factor].every(Number.isFinite) || days < 0 || days > 7 || ratio < 0 || ratio > 1 || factor <= 0 || factor > 2) {
            return json({ error: "产能参数超出范围：days_per_week 0-7、availability_ratio 0-1、capacity_factor 0-2" }, 400);
          }
          statements.push(env.DB.prepare(`
            INSERT INTO resource_capacity (owner, stage, days_per_week, availability_ratio, capacity_factor, updated_at)
            VALUES (?, ?, ?, ?, ?, datetime('now'))
            ON CONFLICT(owner, stage) DO UPDATE SET
              days_per_week=excluded.days_per_week,
              availability_ratio=excluded.availability_ratio,
              capacity_factor=excluded.capacity_factor,
              updated_at=datetime('now')
          `).bind(owner, stage, days, ratio, factor));
        }
        if (statements.length) await env.DB.batch(statements);
        return json({ saved: statements.length });
      }
\n      if (url.pathname === "/api/sync" && request.method === "POST") {
        return json({ runs: await handleSync(env) });
      }
      return json({ error: "Not found" }, 404);
    } catch (error) {
      return json({ error: error instanceof Error ? error.message : String(error) }, 500);
    }
  },

  async scheduled(_event, env, ctx) {
    ctx.waitUntil(handleSync(env).catch(async error => {
      await env.DB.prepare("INSERT INTO sync_runs (workspace_id, item_count, status, error, finished_at) VALUES ('*', 0, 'failed', ?, datetime('now'))")
        .bind(error instanceof Error ? error.message : String(error)).run();
    }));
  },
};
