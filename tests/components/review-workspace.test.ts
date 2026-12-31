import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";

import { ReviewWorkspace } from "@/components/challenges/ReviewWorkspace";

const form = vi.hoisted(() => vi.fn<(_: { onSubmit: () => Promise<void> }) => null>(() => null));
vi.mock("@/components/challenges/ReviewSubmissionForm", () => ({ ReviewSubmissionForm: form }));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it.each(["blocked", "full"])("still submits when browser storage is %s", async (failure) => {
  vi.stubGlobal("window", {
    get localStorage() {
      if (failure === "blocked") throw new DOMException("Blocked", "SecurityError");
      return { setItem() { throw new DOMException("Full", "QuotaExceededError"); } };
    }
  });
  const send = vi.fn().mockResolvedValue(Response.json({ attempt: null, feedback: {}, reveal: {} }));
  vi.stubGlobal("fetch", send);
  const title = { en: "Test", zh: "测试" };
  renderToStaticMarkup(createElement(ReviewWorkspace, {
    challengeId: "001", challengeSlug: "first", order: 1, title, summary: title,
    difficulty: "mid", language: "TypeScript", sourceProject: "Test", files: [],
    defaultFileName: "", pr: { title: "Test", author: "Test", body: [] }, background: []
  }));
  await form.mock.calls[0][0].onSubmit();
  expect(send).toHaveBeenCalledWith("/api/review/first/submit", expect.objectContaining({ method: "POST" }));
});
