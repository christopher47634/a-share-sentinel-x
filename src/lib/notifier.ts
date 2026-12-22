// Webhook 告警推送引擎（飞书 / 钉钉 / Bark / Generic JSON），带 SSRF 校验与合规过滤

import { complianceEngine, rewriteAdvice } from "./sentinel/compliance";
import type { Alert } from "./sentinel/types";

export type NotifyChannel = "feishu" | "dingtalk" | "bark" | "generic";

export type NotifyAlert = Pick<Alert, "code" | "name" | "level" | "title" | "createdAt"> & {
  summary?: string;
  aiExplanation?: string;
  riskNote?: string;
};

export interface NotifyRequest {
  channel: NotifyChannel;
  webhookUrl: string;
  title?: string;
  alerts: NotifyAlert[];
  dryRun?: boolean;
  timeoutMs?: number;
  fetchImpl?: (input: string, init?: RequestInit) => Promise<Response>;
}

export interface NotifyResult {
  ok: boolean;
  dryRun: boolean;
  channel: NotifyChannel;
  status?: number;
  payload: Record<string, unknown>;
  error?: string;
}

const PRIVATE_IPV4_RE =
  /^(?:127\.|10\.|0\.|169\.254\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/;

/** 各渠道官方域名。接口没有登录态，若允许任意域名，解析到内网的域名（如 x.10-0-0-1.nip.io）就能绕过按 IP 的拦截。 */
const OFFICIAL_HOSTS = ["open.feishu.cn", "open.larksuite.com", "oapi.dingtalk.com", "api.day.app"];

/** 自建 Bark、通用 Webhook 的域名由部署者写进服务端环境变量 WEBHOOK_ALLOWED_HOSTS（逗号分隔）。 */
function allowedHosts(): Set<string> {
  const extra = (process.env.WEBHOOK_ALLOWED_HOSTS ?? "").split(",").map((h) => h.trim().toLowerCase()).filter(Boolean);
  return new Set([...OFFICIAL_HOSTS, ...extra]);
}

/** 仅允许白名单域名的 HTTPS Webhook 地址，并阻断 localhost / 内网段 / 元数据地址 SSRF。 */
export function validateWebhookUrl(rawUrl: string): { ok: true; url: URL } | { ok: false; reason: string } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { ok: false, reason: "Webhook URL 格式不合法" };
  }
  if (parsed.protocol !== "https:") {
    return { ok: false, reason: "Webhook 必须使用 HTTPS 协议" };
  }
  const host = parsed.hostname.toLowerCase();
  if (
    !host ||
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.includes(":") || // 拦截 IPv6 字面量（如 [::1]、[fe80::1]）
    PRIVATE_IPV4_RE.test(host)
  ) {
    return { ok: false, reason: "禁止向本地或内网地址发送 Webhook" };
  }
  if (!allowedHosts().has(host)) {
    return { ok: false, reason: "Webhook URL 的域名不在允许名单（可用 WEBHOOK_ALLOWED_HOSTS 配置）" };
  }
  return { ok: true, url: parsed };
}

export function formatAlertDigestText(
  title: string,
  alerts: NotifyRequest["alerts"],
): string {
  const lines = [`【${title}】共 ${alerts.length} 条观察信号`];
  for (const alert of alerts.slice(0, 10)) {
    const detail = alert.summary || alert.aiExplanation || alert.riskNote || "";
    lines.push(`- [${alert.level}] ${alert.name}(${alert.code})：${alert.title}${detail ? ` — ${detail}` : ""}`);
  }
  if (alerts.length > 10) {
    lines.push(`… 其余 ${alerts.length - 10} 条请进入 Sentinel 看板查看`);
  }
  return complianceEngine(lines.join("\n"));
}

export function buildWebhookPayload(
  channel: NotifyChannel,
  title: string,
  alerts: NotifyRequest["alerts"],
): Record<string, unknown> {
  const safeText = formatAlertDigestText(title, alerts);
  title = rewriteAdvice(title);
  switch (channel) {
    case "feishu":
      return {
        msg_type: "text",
        content: { text: safeText },
      };
    case "dingtalk":
      return {
        msgtype: "markdown",
        markdown: { title, text: safeText },
      };
    case "bark":
      return {
        title,
        body: safeText,
        group: "A-Share-Sentinel-X",
      };
    case "generic":
      return {
        title,
        text: safeText,
        alertCount: alerts.length,
        alerts: alerts.map((alert) => ({
          ...alert,
          title: rewriteAdvice(alert.title),
          ...(alert.summary && { summary: rewriteAdvice(alert.summary) }),
          ...(alert.aiExplanation && { aiExplanation: rewriteAdvice(alert.aiExplanation) }),
          ...(alert.riskNote && { riskNote: rewriteAdvice(alert.riskNote) }),
        })),
        generatedAt: new Date().toISOString(),
      };
  }
}

/** 飞书 / 钉钉 / Bark 失败时也返回 HTTP 200，要看响应体里的业务码。成功或读不出业务码返回 null。 */
function businessError(channel: NotifyChannel, body: unknown): string | null {
  if (channel === "generic" || !body || typeof body !== "object") return null;
  const b = body as Record<string, unknown>;
  const code = channel === "dingtalk" ? b.errcode : b.code;
  if (typeof code !== "number" || code === (channel === "bark" ? 200 : 0)) return null;
  const msg = b.errmsg ?? b.msg ?? b.message;
  return `推送被拒绝（业务码 ${code}${typeof msg === "string" ? `：${msg.slice(0, 120)}` : ""}）`;
}

export async function dispatchWebhookNotification(req: NotifyRequest): Promise<NotifyResult> {
  const title = (req.title || "A-Share Sentinel 盘中提醒").trim();
  const payload = buildWebhookPayload(req.channel, title, req.alerts);

  const check = validateWebhookUrl(req.webhookUrl);
  if (!check.ok) {
    return {
      ok: false,
      dryRun: Boolean(req.dryRun),
      channel: req.channel,
      payload,
      error: check.reason,
    };
  }

  if (req.dryRun) {
    return { ok: true, dryRun: true, channel: req.channel, payload };
  }

  const fetchImpl = req.fetchImpl ?? ((input: string, init?: RequestInit) => fetch(input, init));
  const timeoutMs = req.timeoutMs ?? 8000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetchImpl(check.url.toString(), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: controller.signal,
      redirect: "manual", // 不跟随跳转，否则白名单域名可以把请求带到内网
    });
    const rejected = res.ok ? businessError(req.channel, await res.json().catch(() => null)) : `Webhook 返回 HTTP ${res.status}`;
    return {
      ok: !rejected,
      dryRun: false,
      channel: req.channel,
      status: res.status,
      payload,
      error: rejected ?? undefined,
    };
  } catch (err) {
    return {
      ok: false,
      dryRun: false,
      channel: req.channel,
      payload,
      error:
        controller.signal.aborted || (err as Error)?.name === "AbortError"
          ? `Webhook 请求超时（>${timeoutMs}ms）`
          : (err as Error)?.message || "Webhook 请求失败",
    };
  } finally {
    clearTimeout(timer);
  }
}
