import { describe, expect, it, vi } from "vitest";
import { NIMSupportProvider } from "../../src/features/support/nim-provider.js";

describe("NVIDIA NIM support provider", () => {
  it("sends OpenAI-compatible tool calls and executes returned tools", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            choices: [
              {
                finish_reason: "tool_calls",
                message: {
                  tool_calls: [
                    {
                      id: "call-1",
                      type: "function",
                      function: {
                        name: "get_order_details",
                        arguments: '{"order_id":"order-1"}',
                      },
                    },
                  ],
                },
              },
            ],
          }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            choices: [{ finish_reason: "stop", message: { content: "done" } }],
          }),
          { status: 200 },
        ),
      );
    const execute = vi.fn().mockResolvedValue({ status: "READY" });
    const provider = new NIMSupportProvider("test-key", "test-model", fetcher);

    await provider.consult({
      question: "Where is my order?",
      orderId: "order-1",
      executor: { execute },
      actor: { id: "customer-1", role: "CUSTOMER" },
    });

    expect(fetcher).toHaveBeenCalledTimes(2);
    const request = fetcher.mock.calls[0]?.[1];
    expect(request?.headers).toMatchObject({
      Authorization: "Bearer test-key",
      "Content-Type": "application/json",
    });
    const body = JSON.parse(String(request?.body)) as {
      model: string;
      tool_choice: string;
      tools: Array<{ function: { name: string } }>;
    };
    expect(body.model).toBe("test-model");
    expect(body.tool_choice).toBe("required");
    expect(body.tools.map((tool) => tool.function.name)).toContain(
      "classify_delay",
    );
    expect(execute).toHaveBeenCalledWith(
      "get_order_details",
      { order_id: "order-1" },
      { id: "customer-1", role: "CUSTOMER" },
      "order-1",
    );
  });

  it("surfaces HTTP failures for deterministic service fallback", async () => {
    const provider = new NIMSupportProvider(
      "test-key",
      "test-model",
      vi
        .fn<typeof fetch>()
        .mockResolvedValue(new Response("unavailable", { status: 503 })),
    );
    await expect(
      provider.consult({
        question: "Why is this late?",
        orderId: "order-1",
        executor: { execute: vi.fn() },
        actor: { id: "customer-1", role: "CUSTOMER" },
      }),
    ).rejects.toThrow("HTTP 503");
  });
});
