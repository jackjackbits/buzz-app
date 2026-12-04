// @vitest-environment jsdom
import { Context } from "@deepseek-ai/cordis";
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { provideNavigation } from "../navigation/service";
import { provideRelay } from "../relay/service";
import { useMessageLinkOffer } from "./use-message-link-offer";

const contexts: Context[] = [];
afterEach(async () => {
  cleanup();
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose();
  vi.useRealTimers();
});

function setup() {
  vi.useFakeTimers();
  const ctx = new Context();
  contexts.push(ctx);
  const host = provideNavigation(ctx);
  host.attach();
  void host.navigation.open({
    version: 1,
    kind: "page",
    pluginId: "test.page",
    pageId: "linked",
  });
  const attempt = host.navigation.snapshot().attempt;
  const run = vi.fn(
    (_root: string, _verified: () => boolean, _signal: AbortSignal) =>
      Promise.resolve(),
  );
  const presentation = host.request(
    attempt,
    { valid: () => true, subscribe: () => () => {} },
    false,
    {
      available: () => true,
      // As the app's offer does, leave time for the ordinary reveal.
      remaining: () => Math.max(0, host.remaining(attempt) - 500),
      projectInline: () => false,
      run,
    },
  );
  const relay = provideRelay(ctx);
  const navigation = presentation.request.forSession(relay, relay.snapshot());
  let root: string | undefined;
  const verifiedRoot = () => root;
  const hook = renderHook(
    ({ checking }) => useMessageLinkOffer(navigation, verifiedRoot, checking),
    { initialProps: { checking: true } },
  );
  return {
    run,
    hook,
    navigation,
    verify(id: string) {
      root = id;
      hook.rerender({ checking: true });
    },
  };
}

it("keeps the offer pending until a slow root verifies, then offers it once", async () => {
  const { run, hook, verify } = setup();
  await act(() => vi.advanceTimersByTimeAsync(400));
  expect(hook.result.current).toBe(true);
  expect(run).not.toHaveBeenCalled();
  verify("root");
  await act(() => vi.advanceTimersByTimeAsync(0));
  expect(run).toHaveBeenCalledTimes(1);
  expect(run.mock.calls[0]?.[0]).toBe("root");
  expect(hook.result.current).toBe(false);
  hook.rerender({ checking: true });
  await act(() => vi.advanceTimersByTimeAsync(0));
  expect(run).toHaveBeenCalledTimes(1);
});

it("drops the offer when the reader settles without a verified root", async () => {
  const { run, hook } = setup();
  await act(() => vi.advanceTimersByTimeAsync(400));
  hook.rerender({ checking: false });
  expect(hook.result.current).toBe(false);
  await act(() => vi.advanceTimersByTimeAsync(20_000));
  expect(run).not.toHaveBeenCalled();
});

it("lets the ordinary reveal open the link when a root never verifies in time", async () => {
  const { run, hook, navigation } = setup();
  await act(() => vi.advanceTimersByTimeAsync(14_400));
  expect(hook.result.current).toBe(true);
  await act(() => vi.advanceTimersByTimeAsync(200));
  expect(hook.result.current).toBe(false);
  expect(run).not.toHaveBeenCalled();
  expect(navigation.complete({ status: "opened" })).toBe(true);
});

it("aborts a pending offer when its reader unmounts", async () => {
  const { run, hook, verify } = setup();
  run.mockImplementation(() => new Promise(() => {}));
  verify("root");
  await act(() => vi.advanceTimersByTimeAsync(0));
  const signal = run.mock.calls[0]?.[2];
  expect(signal?.aborted).toBe(false);
  hook.unmount();
  expect(signal?.aborted).toBe(true);
});
