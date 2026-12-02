import { createClient } from "npm:@supabase/supabase-js@2.114.0";
import nodemailer from "npm:nodemailer@6.10.1";

const headers = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Cache-Control": "no-store",
};
const reply = (body: Record<string, unknown>, status = 200) =>
  Response.json(body, { status, headers });

function env(name: string) {
  const value = Deno.env.get(name)?.trim();
  if (!value) throw new Error(`${name} não configurada`);
  return value;
}

async function sendDeviceCode(email: string, code: string) {
  if (!/^\d{6}$/.test(code)) throw new Error("OTP inválido");
  const port = Number(env("SMTP_PORT"));
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("SMTP_PORT inválida");
  const transport = nodemailer.createTransport({
    host: env("SMTP_HOST"), port, secure: port === 465,
    requireTLS: port === 587,
    auth: { user: env("SMTP_USER"), pass: env("SMTP_PASS") },
  });
  try {
    await transport.sendMail({
      from: { name: "Casa de Isabel", address: env("SMTP_ADMIN_EMAIL") },
      to: email,
      subject: "Código para autorizar seu dispositivo — Casa de Isabel",
      text: `Para autorizar o acesso da Casa de Isabel neste dispositivo, digite o código ${code} na tela Autorizar novo aparelho. O código expira em 10 minutos. Se não foi você, ignore este e-mail e mantenha sua senha em sigilo.`,
      html: `<!doctype html><html lang="pt-BR"><meta charset="utf-8"><body style="background:#0b0c0d;color:#fff;font-family:Arial,sans-serif;padding:32px"><main style="max-width:520px;margin:auto;background:#151719;border-radius:18px;padding:32px"><p>CASA DE ISABEL</p><h1>Autorizar novo dispositivo</h1><p>Digite este código na tela <strong>Autorizar novo aparelho</strong> para permitir o acesso neste dispositivo:</p><p style="font-size:32px;font-weight:bold;letter-spacing:7px">${code}</p><p>O código expira em 10 minutos. Se não foi você, ignore este e-mail e mantenha sua senha em sigilo.</p></main></body></html>`,
    });
  } finally {
    transport.close();
  }
}

Deno.serve(async (request) => {
  if (request.method === "OPTIONS") return new Response("ok", { headers });
  if (request.method !== "POST") return reply({ error: "method_not_allowed" }, 405);
  const authorization = request.headers.get("Authorization") ?? "";
  if (!authorization.toLowerCase().startsWith("bearer ")) return reply({ error: "unauthorized" }, 401);

  try {
    const url = env("SUPABASE_URL");
    const anon = createClient(url, env("SUPABASE_ANON_KEY"), {
      global: { headers: { Authorization: authorization } },
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const { data: session, error: sessionError } = await anon.auth.getUser();
    const user = session.user;
    if (sessionError || !user?.email || !user.email_confirmed_at) return reply({ error: "unauthorized" }, 401);
    const email = user.email.trim().toLowerCase();
    const admin = createClient(url, env("SUPABASE_SERVICE_ROLE_KEY"), {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const { data: attempt, error: claimError } = await admin.rpc("claim_device_authorization_email", {
      p_user: user.id, p_email: email,
    });
    if (claimError || !attempt) return reply({ error: "Aguarde antes de pedir outro código." }, 429);

    try {
      const generated = await admin.auth.admin.generateLink({ type: "recovery", email });
      const code = generated.data?.properties?.email_otp;
      if (generated.error || !code) throw new Error("code_generation_failed");
      await sendDeviceCode(email, code);
      await admin.from("access_email_attempts").update({
        state: "accepted", updated_at: new Date().toISOString(),
      }).eq("id", attempt);
      return reply({ sent: true });
    } catch {
      await admin.from("access_email_attempts").update({
        state: "failed", error_code: "device_send_failed", updated_at: new Date().toISOString(),
      }).eq("id", attempt);
      return reply({ error: "Não foi possível enviar o código. Tente novamente ou procure o suporte." }, 502);
    }
  } catch {
    return reply({ error: "Não foi possível solicitar o código agora." }, 503);
  }
});
