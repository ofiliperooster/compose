import { createClient } from "@supabase/supabase-js";
import {
  EgressClient,
  EncodedFileOutput,
  EncodedFileType,
  EncodingOptionsPreset,
  S3Upload,
  StreamOutput,
  StreamProtocol,
  WebhookReceiver,
} from "livekit-server-sdk";

type RecordingAction = "prepare" | "start" | "stop" | "status";
type RecordingRequest = { action?: RecordingAction; session_id?: string };
type EgressInfoLike = {
  egressId?: string;
  roomName?: string;
  status?: number;
  error?: string;
  details?: string;
  fileResults?: Array<{ filename?: string; location?: string }>;
  streamResults?: Array<{ url?: string; status?: number; error?: string }>;
};

const EGRESS_STARTING = 0;
const EGRESS_ACTIVE = 1;
const EGRESS_ENDING = 2;
const EGRESS_COMPLETE = 3;
const EGRESS_FAILED = 4;
const EGRESS_ABORTED = 5;
const EGRESS_LIMIT_REACHED = 6;
const TERMINAL_STATUSES = new Set([EGRESS_COMPLETE, EGRESS_FAILED, EGRESS_ABORTED, EGRESS_LIMIT_REACHED]);
const GCORE_INGEST_GRACE_MS = 30_000;

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

function json(body: Record<string, unknown>, status = 200) {
  return Response.json(body, {
    status,
    headers: { ...corsHeaders, "Cache-Control": "no-store" },
  });
}

function requiredEnv(name: string) {
  const value = Deno.env.get(name)?.trim();
  if (!value) throw new Error(`${name} não configurada`);
  return value;
}

function gcoreTestPushUrl(sessionId: string) {
  const testSessionId = Deno.env.get("GCORE_TEST_SESSION_ID")?.trim();
  if (!testSessionId || sessionId !== testSessionId) return null;
  const server = requiredEnv("GCORE_RTMPS_SERVER");
  const streamKey = requiredEnv("GCORE_STREAM_KEY");
  const parsed = new URL(server);
  if (parsed.protocol !== "rtmps:" || !parsed.hostname.endsWith(".gvideo.co") ||
      parsed.username || parsed.password || parsed.search || parsed.hash || !parsed.pathname.endsWith("/in/")) {
    throw new Error("GCORE_RTMPS_SERVER inválido");
  }
  if (/\s/.test(streamKey)) throw new Error("GCORE_STREAM_KEY inválida");
  return `${server}${streamKey}`;
}

type GcoreStream = {
  id: number;
  push_url: string;
  backup_push_url?: string | null;
  token?: string | null;
  iframe_url: string;
  hls_cmaf_url: string;
  live?: boolean;
  backup_live?: boolean;
  active?: boolean;
};

function gcoreAutoEnabled(sessionId: string) {
  if (Deno.env.get("GCORE_AUTO_ENABLED")?.trim().toLowerCase() !== "true") return false;
  if (sessionId === Deno.env.get("GCORE_TEST_SESSION_ID")?.trim()) return false;
  const testSession = Deno.env.get("GCORE_AUTO_TEST_SESSION_ID")?.trim();
  return !testSession || testSession === sessionId;
}

function validateGcoreStream(stream: GcoreStream) {
  const push = new URL(stream.push_url);
  const player = new URL(stream.iframe_url);
  const hls = new URL(stream.hls_cmaf_url);
  if (!Number.isSafeInteger(stream.id) || stream.id <= 0 ||
      !["rtmp:", "rtmps:"].includes(push.protocol) || !push.hostname.endsWith(".gvideo.co") ||
      push.username || push.password ||
      player.protocol !== "https:" ||
      !(player.hostname === "player.gvideo.co" || player.hostname.endsWith(".gvideo.io")) ||
      hls.protocol !== "https:" || !hls.hostname.endsWith(".gvideo.io") ||
      !/^\/cmaf\/[A-Za-z0-9_-]+\/master\.m3u8$/.test(hls.pathname)) {
    throw new Error("A Gcore retornou endereços de transmissão inválidos");
  }
  return {
    pushUrl: safeGcoreIngestUrl(stream.push_url, stream.token, "path"),
    backupPushUrl: safeGcoreIngestUrl(stream.backup_push_url, stream.token, "path"),
    playerUrl: stream.iframe_url,
    hlsUrl: stream.hls_cmaf_url,
  };
}

async function gcoreRequest(path: string, init?: RequestInit) {
  const response = await fetch(`https://api.gcore.com/streaming/streams${path}`, {
    ...init,
    headers: {
      Authorization: `apikey ${requiredEnv("GCORE_API_KEY")}`,
      "Content-Type": "application/json",
    },
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) {
    // The response body can contain the push URL or stream key.
    throw new Error(`A API da Gcore respondeu ${response.status}`);
  }
  return response.json() as Promise<GcoreStream>;
}

async function getOrCreateGcoreStream(admin: ReturnType<typeof serviceClient>, session: { id: string }) {
  const existing = await admin.from("live_gcore_streams")
    .select("stream_id").eq("session_id", session.id).maybeSingle();
  if (existing.error) throw new Error("Não foi possível consultar a transmissão Gcore");
  if (existing.data) {
    return validateGcoreStream(await gcoreRequest(`/${existing.data.stream_id}`));
  }

  const stream = await gcoreRequest("", {
    method: "POST",
    body: JSON.stringify({
      name: `Casa de Isabel ${session.id}`,
      active: true,
      pull: false,
      auto_record: false,
      dvr_enabled: false,
    }),
  });
  const addresses = validateGcoreStream(stream);
  const persisted = await admin.from("live_gcore_streams").insert({
    session_id: session.id,
    stream_id: stream.id,
    player_url: addresses.playerUrl,
    hls_url: addresses.hlsUrl,
  });
  if (persisted.error) {
    // A retry can reuse a concurrently persisted mapping. Avoid returning an
    // unlinked stream, whose player would be invisible to the audience.
    const raced = await admin.from("live_gcore_streams")
      .select("stream_id").eq("session_id", session.id).maybeSingle();
    if (raced.data) return validateGcoreStream(await gcoreRequest(`/${raced.data.stream_id}`));
    throw new Error("Não foi possível vincular a transmissão Gcore à live");
  }
  return addresses;
}

function safeGcoreIngestUrl(value: string, token: string | null | undefined, format: "path" | "query"): string;
function safeGcoreIngestUrl(value: string | null | undefined, token: string | null | undefined, format: "path" | "query"): string | null;
function safeGcoreIngestUrl(value: string | null | undefined, token: string | null | undefined, format: "path" | "query"): string | null {
  if (!value) return null;
  const parsed = new URL(value);
  if (!["rtmp:", "rtmps:"].includes(parsed.protocol) ||
      !parsed.hostname.endsWith(".gvideo.co") || parsed.username || parsed.password ||
      !parsed.pathname.startsWith("/in/")) {
    throw new Error("A Gcore retornou uma URL de ingestão inválida");
  }
  // Gcore documents both /in/stream?token and /in/stream/token. Preserve the
  // API-issued stream name and token; only change their separator.
  const segments = parsed.pathname.split("/").filter(Boolean);
  if (!token || !/^[A-Za-z0-9_-]{8,}$/.test(token) || parsed.hash ||
      (parsed.search && parsed.search.slice(1) !== token) ||
      (segments.length === 3 && segments[2] !== token) ||
      segments.length < 2 || segments.length > 3 || segments[0] !== "in") {
    throw new Error("A Gcore retornou uma chave de ingestão inconsistente");
  }
  parsed.pathname = format === "path" ? `/in/${segments[1]}/${token}` : `/in/${segments[1]}`;
  parsed.search = format === "query" ? `?${token}` : "";
  return parsed.toString().replace(/^rtmp:/i, "rtmps:");
}

async function setGcoreStatus(
  admin: ReturnType<typeof serviceClient>,
  sessionId: string,
  status: "pending" | "active" | "failed" | "ended",
  clearRecovery = false,
) {
  const changes: Record<string, unknown> = { status };
  if (clearRecovery) changes.recovery_after = null;
  const result = await admin.from("live_gcore_streams").update(changes).eq("session_id", sessionId);
  if (result.error) throw result.error;
}

async function reconcileGcoreOutput(
  admin: ReturnType<typeof serviceClient>,
  egress: EgressClient,
  session: { id: string; recording_egress_id: string },
  info: EgressInfoLike,
) {
  if (!gcoreAutoEnabled(session.id) ||
      ![EGRESS_STARTING, EGRESS_ACTIVE].includes(Number(info.status))) return;

  const lookup = await admin.from("live_gcore_streams")
    .select("stream_id,status,recovery_after,recovery_attempts").eq("session_id", session.id).maybeSingle();
  if (lookup.error) throw lookup.error;

  // An Egress stream can fail while the MP4 output and overall Egress stay
  // active. Disable Gcore playback even if its API is temporarily unreachable.
  const gcoreOutputs = (info.streamResults ?? []).filter((output) => {
    if (!output.url) return false;
    try {
      return new URL(output.url).hostname.endsWith(".gvideo.co");
    } catch {
      return false;
    }
  });
  const failedGcoreOutput = gcoreOutputs.some((output) => output.status === 2) &&
    !gcoreOutputs.some((output) => output.status === 0);
  if (lookup.data && failedGcoreOutput && lookup.data.status === "active") {
    await setGcoreStatus(admin, session.id, "failed");
  }

  // The Gcore API may have been unavailable when the recording started.
  if (!lookup.data) {
    const created = await getOrCreateGcoreStream(admin, session);
    const pending = await admin.from("live_gcore_streams").update({
      status: "pending",
      recovery_after: new Date(Date.now() + GCORE_INGEST_GRACE_MS).toISOString(),
    }).eq("session_id", session.id);
    if (pending.error) throw pending.error;
    await egress.updateStream(session.recording_egress_id, [created.pushUrl]);
    return;
  }

  const remote = await gcoreRequest(`/${lookup.data.stream_id}`);
  const primary = validateGcoreStream(remote).pushUrl;
  const primaryQuery = safeGcoreIngestUrl(remote.push_url, remote.token, "query");
  const backup = safeGcoreIngestUrl(remote.backup_push_url, remote.token, "path");
  const backupQuery = safeGcoreIngestUrl(remote.backup_push_url, remote.token, "query");
  const candidates = [primary, primaryQuery, backup, backupQuery]
    .filter((url): url is string => !!url);
  const allowedUrls = new Set(candidates);
  const outputs = (info.streamResults ?? []).filter(
    (output) => !!output.url && allowedUrls.has(output.url),
  );
  // Results can retain an older failed primary after a healthy backup starts.
  const failedOutput = outputs.filter((output) => output.status === 2).at(-1);

  // Gcore's receiving flags are authoritative. After a failover, either
  // destination may be the one supplying the live signal.
  const receiving = remote.live === true || remote.backup_live === true;
  if (receiving) {
    if (lookup.data.status !== "active") await setGcoreStatus(admin, session.id, "active", true);
    return;
  }

  if (lookup.data.status === "pending" && !lookup.data.recovery_after) {
    // A recording can start while the Gcore API is unavailable. In that case
    // the Egress has an empty stream output and needs its first destination.
    // Older sessions also need a fresh deadline after studio preparation.
    const pending = await admin.from("live_gcore_streams").update({
      recovery_after: new Date(Date.now() + GCORE_INGEST_GRACE_MS).toISOString(),
    }).eq("session_id", session.id).is("recovery_after", null);
    if (pending.error) throw pending.error;
    if (!(info.streamResults ?? []).length) {
      await egress.updateStream(session.recording_egress_id, [primary]);
    }
    return;
  }
  const initialSignalTimedOut = lookup.data.status === "pending" &&
    !!lookup.data.recovery_after &&
    Date.now() >= new Date(lookup.data.recovery_after).getTime();
  const signalLost = !!failedOutput ||
    (!receiving && (remote.live === false || remote.backup_live === false) &&
      (["active", "failed"].includes(lookup.data.status) || initialSignalTimedOut));
  if (!signalLost) return;

  // Immediately move viewers back to LiveKit before attempting recovery.
  await setGcoreStatus(admin, session.id, "failed");
  const claim = await admin.rpc("claim_gcore_ingest_recovery", { p_session_id: session.id });
  if (claim.error) throw claim.error;
  if (!claim.data) return;

  // Egress may mask the ingest token in a reported URL. Rotate through the
  // two Gcore-documented token forms, then the backup endpoint, using only
  // the persisted attempt number. Never put the ingest key in the database.
  const attempt = Number(lookup.data.recovery_attempts ?? 0);
  const previousUrl = candidates[attempt % candidates.length];
  const nextUrl = candidates[(attempt + 1) % candidates.length];
  console.warn("Gcore ingest reconnecting", {
    sessionId: session.id,
    streamId: lookup.data.stream_id,
    destination: nextUrl === backup || nextUrl === backupQuery ? "backup" : "primary",
    keyFormat: nextUrl === primary || nextUrl === backup ? "path" : "query",
    primaryLive: remote.live === true,
    backupLive: remote.backup_live === true,
  });
  // Gcore accepts one connection per stream key. Remove the failed output
  // before adding another form of that key; Egress may already have removed it.
  try {
    await egress.updateStream(session.recording_egress_id, [], [previousUrl]);
  } catch {
    // A failed output may already be absent.
  }
  await egress.updateStream(session.recording_egress_id, [nextUrl]);
  // Keep status=failed until a later check confirms Gcore live=true.
  // These URLs contain the ingest token and must never be logged or stored.
}

async function deactivateGcoreStream(admin: ReturnType<typeof serviceClient>, sessionId: string) {
  const lookup = await admin.from("live_gcore_streams")
    .select("stream_id,status").eq("session_id", sessionId).maybeSingle();
  if (lookup.error) throw lookup.error;
  if (!lookup.data || lookup.data.status === "ended") return;
  await gcoreRequest(`/${lookup.data.stream_id}`, {
    method: "PATCH",
    body: JSON.stringify({ stream: { active: false } }),
  });
  await setGcoreStatus(admin, sessionId, "ended");
}

function liveKitHttpUrl(value: string) {
  return value.replace(/^wss:/i, "https:").replace(/^ws:/i, "http:");
}

function publicSupabaseUrl() {
  return (Deno.env.get("SUPABASE_PUBLIC_URL")?.trim() || requiredEnv("SUPABASE_URL"))
    .replace(/\/+$/, "");
}

function publicRecordingUrl(filepath: string) {
  const base = requiredEnv("LIVEKIT_RECORDING_PUBLIC_BASE_URL").replace(/\/+$/, "");
  return `${base}/${filepath.split("/").map(encodeURIComponent).join("/")}`;
}

function recordingState(status = EGRESS_STARTING) {
  if (status === EGRESS_ACTIVE) return "recording";
  if (status === EGRESS_ENDING) return "processing";
  if (status === EGRESS_COMPLETE) return "ready";
  if (status === EGRESS_FAILED || status === EGRESS_ABORTED || status === EGRESS_LIMIT_REACHED) return "failed";
  return "starting";
}

function serviceClient() {
  return createClient(requiredEnv("SUPABASE_URL"), requiredEnv("SUPABASE_SERVICE_ROLE_KEY"), {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

async function persistEgressInfo(info: EgressInfoLike, sessionId?: string) {
  const admin = serviceClient();
  let query = admin
    .from("live_sessions")
    .select("id, status, ended_at, recording_filepath")
    .limit(1);
  if (sessionId) query = query.eq("id", sessionId);
  else if (info.egressId) query = query.eq("recording_egress_id", info.egressId);
  else if (info.roomName) query = query.eq("livekit_room", info.roomName);
  else return null;

  const initialLookup = await query.maybeSingle();
  if (initialLookup.error) throw initialLookup.error;
  let session = initialLookup.data;
  // A start request can succeed in LiveKit while the first database write
  // fails. In that case the webhook carries an egress id that is not linked
  // yet, so recover the session through the (unique) room name.
  if (!session && info.roomName) {
    const fallback = await admin
      .from("live_sessions")
      .select("id, status, ended_at, recording_filepath")
      .eq("livekit_room", info.roomName)
      .limit(1)
      .maybeSingle();
    if (fallback.error) throw fallback.error;
    session = fallback.data;
  }
  if (!session) return null;

  const state = recordingState(info.status);
  const filepath = session.recording_filepath || info.fileResults?.[0]?.filename || null;
  const usesGcore = session.id === Deno.env.get("GCORE_TEST_SESSION_ID")?.trim() ||
    gcoreAutoEnabled(session.id);
  const update: Record<string, unknown> = {
    recording_status: state,
    recording_error: state === "failed"
      ? usesGcore ? "A saída Gcore ou a gravação da live falhou" : (info.error || info.details || "A gravação não foi concluída")
      : null,
  };
  if (info.egressId) update.recording_egress_id = info.egressId;
  if (filepath) update.recording_filepath = filepath;
  if (state === "ready" && filepath) {
    update.recording_url = publicRecordingUrl(filepath);
    // O estado inicial já é false. Não altere aqui: depois que o admin publicar,
    // um webhook repetido não pode ocultar novamente a gravação dos alunos.
  } else if (state === "failed") {
    update.recording_available = false;
    if (usesGcore) {
      const disabled = await admin.from("live_gcore_streams")
        .update({ status: "failed" }).eq("session_id", session.id);
      if (disabled.error) console.error("Could not disable failed Gcore playback", disabled.error.code);
    }
    // A Gcore/Egress failure leaves the LiveKit publisher online so viewers
    // can fall back to the origin. For recordings without Gcore, keep the
    // existing behavior of ending a failed session.
    if (!usesGcore && ["scheduled", "ready", "live"].includes(session.status)) {
      update.status = "ended";
      update.ended_at = session.ended_at || new Date().toISOString();
    }
  }

  const result = await admin
    .from("live_sessions")
    .update(update)
    .eq("id", session.id)
    .select("*")
    .single();
  if (result.error) throw result.error;
  return result.data;
}

async function handleWebhook(req: Request, apiKey: string, apiSecret: string) {
  const rawBody = await req.text();
  const authorization = req.headers.get("Authorization") || req.headers.get("Authorize") || undefined;
  const event = await new WebhookReceiver(apiKey, apiSecret).receive(rawBody, authorization) as unknown as {
    event?: string;
    egressInfo?: EgressInfoLike;
  };
  if (event.egressInfo && event.event?.startsWith("egress_")) {
    const session = await persistEgressInfo(event.egressInfo);
    if (session && event.event === "egress_updated" && session.status === "live" &&
        session.recording_egress_id && gcoreAutoEnabled(session.id)) {
      try {
        const egress = new EgressClient(liveKitHttpUrl(requiredEnv("LIVEKIT_URL")), apiKey, apiSecret);
        await reconcileGcoreOutput(serviceClient(), egress, {
          id: session.id,
          recording_egress_id: session.recording_egress_id,
        }, event.egressInfo);
      } catch {
        // SDK errors can include the RTMP URL, which contains the ingest token.
        console.error("Gcore ingest recovery failed after egress update");
      }
    }
    if (session && event.event === "egress_ended") {
      try {
        await deactivateGcoreStream(serviceClient(), session.id);
      } catch {
        console.error("Gcore deactivation will need a retry");
      }
    }
  }
  return json({ received: true });
}

async function authorizeStaff(req: Request) {
  const authorization = req.headers.get("Authorization");
  if (!authorization) throw new Error("Não autorizado");
  const supabase = createClient(requiredEnv("SUPABASE_URL"), requiredEnv("SUPABASE_ANON_KEY"), {
    global: { headers: { Authorization: authorization } },
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const token = authorization.replace(/^Bearer\s+/i, "");
  const { data: { user }, error: userError } = await supabase.auth.getUser(token);
  if (userError || !user) throw new Error("Não autorizado");
  const [{ data: profile, error: profileError }, panelAccess] = await Promise.all([
    supabase.from("profiles").select("role").eq("id", user.id).maybeSingle(),
    serviceClient().from("admin_accounts").select("user_id").eq("user_id", user.id).eq("active", true).maybeSingle(),
  ]);
  if (profileError) console.error("Profile lookup failed", profileError);
  if (panelAccess.error) console.error("Panel access lookup failed", panelAccess.error);
  const isLegacyStaff = profile?.role === "admin" || profile?.role === "support";
  if (!isLegacyStaff && !panelAccess.data) throw new Error("Apenas a equipe pode controlar gravações");
  return user;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  try {
    if (req.method !== "POST") return json({ error: "Método não permitido" }, 405);

    const apiKey = requiredEnv("LIVEKIT_API_KEY");
    const apiSecret = requiredEnv("LIVEKIT_API_SECRET");
    if (new URL(req.url).searchParams.get("webhook") === "1") {
      return await handleWebhook(req, apiKey, apiSecret);
    }

    await authorizeStaff(req);
    const body = await req.json() as RecordingRequest;
    if (!body.session_id || !body.action) return json({ error: "Ação ou sessão inválida" }, 400);

    const admin = serviceClient();
    const { data: session, error: sessionError } = await admin
      .from("live_sessions")
      .select("*")
      .eq("id", body.session_id)
      .maybeSingle();
    if (sessionError || !session?.livekit_room) return json({ error: "Live não encontrada" }, 404);

    if (body.action === "prepare") {
      if (!["scheduled", "ready", "live"].includes(session.status)) {
        return json({ error: "Esta Live não pode ser preparada" }, 409);
      }
      if (gcoreAutoEnabled(session.id)) {
        // Provision before the publisher starts, giving a newly created
        // ingest endpoint time to become available while the studio is set up.
        await getOrCreateGcoreStream(admin, session);
      }
      return json({ prepared: true });
    }

    const egress = new EgressClient(
      liveKitHttpUrl(requiredEnv("LIVEKIT_URL")),
      apiKey,
      apiSecret,
    );

    if (body.action === "start") {
      if (session.recording_status === "failed" && session.recording_egress_id) {
        return json({
          error: "A gravação desta live falhou e a transmissão foi encerrada. Crie uma nova live para tentar novamente.",
          session,
        }, 409);
      }
      if (["starting", "recording"].includes(session.recording_status) && session.recording_egress_id) {
        const activeItems = await egress.listEgress({ egressId: session.recording_egress_id });
        const activeInfo = activeItems[0] as EgressInfoLike | undefined;
        if (activeInfo) await persistEgressInfo(activeInfo, session.id);
        if (activeInfo && [EGRESS_STARTING, EGRESS_ACTIVE].includes(Number(activeInfo.status))) {
          const { data: refreshed } = await admin.from("live_sessions").select("*").eq("id", session.id).single();
          return json({ session: refreshed ?? session, reused: true });
        }
        if (activeInfo && Number(activeInfo.status) === EGRESS_ENDING) {
          const { data: refreshed } = await admin.from("live_sessions").select("*").eq("id", session.id).single();
          return json({ error: "A gravação anterior ainda está sendo processada", session: refreshed }, 409);
        }
        if (activeInfo && TERMINAL_STATUSES.has(Number(activeInfo.status))) {
          const { data: refreshed } = await admin.from("live_sessions").select("*").eq("id", session.id).single();
          const completed = refreshed?.recording_status === "ready";
          return json({
            error: completed
              ? "Esta sessão já possui uma gravação concluída; crie uma nova live para iniciar outro arquivo"
              : "A gravação desta live terminou com falha. O vínculo foi preservado para auditoria; crie uma nova live para tentar novamente.",
            session: refreshed ?? session,
          }, 409);
        }
      }
      if (["processing", "ready"].includes(session.recording_status)) {
        return json({ error: "Esta sessão já possui uma gravação encerrada; crie uma nova live para iniciar outro arquivo" }, 409);
      }
      if (!["scheduled", "ready", "live"].includes(session.status)) {
        return json({ error: "O estúdio ainda não está preparado" }, 409);
      }

      // Preserve the existing pilot stream. API mode creates its own stream
      // only after the atomic recording claim succeeds.
      const pilotPushUrl = gcoreTestPushUrl(session.id);

      const filepath = `lives/${session.id}/${Date.now()}.mp4`;
      const { data: claimed, error: claimError } = await admin.rpc("claim_live_recording_start", {
        p_session_id: session.id,
        p_filepath: filepath,
      });
      if (claimError) throw new Error(`Não foi possível reservar a gravação: ${claimError.message}`);
      if (!claimed) {
        const { data: refreshed } = await admin.from("live_sessions").select("*").eq("id", session.id).single();
        return json({ error: "Outra aba já está iniciando ou finalizando a gravação", session: refreshed }, 409);
      }

      let startedEgressId: string | undefined;
      let gcorePushUrl: string | null = pilotPushUrl;
      let gcoreBackupPushUrl: string | null = null;
      try {
        if (!gcorePushUrl && gcoreAutoEnabled(session.id)) {
          try {
            const addresses = await getOrCreateGcoreStream(admin, session);
            gcorePushUrl = addresses.pushUrl;
            gcoreBackupPushUrl = addresses.backupPushUrl;
          } catch (gcoreError) {
            // A Gcore API outage must not prevent the LiveKit room and MP4
            // recording from starting. Viewers will use the LiveKit route.
            console.error("Gcore setup unavailable; continuing on LiveKit", gcoreError);
          }
        }
        const output = new EncodedFileOutput({
          fileType: EncodedFileType.MP4,
          filepath,
          output: {
            case: "s3",
            value: new S3Upload({
              accessKey: requiredEnv("LIVEKIT_RECORDING_S3_ACCESS_KEY"),
              secret: requiredEnv("LIVEKIT_RECORDING_S3_SECRET_KEY"),
              region: Deno.env.get("LIVEKIT_RECORDING_S3_REGION")?.trim() || "us-east-1",
              endpoint: Deno.env.get("LIVEKIT_RECORDING_S3_ENDPOINT")?.trim() || "",
              bucket: requiredEnv("LIVEKIT_RECORDING_S3_BUCKET"),
              forcePathStyle: Deno.env.get("LIVEKIT_RECORDING_S3_FORCE_PATH_STYLE")?.trim().toLowerCase() !== "false",
              contentDisposition: "inline",
            }),
          },
        });
        // Egress runs outside the Supabase Compose network, so it cannot call
        // the internal `http://kong:8000` URL used by Edge Functions. Always
        // prefer the externally reachable Supabase domain for callbacks.
        const webhookUrl = `${publicSupabaseUrl()}/functions/v1/livekit-egress?webhook=1`;
        if (gcorePushUrl) {
          const ingest = new URL(gcorePushUrl);
          console.info("Gcore Egress output configured", {
            sessionId: session.id,
            host: ingest.hostname,
            protocol: ingest.protocol,
            hasAuthentication: !!ingest.search || ingest.pathname.split("/").filter(Boolean).length > 2,
            backupConfigured: !!gcoreBackupPushUrl,
          });
        }
        if (gcorePushUrl && !pilotPushUrl) {
          // The stream may have been created well before the professor clicked
          // Start. The grace period must begin with the actual ingest attempt.
          const pending = await admin.from("live_gcore_streams").update({
            status: "pending",
            recovery_after: new Date(Date.now() + GCORE_INGEST_GRACE_MS).toISOString(),
          }).eq("session_id", session.id);
          if (pending.error) throw pending.error;
        }
        const stream = (gcorePushUrl || gcoreAutoEnabled(session.id)) ? new StreamOutput({
          protocol: StreamProtocol.RTMP,
          // Match the working single-destination pilot. The backup is added
          // only if the primary loses signal.
          urls: gcorePushUrl ? [gcorePushUrl] : [],
        }) : undefined;
        const info = await egress.startRoomCompositeEgress(session.livekit_room, { file: output, stream }, {
          layout: "single-speaker",
          encodingOptions: EncodingOptionsPreset.H264_720P_30,
          audioOnly: false,
          videoOnly: false,
          webhooks: [{ url: webhookUrl, signingKey: apiKey }],
        });
        startedEgressId = info.egressId;
        const result = await admin.from("live_sessions").update({
          recording_status: recordingState(info.status),
          recording_egress_id: info.egressId,
          recording_filepath: filepath,
          recording_error: null,
        }).eq("id", session.id).select("*").single();
        if (result.error) throw result.error;
        return json({ session: result.data, egress_id: info.egressId });
      } catch (error) {
        let recoveryPersisted = false;
        let recoveryInfo: EgressInfoLike | undefined;
        if (startedEgressId) {
          try {
            recoveryInfo = await egress.stopEgress(startedEgressId) as EgressInfoLike;
            recoveryInfo.egressId ||= startedEgressId;
            recoveryInfo.roomName ||= session.livekit_room;
            await persistEgressInfo(recoveryInfo, session.id);
            recoveryPersisted = true;
          } catch (stopError) {
            console.error("Não foi possível interromper a gravação após falha de persistência", stopError);
          }
        }
        if (!recoveryPersisted) {
          const repair = await admin.from("live_sessions").update({
            // Preserve the association even when LiveKit could not be reached
            // for the compensating stop. The webhook/status action can then
            // finish reconciling the real terminal state.
            recording_status: startedEgressId ? recordingState(recoveryInfo?.status ?? EGRESS_ENDING) : "failed",
            recording_egress_id: startedEgressId ?? null,
            recording_filepath: filepath,
            recording_error: gcorePushUrl ? "Não foi possível iniciar a saída Gcore da live" : error instanceof Error ? error.message : "Não foi possível iniciar a gravação",
          }).eq("id", session.id);
          if (repair.error) {
            console.error("Não foi possível preservar o vínculo da gravação", repair.error);
          }
        }
        if (gcorePushUrl) throw new Error("Não foi possível iniciar a saída Gcore da live");
        throw error;
      }
    }

    if (!session.recording_egress_id) {
      if (body.action === "stop") {
        return json({ error: "A live não possui uma gravação automática ativa" }, 409);
      }
      return json({ session, skipped: true });
    }

    let info: EgressInfoLike | undefined;
    if (body.action === "stop" && ["starting", "recording"].includes(session.recording_status)) {
      info = await egress.stopEgress(session.recording_egress_id);
      await persistEgressInfo(info, session.id);
    }

    for (let attempt = 0; attempt < (body.action === "stop" ? 6 : 1); attempt += 1) {
      const items = await egress.listEgress({ egressId: session.recording_egress_id });
      info = items[0] as EgressInfoLike | undefined;
      if (info) await persistEgressInfo(info, session.id);
      if (!info || TERMINAL_STATUSES.has(Number(info.status))) break;
      await new Promise((resolve) => setTimeout(resolve, 1_000));
    }

    if (body.action === "status" && session.status !== "ended" &&
        info && [EGRESS_STARTING, EGRESS_ACTIVE].includes(Number(info.status))) {
      try {
        await reconcileGcoreOutput(admin, egress, {
          id: session.id,
          recording_egress_id: session.recording_egress_id,
        }, info);
      } catch {
        console.error("Gcore ingest recovery failed");
      }
    }
    if (body.action === "status" && session.status === "ended") {
      try {
        await deactivateGcoreStream(admin, session.id);
      } catch {
        console.error("Gcore deactivation will need a retry");
      }
    }

    const { data: updated } = await admin.from("live_sessions").select("*").eq("id", session.id).single();
    if (body.action === "stop") {
      const { data: ended, error: endError } = await admin.from("live_sessions").update({
        status: "ended",
        ended_at: session.ended_at || new Date().toISOString(),
      }).eq("id", session.id).select("*").single();
      if (endError) throw endError;
      try {
        await deactivateGcoreStream(admin, session.id);
      } catch {
        // Ending the LiveKit session must not depend on the Gcore API.
        console.error("Gcore deactivation will need a retry");
      }
      const ready = ended?.recording_status === "ready" && !!ended?.recording_filepath && !!ended?.recording_url;
      return json({
        session: ended,
        egress_status: info?.status ?? null,
        processing: !ready && ended?.recording_status !== "failed",
      }, ready || ended?.recording_status === "failed" ? 200 : 202);
    }
    return json({ session: updated, egress_status: info?.status ?? null });
  } catch (error) {
    console.error("livekit-egress failed", error);
    const message = error instanceof Error ? error.message : "Não foi possível controlar a gravação";
    const status = /Não autorizado|Apenas a equipe/.test(message) ? 403 : 500;
    return json({ error: message }, status);
  }
});
