import { describe, expect, it, vi } from "vitest";
import {
  buildWebhookPayload,
  dispatchWebhookNotification,
  validateWebhookUrl,
} from "@/lib/notifier";

const sampleAlerts = [
  {
    code: "600519",
    name: "贵州茅台",
    level: "Risk" as const,
    title: "放量下跌",
    summary: "建议卖出，跌破止损观察线",
    createdAt: "2026-11-19T06:00:00.000Z",
  },
];

describe("notifier Webhook 推送与 SSRF 防护", () => {
  it("仅允许公网 HTTPS，拦截 http / localhost / RFC1918 / 元数据地址", () => {
    expect(validateWebhookUrl("https://open.feishu.cn/open-apis/bot/v2/hook/abc").ok).toBe(true);
    expect(validateWebhookUrl("http://open.feishu.cn/hook").ok).toBe(false);
    expect(validateWebhookUrl("https://localhost:8443/hook").ok).toBe(false);
    expect(validateWebhookUrl("https://127.0.0.1/hook").ok).toBe(false);
    expect(validateWebhookUrl("https://169.254.169.254/latest/meta-data").ok).toBe(false);
    expect(validateWebhookUrl("https://192.168.1.10/hook").ok).toBe(false);
    expect(validateWebhookUrl("https://[::1]/hook").ok).toBe(false);
  });

  it("所有通道输出均经过合规过滤，改写荐股措辞并附带免责声明", () => {
    const feishu = buildWebhookPayload("feishu", "盘中提醒", sampleAlerts);
    const text = (feishu.content as { text: string }).text;
    expect(text).not.toContain("建议卖出");
    expect(text).toContain("需要关注风险变化");
    expect(text).toContain("不构成投资建议");
  });

  it("dryRun 校验 URL 且不发起网络请求；正式推送按 channel 发送 POST", async () => {
    const fetchMock = vi.fn(async () => new Response('{"code":0}', { status: 200 }));
    const dry = await dispatchWebhookNotification({
      channel: "dingtalk",
      webhookUrl: "https://oapi.dingtalk.com/robot/send?access_token=demo",
      alerts: sampleAlerts,
      dryRun: true,
      fetchImpl: fetchMock,
    });
    expect(dry.ok).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();

    const live = await dispatchWebhookNotification({
      channel: "feishu",
      webhookUrl: "https://open.feishu.cn/open-apis/bot/v2/hook/demo",
      alerts: sampleAlerts,
      fetchImpl: fetchMock,
    });
    expect(live.ok).toBe(true);
    expect(live.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("名单外域名一律拒绝：解析到内网的域名、末尾带点的 localhost；自建域名可用环境变量放行", () => {
    for (const url of ["https://x.10-0-0-1.nip.io/x", "https://localhost./x", "https://evil.example.com/x", "https://open.feishu.cn.evil.com/x"]) {
      expect(validateWebhookUrl(url).ok, url).toBe(false);
    }
    vi.stubEnv("WEBHOOK_ALLOWED_HOSTS", "bark.example.com");
    expect(validateWebhookUrl("https://bark.example.com/key").ok).toBe(true);
    vi.unstubAllEnvs();
  });

  it("不跟随跳转；3xx 和 HTTP 200 里的业务错误码都算失败", async () => {
    const send = (channel: "feishu" | "dingtalk" | "bark", res: Response) => {
      const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) => res);
      const host = { feishu: "open.feishu.cn", dingtalk: "oapi.dingtalk.com", bark: "api.day.app" }[channel];
      return dispatchWebhookNotification({ channel, webhookUrl: `https://${host}/x`, alerts: sampleAlerts, fetchImpl }).then((r) => ({ r, fetchImpl }));
    };
    const moved = await send("feishu", new Response(null, { status: 307, headers: { Location: "http://169.254.169.254/" } }));
    expect(moved.fetchImpl.mock.calls[0][1]?.redirect).toBe("manual");
    expect(moved.r.ok).toBe(false);
    const feishu = await send("feishu", Response.json({ code: 19001, msg: "param invalid" }));
    expect(feishu.r).toMatchObject({ ok: false, status: 200 });
    expect(feishu.r.error).toContain("19001");
    expect((await send("dingtalk", Response.json({ errcode: 310000, errmsg: "sign not match" }))).r.ok).toBe(false);
    expect((await send("dingtalk", Response.json({ errcode: 0, errmsg: "ok" }))).r.ok).toBe(true);
    expect((await send("bark", Response.json({ code: 200, message: "success" }))).r.ok).toBe(true);
  });

  it("generic 渠道的标题和逐条 alerts 也经过合规改写", () => {
    const text = JSON.stringify(buildWebhookPayload("generic", "建议买入提醒", sampleAlerts));
    expect(text).not.toMatch(/建议买入|建议卖出/);
  });
});
