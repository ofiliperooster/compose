import { hotmartFetch } from "../hotmart-auth/request-queue.ts";
import { createClient, type User } from "npm:@supabase/supabase-js@2.114.0";
import { extractHotmartCohort } from "../hotmart-auth/cohort.ts";
import { cancelledStatuses, compareSubscriptionPeriods, currentStatuses, isSubscriptionEligible, subscriptionPeriod } from "../hotmart-auth/subscription-period.ts";

type AccessRequest = { email?: string; first_access?: boolean };
type HotmartSubscription = {
  status?: string;
  transaction?: string;
  subscriber_code?: string;
  subscription_id?: number | string;
  accession_date?: number | string;
  date_next_charge?: number | string;
  subscriber?: { email?: string; name?: string; ucode?: string };
  plan?: { name?: string };
  product?: { id?: number | string };
};
type HotmartProduct = {
  id?: number | string;
  name?: string;
};
type EligibilityLookup = {
  matches: Array<{ subscription: HotmartSubscription; productId: string }>;
  productIds: string[];
  source: "hotmart";
};
type ManualAccessGrant = {
  email: string;
  product_id: string;
  cohort_number: number;
  full_name: string | null;
};
type CourtesyAccessGrant = {
  email: string;
  access_expires_at: string;
  created_at: string;
};

const DEFAULT_ACCESS_PRODUCT_NAMES = [
  "Casa de Isabel - Ensino e cuidado",
  "Casa de Isabel - Tornando-se uma mentora",
];
let accessProductCache: { ids: string[]; expiresAt: number } | null = null;
const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function json(body: Record<string, unknown>, status = 200) {
  return Response.json(body, { status, headers: { ...corsHeaders, "Cache-Control": "no-store" } });
}

function requiredEnv(name: string) {
  const value = Deno.env.get(name)?.trim();
  if (!value) throw new Error(`${name} não configurada`);
  return value;
}


function serviceClient() {
  return createClient(requiredEnv("SUPABASE_URL"), requiredEnv("SUPABASE_SERVICE_ROLE_KEY"), {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

async function fetchWithTimeout(input: string | URL, init: RequestInit, timeoutMs = 15_000) {
  return hotmartFetch(input, init, timeoutMs, async (pauseMs = 0) => {
    const { data, error } = await serviceClient().rpc("reserve_hotmart_request", { p_pause_ms: pauseMs });
    if (error || typeof data !== "number") throw new Error("hotmart_queue_unavailable");
    return data;
  });
}

async function hotmartAccessToken() {
  const url = new URL("https://api-sec-vlc.hotmart.com/security/oauth/token");
  url.searchParams.set("grant_type", "client_credentials");
  url.searchParams.set("client_id", requiredEnv("HOTMART_CLIENT_ID"));
  url.searchParams.set("client_secret", requiredEnv("HOTMART_CLIENT_SECRET"));
  const response = await fetchWithTimeout(url, {
    method: "POST",
    headers: {
      Authorization: `Basic ${requiredEnv("HOTMART_BASIC_TOKEN").replace(/^Basic\s+/i, "")}`,
      "Content-Type": "application/json",
    },
  });
  if (!response.ok) throw new Error(`Hotmart OAuth ${response.status}`);
  const payload = await response.json() as { access_token?: string };
  if (!payload.access_token) throw new Error("Hotmart OAuth sem access_token");
  return payload.access_token;
}

function normalizedProductName(value: string) {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function configuredProductIds() {
  const raw = [
    Deno.env.get("HOTMART_ACCESS_PRODUCT_IDS"),
    Deno.env.get("HOTMART_PRODUCT_IDS"),
    Deno.env.get("HOTMART_PRODUCT_ID"),
  ].filter(Boolean).join(",");
  return [...new Set(raw.split(",").map((value) => value.trim()).filter(Boolean))];
}

async function accessProductIds(accessToken: string) {
  if (accessProductCache && accessProductCache.expiresAt > Date.now()) return accessProductCache.ids;

  const ids = new Set(configuredProductIds());
  const configuredNames = Deno.env.get("HOTMART_ACCESS_PRODUCT_NAMES")
    ?.split("|")
    .map((value) => value.trim())
    .filter(Boolean);
  const acceptedNames = new Set((configuredNames?.length ? configuredNames : DEFAULT_ACCESS_PRODUCT_NAMES).map(normalizedProductName));
  let pageToken: string | null = null;

  for (let page = 0; page < 20; page += 1) {
    const url = new URL("https://developers.hotmart.com/products/api/v1/products");
    url.searchParams.set("max_results", "50");
    if (pageToken) url.searchParams.set("page_token", pageToken);
    const response = await fetchWithTimeout(url, {
      headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
    });
    if (!response.ok) throw new Error(`Hotmart products ${response.status}`);
    const payload = await response.json() as {
      items?: HotmartProduct[];
      page_info?: { next_page_token?: string | null };
    };
    for (const product of payload.items ?? []) {
      if (product.id != null && product.name && acceptedNames.has(normalizedProductName(product.name))) {
        ids.add(String(product.id));
      }
    }
    pageToken = payload.page_info?.next_page_token ?? null;
    if (!pageToken) break;
  }

  const resolved = [...ids];
  if (!resolved.length) throw new Error("Nenhum produto de acesso da Casa de Isabel foi encontrado");
  accessProductCache = { ids: resolved, expiresAt: Date.now() + 10 * 60 * 1000 };
  return resolved;
}

type SubscriptionPurchase = { transaction?: string; status?: string; approved_date?: number; recurrency_number?: number };

async function latestPaidPurchase(accessToken: string, subscription: HotmartSubscription) {
  if (!subscription.subscriber_code) throw new Error("Assinatura Hotmart sem código de assinante");
  const url = new URL("https://developers.hotmart.com/payments/api/v1/subscriptions/" +
    encodeURIComponent(subscription.subscriber_code) + "/purchases");
  const response = await fetchWithTimeout(url, { headers: { Authorization: "Bearer " + accessToken } });
  if (!response.ok) throw new Error("Hotmart purchases " + response.status);
  const purchases = await response.json() as SubscriptionPurchase[];
  if (!Array.isArray(purchases)) throw new Error("Resposta de compras Hotmart inválida");
  const relevant = new Set(["APPROVED", "COMPLETE", "PARTIALLY_REFUNDED", "REFUNDED", "CHARGEBACK"]);
  return purchases.filter((item) => item.transaction && relevant.has(item.status ?? ""))
    .sort((a, b) => Number(b.recurrency_number ?? 0) - Number(a.recurrency_number ?? 0)
      || Number(b.approved_date ?? 0) - Number(a.approved_date ?? 0))[0];
}

async function liveEligibleSubscription(admin: ReturnType<typeof serviceClient>, email: string): Promise<EligibilityLookup> {
  const accessToken = await hotmartAccessToken();
  const productIds = await accessProductIds(accessToken);
  const matches: EligibilityLookup["matches"] = [];
  for (const productId of productIds) {
    let pageToken: string | null = null;
    const eligible: HotmartSubscription[] = [];
    for (let page = 0; page < 10; page += 1) {
      const url = new URL("https://developers.hotmart.com/payments/api/v1/subscriptions");
      url.searchParams.set("product_id", productId);
      url.searchParams.set("subscriber_email", email);
      url.searchParams.set("accession_date", "0");
      url.searchParams.set("max_results", "100");
      for (const status of [...currentStatuses, ...cancelledStatuses]) url.searchParams.append("status", status);
      if (pageToken) url.searchParams.set("page_token", pageToken);
      const response = await fetchWithTimeout(url, {
        headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
      });
      if (!response.ok) throw new Error(`Hotmart subscriptions ${response.status}`);
      const payload = await response.json() as {
        items?: HotmartSubscription[];
        page_info?: { next_page_token?: string | null };
      };
      eligible.push(...(payload.items ?? []).filter((item) =>
        item.subscriber?.email?.trim().toLowerCase() === email && isSubscriptionEligible(item)
      ));
      pageToken = payload.page_info?.next_page_token ?? null;
      if (!pageToken) break;
    }
    if (pageToken) throw new Error("A consulta de assinaturas excedeu o limite de páginas");
    for (const subscription of eligible.sort(compareSubscriptionPeriods)) {
      const purchase = await latestPaidPurchase(accessToken, subscription);
      if (!purchase?.transaction) continue;
      if (purchase.status === "REFUNDED" || purchase.status === "CHARGEBACK") {
        const { error } = await admin.rpc("record_hotmart_purchase_reversal", {
          p_product_id: productId, p_transaction: purchase.transaction, p_status: purchase.status,
        });
        if (error) throw new Error(error.message);
        continue;
      }
      const { data: reversed, error } = await admin.from("hotmart_reversed_purchases")
        .select("transaction_code").eq("product_id", productId).eq("transaction_code", purchase.transaction).maybeSingle();
      if (error) throw new Error(error.message);
      if (reversed) continue;
      matches.push({ subscription: { ...subscription, transaction: purchase.transaction }, productId });
      break;
    }
  }
  matches.sort((left, right) => compareSubscriptionPeriods(left.subscription, right.subscription));
  return { matches, productIds, source: "hotmart" as const };
}

async function authenticatedUser(req: Request): Promise<User | null> {
  const authorization = req.headers.get("Authorization") ?? "";
  if (!authorization.toLowerCase().startsWith("bearer ")) return null;
  const client = createClient(requiredEnv("SUPABASE_URL"), requiredEnv("SUPABASE_ANON_KEY"), {
    global: { headers: { Authorization: authorization } },
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { data, error } = await client.auth.getUser();
  return error ? null : data.user;
}

async function manualAccessGrants(
  admin: ReturnType<typeof serviceClient>,
  email: string,
): Promise<ManualAccessGrant[]> {
  const { data, error } = await admin
    .from("manual_access_grants")
    .select("email,product_id,cohort_number,full_name")
    .eq("email", email)
    .eq("active", true)
    .order("updated_at", { ascending: false });
  if (error) throw new Error(`Falha ao consultar liberação manual: ${error.message}`);
  return (data ?? []) as ManualAccessGrant[];
}

async function courtesyAccessGrant(
  admin: ReturnType<typeof serviceClient>,
  email: string,
): Promise<CourtesyAccessGrant | null> {
  const today = new Date().toISOString().slice(0, 10);
  const { data, error } = await admin
    .from("courtesy_access_grants")
    .select("email,access_expires_at,created_at")
    .eq("email", email)
    .eq("active", true)
    .gte("access_expires_at", today)
    .maybeSingle();
  if (error) throw new Error(`Falha ao consultar acesso de cortesia: ${error.message}`);
  return data as CourtesyAccessGrant | null;
}

async function activateCourtesyProfile(
  admin: ReturnType<typeof serviceClient>,
  user: User,
  grant: CourtesyAccessGrant,
) {
  const { data: profile, error: profileError } = await admin.from("profiles").select("id").eq("id", user.id).maybeSingle();
  if (profileError) throw new Error(profileError.message);
  const values = {
    full_name: user.user_metadata?.full_name || user.email?.split("@")[0] || "Aluno(a)",
    subscription_status: "active",
    subscription_started_at: grant.created_at.slice(0, 10),
    subscription_expires_at: grant.access_expires_at,
  };
  const response = profile
    ? await admin.from("profiles").update(values).eq("id", user.id)
    : await admin.from("profiles").insert({ id: user.id, role: "student", cohort_number: 11, ...values });
  if (response.error) throw new Error(`Falha ao liberar o perfil de cortesia: ${response.error.message}`);
}

async function appReleaseAllowed(
  admin: ReturnType<typeof serviceClient>,
  email: string,
  cohorts: Array<{ product_id: string; cohort_number: number }>,
) {
  const { data: administrator } = await admin
    .from("admin_accounts")
    .select("user_id")
    .eq("email", email)
    .eq("active", true)
    .maybeSingle();
  if (administrator) return true;

  const { data: settings, error: settingsError } = await admin
    .from("app_release_settings")
    .select("gradual_enabled")
    .eq("singleton", true)
    .maybeSingle();
  // Keep authentication available while the migration and Edge Function are
  // being deployed in either order. Once the table exists, access is fail-closed.
  if (settingsError) return true;
  if (settings?.gradual_enabled === false) return true;

  const { data: released, error: releaseError } = await admin
    .from("app_release_cohorts")
    .select("product_id,cohort_number");
  if (releaseError) return true;
  const releasedKeys = new Set((released ?? []).map((item) => `${item.product_id}:${item.cohort_number}`));
  return cohorts.some((cohort) => releasedKeys.has(`${cohort.product_id}:${cohort.cohort_number}`));
}

async function activateManualProfile(
  admin: ReturnType<typeof serviceClient>,
  user: User,
  grant: ManualAccessGrant,
) {
  const { data: profile, error: profileError } = await admin.from("profiles").select("id").eq("id", user.id).maybeSingle();
  if (profileError) throw new Error(profileError.message);
  const values = {
    full_name: grant.full_name?.trim() || user.user_metadata?.full_name || user.email?.split("@")[0] || "Aluno(a)",
    subscription_status: "active",
    cohort_number: grant.cohort_number,
  };
  const response = profile
    ? await admin.from("profiles").update(values).eq("id", user.id)
    : await admin.from("profiles").insert({ id: user.id, role: "student", ...values });
  if (response.error) throw new Error(`Falha ao liberar o perfil manual: ${response.error.message}`);
}

async function saveEligibility(
  admin: ReturnType<typeof serviceClient>,
  email: string,
  subscription: HotmartSubscription,
  productId: string,
) {
  const cohort = extractHotmartCohort(subscription);
  if (cohort) {
    const period = subscriptionPeriod(subscription);
    const resolvedProductId = String(subscription.product?.id ?? productId);
    const { data, error } = await admin.from("hotmart_cohort_roster").upsert({
      cohort_number: cohort.cohortNumber,
      email,
      full_name: subscription.subscriber?.name?.trim() || null,
      external_student_id: subscription.subscriber?.ucode ?? subscription.subscriber_code ?? (subscription.subscription_id == null ? null : String(subscription.subscription_id)),
      subscription_status: subscription.status?.toUpperCase() ?? "ACTIVE",
      plan_name: subscription.plan?.name ?? null,
      hotmart_transaction: subscription.transaction?.trim() || null,
      subscription_started_at: period.startedAt,
      subscription_expires_at: period.expiresAt,
      product_id: resolvedProductId,
      active: true,
      synced_at: new Date().toISOString(),
    }, { onConflict: "product_id,cohort_number,email" }).select("active").single();
    if (error) throw new Error(`Falha ao registrar elegibilidade: ${error.message}`);

    if (!data?.active) return { cohort, revoked: true };

    const { data: groups, error: groupsError } = await admin
      .from("student_groups")
      .select("id")
      .eq("product_id", resolvedProductId)
      .eq("cohort_number", cohort.cohortNumber);
    if (groupsError) throw new Error(`Falha ao localizar o grupo da assinatura: ${groupsError.message}`);
    for (const group of groups ?? []) {
      const { error: syncError } = await admin.rpc("sync_group_from_cohort_roster", { p_group_id: group.id });
      if (syncError) throw new Error(`Falha ao vincular a aluna ao grupo: ${syncError.message}`);
    }
  }
  return { cohort, revoked: false };
}

async function revokeIneligibleProductAccess(
  admin: ReturnType<typeof serviceClient>,
  email: string,
  allProductIds: string[],
  eligibleProductIds: string[],
  currentUser: User | null,
) {
  const eligible = new Set(eligibleProductIds);
  const ineligibleProductIds = allProductIds.filter((productId) => !eligible.has(productId));
  if (!ineligibleProductIds.length) return;

  const syncedAt = new Date().toISOString();
  const { error: rosterError } = await admin
    .from("hotmart_cohort_roster")
    .update({ active: false, synced_at: syncedAt })
    .eq("email", email)
    .in("product_id", ineligibleProductIds);
  if (rosterError) throw new Error(`Falha ao revogar produto sem assinatura: ${rosterError.message}`);

  const { data: groups, error: groupsError } = await admin
    .from("student_groups")
    .select("id")
    .in("product_id", ineligibleProductIds);
  if (groupsError) throw new Error(`Falha ao consultar grupos por produto: ${groupsError.message}`);
  const groupIds = (groups ?? []).map((group) => String(group.id));
  if (!groupIds.length) return;

  const { error: invitationsError } = await admin
    .from("student_group_invitations")
    .update({ status: "inactive", matched_user_id: null, matched_at: null })
    .eq("email", email)
    .in("group_id", groupIds);
  if (invitationsError) throw new Error(`Falha ao revogar convites por produto: ${invitationsError.message}`);

  if (currentUser) {
    const { error: membershipsError } = await admin
      .from("student_group_members")
      .delete()
      .eq("user_id", currentUser.id)
      .in("group_id", groupIds);
    if (membershipsError) throw new Error(`Falha ao revogar grupos por produto: ${membershipsError.message}`);
  }
}

async function activateProfile(
  admin: ReturnType<typeof serviceClient>,
  user: User,
  subscription: HotmartSubscription,
  cohortNumber: number | null,
) {
  const { data: profile, error: profileError } = await admin.from("profiles").select("id").eq("id", user.id).maybeSingle();
  if (profileError) throw new Error(profileError.message);
  const period = subscriptionPeriod(subscription);
  const values = {
    full_name: subscription.subscriber?.name?.trim() || user.user_metadata?.full_name || user.email?.split("@")[0] || "Aluno(a)",
    subscription_status: "active",
    ...(period.startedAt ? { subscription_started_at: period.startedAt } : {}),
    ...(period.expiresAt ? { subscription_expires_at: period.expiresAt } : {}),
    ...(cohortNumber ? { cohort_number: cohortNumber } : {}),
  };
  const response = profile
    ? await admin.from("profiles").update(values).eq("id", user.id)
    : await admin.from("profiles").insert({ id: user.id, role: "student", cohort_number: cohortNumber ?? 11, ...values });
  if (response.error) throw new Error(`Falha ao liberar o perfil: ${response.error.message}`);
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);

  try {
    const input = await req.json().catch(() => ({})) as AccessRequest;
    const email = input.email?.trim().toLowerCase() ?? "";
    if (!/^\S+@\S+\.\S+$/.test(email)) return json({ error: "invalid_email", message: "E-mail inválido." }, 400);

    const admin = serviceClient();
    const currentUser = await authenticatedUser(req);
    if (currentUser?.email?.trim().toLowerCase() !== email && currentUser) {
      return json({ error: "email_mismatch", message: "O e-mail não corresponde à sessão atual." }, 403);
    }

    async function eligible(details: Record<string, unknown>) {
      if (!input.first_access) return json({ status: "eligible", ...details });
      const { data, error } = await admin.rpc("support_student_access_details", { p_email: email });
      if (error || !data || typeof data.password_created !== "boolean") {
        return json({ error: "password_status_unavailable" }, 503);
      }
      return json({ status: "eligible", ...details, password_created: data.password_created });
    }

    // Courtesy access is independent from Hotmart and from the gradual cohort
    // rollout. Expiration is enforced on every authentication/restored session.
    const courtesyGrant = await courtesyAccessGrant(admin, email);
    if (courtesyGrant) {
      if (currentUser) {
        await activateCourtesyProfile(admin, currentUser, courtesyGrant);
        return json({ status: "validated", source: "courtesy", expires_at: courtesyGrant.access_expires_at });
      }
      return eligible({
        source: "courtesy",
        full_name: email.split("@")[0],
        cohort_number: 11,
        expires_at: courtesyGrant.access_expires_at,
      });
    }

    const manualGrants = await manualAccessGrants(admin, email);
    if (manualGrants.length) {
      const primary = manualGrants[0];
      const released = await appReleaseAllowed(admin, email, manualGrants);
      if (!released) {
        return json({
          error: "cohort_not_released",
          message: "O acesso ao aplicativo ainda não foi liberado para a sua turma.",
        }, 403);
      }
      if (currentUser) {
        await activateManualProfile(admin, currentUser, primary);
        return json({
          status: "validated",
          source: "manual",
          product_ids: manualGrants.map((grant) => grant.product_id),
        });
      }
      return eligible({
        source: "manual",
        full_name: primary.full_name?.trim() || email.split("@")[0],
        cohort_number: primary.cohort_number,
        product_ids: manualGrants.map((grant) => grant.product_id),
      });
    }

    let lookup: EligibilityLookup;
    try {
      lookup = await liveEligibleSubscription(admin, email);
    } catch (error) {
      console.warn("student_access_hotmart_failed", { reason: error instanceof Error && /^hotmart_(queue_busy|queue_unavailable)$/.test(error.message) ? error.message : error instanceof Error && error.name === "TimeoutError" ? "timeout" : "upstream_error" });
      return json({ error: "hotmart_unavailable", message: "Não foi possível confirmar a assinatura na Hotmart." }, 503);
    }

    if (!lookup.matches.length) {
      await revokeIneligibleProductAccess(admin, email, lookup.productIds, [], currentUser);
      if (currentUser) await admin.from("profiles").update({ subscription_status: "inactive" }).eq("id", currentUser.id);
      return json({ error: "subscription_not_eligible", message: "Assinatura sem acesso liberado." }, 403);
    }

    const saved = (await Promise.all(lookup.matches.map(async (match) => ({
      ...match,
      ...await saveEligibility(admin, email, match.subscription, match.productId),
    })))).filter((match) => !match.revoked);
    if (!saved.length) {
      return json({ error: "subscription_not_eligible", message: "Assinatura sem acesso liberado." }, 403);
    }
    const released = await appReleaseAllowed(admin, email, saved
      .filter((match) => match.cohort?.cohortNumber)
      .map((match) => ({ product_id: match.productId, cohort_number: match.cohort!.cohortNumber })));
    if (!released) {
      return json({
        error: "cohort_not_released",
        message: "O acesso ao aplicativo ainda não foi liberado para a sua turma.",
      }, 403);
    }
    await revokeIneligibleProductAccess(
      admin,
      email,
      lookup.productIds,
      saved.map((match) => match.productId),
      currentUser,
    );
    const primary = saved[0];
    if (currentUser) {
      await activateProfile(admin, currentUser, primary.subscription, primary.cohort?.cohortNumber ?? null);
      return json({
        status: "validated",
        source: lookup.source,
        product_ids: saved.map((match) => match.productId),
      });
    }

    return eligible({
        source: lookup.source,
      full_name: primary.subscription.subscriber?.name?.trim() || email.split("@")[0],
      cohort_number: primary.cohort?.cohortNumber ?? null,
      product_ids: saved.map((match) => match.productId),
    });
  } catch (error) {
    console.error("student-access", error);
    return json({ error: "student_access_failed", message: "Não foi possível validar o acesso." }, 500);
  }
});
